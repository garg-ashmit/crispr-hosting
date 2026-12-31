import Fastify, { type FastifyInstance, LogController } from 'fastify';
import { randomUUID } from 'node:crypto';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Readable } from 'node:stream';
import type { Pool } from 'pg';
import { outboxStats } from './outbox.js';

const SERVICE = 'hosting';

declare module 'fastify' {
  interface FastifyInstance {
    /** Prometheus registry, so modules (the rental API) can add their own counters. */
    metricsRegistry: Registry;
  }
}

export interface Deps {
  logLevel: string;
  /** Dependencies checked by /readyz (the Kubernetes API). */
  checks: Record<string, () => Promise<void>>;
  /** When given, /metrics reports outbox_pending and outbox_oldest_age_seconds. */
  outbox?: Pool;
  api?: (app: FastifyInstance) => Promise<void>;
}

/**
 * Readiness: the sign-in's keys are where the settings say. A wrong address would refuse every call of the core while all looks well.
 * Only until they were read once: later the sign-in may be down for a while, and student sites must still wake up.
 */
export function keysReadable(uri: string): () => Promise<void> {
  let seen = false;
  return async () => {
    if (seen) return;
    const res = await fetch(uri, { signal: AbortSignal.timeout(3000) });
    const body = (res.ok ? await res.json().catch(() => undefined) : undefined) as { keys?: unknown } | undefined;
    if (!Array.isArray(body?.keys) || !body.keys.length) throw new Error(`no keys of the sign-in at OIDC_JWKS_URI ${uri} (status ${res.status})`);
    seen = true;
  };
}

/**
 * The HTTP listener with the standard endpoints (/healthz, /readyz, /metrics), X-Request-Id on every response,
 * JSON-line logs and RFC 9457 problem+json errors. Internal only: never routed through the public ingress.
 */
export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({
    logger: {
      level: deps.logLevel,
      base: { service: SERVICE },
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
      messageKey: 'msg',
      // Never log credentials, tokens or app environment values.
      redact: ['req.headers.authorization', 'req.headers.cookie'],
    },
    genReqId: (req) => (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].length <= 100 ? req.headers['x-request-id'] : randomUUID()),
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    bodyLimit: 256 * 1024,
  });

  const registry = new Registry();
  registry.setDefaultLabels({ service: SERVICE });
  collectDefaultMetrics({ register: registry });
  app.decorate('metricsRegistry', registry);
  const requests = new Counter({ name: 'http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'], registers: [registry] });
  const latency = new Histogram({ name: 'http_request_duration_seconds', help: 'HTTP latency', labelNames: ['method', 'route'], registers: [registry] });

  if (deps.outbox) {
    const pool = deps.outbox;
    new Gauge({ name: 'outbox_pending', help: 'Outbox rows not yet published', registers: [registry], async collect() { this.set((await outboxStats(pool)).pending); } });
    new Gauge({ name: 'outbox_oldest_age_seconds', help: 'Age of the oldest unpublished outbox row', registers: [registry], async collect() { this.set((await outboxStats(pool)).oldestAgeSeconds); } });
  }

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
    (req as unknown as { _t: bigint })._t = process.hrtime.bigint();
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    requests.inc({ method: req.method, route, status: reply.statusCode });
    latency.observe({ method: req.method, route }, Number(process.hrtime.bigint() - (req as unknown as { _t: bigint })._t) / 1e9);
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'unhandled error');
    reply.status(status).type('application/problem+json').send({
      type: 'about:blank',
      title: status >= 500 ? 'Internal Server Error' : err.message,
      status,
      instance: req.id,
    });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).type('application/problem+json').send({ type: 'about:blank', title: 'Not Found', status: 404, instance: req.id });
  });

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (req, reply) => {
    const failed: string[] = [];
    await Promise.all(
      Object.entries(deps.checks).map(async ([name, check]) => {
        try {
          await check();
        } catch (e) {
          req.log.warn({ err: e, dependency: name }, 'readiness check failed');
          failed.push(name);
        }
      }),
    );
    if (failed.length) return reply.status(503).type('application/problem+json').send({ type: 'about:blank', title: 'Not ready', status: 503, detail: `unavailable: ${failed.join(', ')}`, instance: req.id });
    return { status: 'ready' };
  });
  app.get('/metrics', async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));

  if (deps.api) {
    const api = deps.api;
    app.register(async (scope) => api(scope));
  }
  return app;
}

/** The upload listener for last copies, in both directions: export and restore pods, which run in student namespaces, can reach this port and nothing else of the backend. */
export function buildUploadApp(logLevel: string, receive: (id: string, token: string, body: Readable) => Promise<boolean>, send: (id: string, token: string) => Promise<{ body: Readable; bytes: number } | undefined>): FastifyInstance {
  const app = Fastify({ logger: { level: logLevel, base: { service: SERVICE, listener: 'upload' }, redact: ['req.headers.authorization'] }, bodyLimit: Number.MAX_SAFE_INTEGER });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
  const tokenOf = (req: { params: { id: string }; headers: { authorization?: string } }): string | undefined =>
    (/^[0-9a-f-]{36}$/.test(req.params.id) ? /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1] : undefined);
  app.get<{ Params: { id: string } }>('/restores/:id', async (req, reply) => {
    const token = tokenOf(req);
    const copy = token && (await send(req.params.id, token));
    if (!copy) return reply.status(401).send();
    return reply.header('content-length', copy.bytes).type('application/zstd').send(copy.body);
  });
  app.put<{ Params: { id: string }; Body: Readable }>('/exports/:id', async (req, reply) => {
    const token = tokenOf(req);
    if (!token || !req.body) return reply.status(401).send();
    return reply.status((await receive(req.params.id, token, req.body)) ? 204 : 401).send();
  });
  return app;
}
