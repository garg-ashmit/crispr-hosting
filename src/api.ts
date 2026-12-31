import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { type JWTVerifyGetKey, jwtVerify } from 'jose';
import { Counter } from 'prom-client';
import type { Capacity } from './capacity.js';
import { InvalidInput, UUID, parseEnvPatch, parsePutBody } from './model.js';
import { Conflict, EXPOSURE_LOCKED, NotFound, TooMany, type Rentals } from './rentals.js';
import type { Build, Export, Store } from './store.js';
import type { RentalRecord } from './template.js';
import type { LiveUsage } from './usage.js';

export const SCOPE = 'rental:backend';

export interface ApiDeps {
  rentals: Rentals;
  store: Store;
  exportsBucket?: string | undefined;
  publicExposure?: boolean;
  capacity: () => Promise<Capacity>;
  usageNow: (r: RentalRecord) => Promise<LiveUsage>;
  maxProcesses: number;
  keys: JWTVerifyGetKey;
  issuer: string;
  audience: string;
  allowedClients: string[];
}

function problem(reply: FastifyReply, req: FastifyRequest, status: number, code: string, title: string): FastifyReply {
  return reply.status(status).type('application/problem+json').send({ type: `urn:crisper:problem:${code}`, title, status, code, instance: req.id });
}

/**
 * The API of a rental backend (README.md). Callers: the rental-service only (client credentials, aud urn:crisper:rental, scope rental:backend).
 * Every action is logged with rental_id and the user id of its owner for abuse investigations.
 */
export async function registerRentalApi(app: FastifyInstance, d: ApiDeps): Promise<void> {
  const actions = new Counter({ name: 'rental_actions_total', help: 'Rental operations by action and outcome', labelNames: ['action', 'outcome'], registers: [app.metricsRegistry] });

  app.addHook('onRequest', async (req, reply) => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return problem(reply.header('WWW-Authenticate', 'Bearer'), req, 401, 'unauthorized', 'Bearer token required');
    try {
      const { payload } = await jwtVerify(h.slice(7), d.keys, { issuer: d.issuer, audience: d.audience, algorithms: ['ES256', 'RS256'] });
      const client = String(payload.client_id ?? payload.azp ?? '');
      if (!d.allowedClients.includes(client)) return problem(reply, req, 403, 'forbidden_client', 'This client may not call the hosting backend');
      if (!String(payload.scope ?? '').split(' ').includes(SCOPE)) return problem(reply, req, 403, 'insufficient_scope', `The token lacks the ${SCOPE} scope`);
    } catch {
      return problem(reply.header('WWW-Authenticate', 'Bearer error="invalid_token"'), req, 401, 'invalid_token', 'The token is invalid or expired');
    }
  });

  /** Runs one operation with the shared error mapping and the audit log line. */
  async function run<T>(action: string, req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, fn: () => Promise<T>, sub?: string): Promise<T | FastifyReply> {
    const rental_id = req.params.id;
    if (!UUID.test(rental_id)) return problem(reply, req, 400, 'invalid_request', 'rental id must be a uuid');
    try {
      const out = await fn();
      actions.inc({ action, outcome: 'ok' });
      req.log.info({ action, rental_id, sub }, `rental ${action}`);
      return out;
    } catch (e) {
      const outcome = e instanceof InvalidInput ? 'invalid' : e instanceof NotFound ? 'not_found' : e instanceof Conflict ? e.code : e instanceof TooMany ? 'too_many_builds' : 'error';
      actions.inc({ action, outcome });
      req.log.warn({ action, rental_id, sub, outcome, ...(outcome === 'error' ? { err: e } : {}) }, `rental ${action} refused`);
      if (e instanceof InvalidInput) return problem(reply, req, 400, 'invalid_request', e.message);
      if (e instanceof NotFound) return problem(reply, req, 404, 'unknown_rental', 'No such rental, build or export');
      if (e instanceof TooMany) return problem(reply.header('Retry-After', String(Math.max(1, Math.ceil((e.retryAt.getTime() - Date.now()) / 1000)))), req, 429, 'too_many_builds', e.message);
      if (e instanceof Conflict) return problem(reply, req, 409, e.code, e.message);
      throw e;
    }
  }

  type P = { Params: { id: string } };

  app.put<P>('/v1/rentals/:id', async (req, reply) => {
    let body: ReturnType<typeof parsePutBody>;
    try {
      body = parsePutBody(req.body, d.maxProcesses);
    } catch (e) {
      if (e instanceof InvalidInput) return problem(reply, req, 400, 'invalid_request', e.message);
      throw e;
    }
    const out = await run('put', req, reply, () => d.rentals.put(req.params.id, body.ownerSub, body.plan, body.spec, body.env, body.restoreFrom), body.ownerSub);
    return reply.sent ? out : reply.status(202).send(out);
  });

  app.get<P>('/v1/rentals/:id', (req, reply) => run('get', req, reply, () => d.rentals.get(req.params.id)));

  app.post<P>('/v1/rentals/:id/suspend', async (req, reply) => {
    const out = await run('suspend', req, reply, () => d.rentals.suspend(req.params.id));
    return reply.sent ? out : reply.status(202).send(out);
  });

  app.post<P>('/v1/rentals/:id/resume', async (req, reply) => {
    const out = await run('resume', req, reply, () => d.rentals.resume(req.params.id));
    return reply.sent ? out : reply.status(202).send(out);
  });

  // An unknown or already deleted rental is a success too. ?permanent=true: "delete permanently", the last copies go as well.
  app.delete<P & { Querystring: { permanent?: string } }>('/v1/rentals/:id', (req, reply) => run('delete', req, reply, async () => {
    const { permanent } = req.query;
    if (permanent !== undefined && permanent !== 'true' && permanent !== 'false') throw new InvalidInput('permanent must be "true" or "false"');
    return d.rentals.delete(req.params.id, permanent === 'true');
  }));

  app.get('/v1/capabilities', async () => ({ public_exposure: !!d.publicExposure, reason: d.publicExposure ? null : EXPOSURE_LOCKED }));

  app.get('/v1/capacity', () => d.capacity());

  app.get<P>('/v1/rentals/:id/usage', (req, reply) => run('usage_now', req, reply, async () => d.usageNow(await d.rentals.record(req.params.id))));

  app.put<P>('/v1/rentals/:id/auto-update', async (req, reply) => {
    const out = await run('auto_update', req, reply, () => {
      const enabled = (req.body as { enabled?: unknown } | null)?.enabled;
      if (typeof enabled !== 'boolean') throw new InvalidInput('enabled must be true or false');
      return d.rentals.setAutoUpdate(req.params.id, enabled);
    });
    return reply.sent ? out : reply.status(202).send(out);
  });

  app.post<P>('/v1/rentals/:id/restart', async (req, reply) => {
    const out = await run('restart', req, reply, () => d.rentals.restart(req.params.id));
    return reply.sent ? out : reply.status(202).send(out);
  });

  app.patch<P>('/v1/rentals/:id/env', async (req, reply) => {
    const out = await run('env', req, reply, async () => {
      const { set, unset } = parseEnvPatch(req.body);
      return d.rentals.patchEnv(req.params.id, set, unset);
    });
    return reply.sent ? out : reply.status(202).send(out);
  });

  app.get<P & { Querystring: { since?: string; tail?: string } }>('/v1/rentals/:id/logs', async (req, reply) => {
    const out = await run('logs', req, reply, () => {
      const tail = Number(req.query.tail ?? 500);
      if (!Number.isInteger(tail) || tail < 1 || tail > 10_000) throw new InvalidInput('tail must be an integer from 1 to 10000');
      return d.rentals.logs(req.params.id, { since: req.query.since === undefined ? undefined : time(req.query.since), tail });
    });
    return reply.sent ? out : reply.type('text/plain; charset=utf-8').send(out);
  });

  const buildView = ({ id, git_url, git_ref, root_dir, source_image, stack, state, message, commit_sha, started_at, finished_at, created_at }: Build) =>
    ({ id, git_url: git_url || null, git_ref, root_dir, image: source_image, stack, state, message, commit_sha, started_at, finished_at, created_at });

  app.get<P>('/v1/rentals/:id/builds', (req, reply) => run('builds', req, reply, async () => ({ items: (await d.rentals.listBuilds(req.params.id)).map(buildView) })));

  // "Deploy again": the newest commit of the same repository.
  app.post<P>('/v1/rentals/:id/builds', async (req, reply) => {
    const out = await run('rebuild', req, reply, async () => buildView(await d.rentals.rebuild(req.params.id)));
    return reply.sent ? out : reply.status(202).send(out);
  });

  app.get<P & { Params: { id: string; build: string } }>('/v1/rentals/:id/builds/:build/log', async (req, reply) => {
    const out = await run('build_log', req, reply, () => {
      if (!UUID.test(req.params.build)) throw new InvalidInput('build id must be a uuid');
      return d.rentals.buildLog(req.params.id, req.params.build);
    });
    return reply.sent ? out : reply.type('text/plain; charset=utf-8').send(out);
  });

  const exportView = (x: Export) => ({
    export_id: x.id, state: x.state, message: x.message, created_at: x.created_at,
    ...(x.state === 'ready' ? { bucket: d.exportsBucket, key: x.object_key, bytes: Number(x.bytes) } : {}),
  });

  app.post<P>('/v1/rentals/:id/export', async (req, reply) => {
    const out = await run('export', req, reply, async () => exportView(await d.rentals.startExport(req.params.id)));
    return reply.sent ? out : reply.status(202).send(out);
  });

  app.get<P & { Params: { id: string; export: string } }>('/v1/rentals/:id/exports/:export', (req, reply) => run('export_status', req, reply, async () => {
    if (!UUID.test(req.params.export)) throw new InvalidInput('export id must be a uuid');
    return exportView(await d.rentals.getExport(req.params.id, req.params.export));
  }));

  // One line per rental with everything after `since`. Use `until` as the next `since`: nothing is then missed or counted twice.
  app.get<{ Querystring: { since?: string } }>('/v1/usage', async (req, reply) => {
    try {
      return await d.store.usageSince(time(req.query.since));
    } catch (e) {
      if (e instanceof InvalidInput) return problem(reply, req, 400, 'invalid_request', e.message);
      throw e;
    }
  });
}

function time(raw: string | undefined): Date {
  const t = new Date(raw ?? '');
  if (Number.isNaN(t.getTime())) throw new InvalidInput('since must be an ISO time');
  return t;
}
