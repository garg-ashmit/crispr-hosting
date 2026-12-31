import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createRemoteJWKSet } from 'jose';
import { Counter } from 'prom-client';
import { traefikVisits } from './activity.js';
import { registerRentalApi } from './api.js';
import { buildApp, buildUploadApp, keysReadable } from './app.js';
import { Builds } from './builds.js';
import { readCapacity, shared } from './capacity.js';
import { loadConfig } from './config.js';
import { Controller } from './controller.js';
import { Exports, S3Store } from './exports.js';
import { HttpKube } from './kube/client.js';
import { AmqpPublisher, relayOnce } from './outbox.js';
import { Registry } from './registry.js';
import { Rentals } from './rentals.js';
import { Restores } from './restores.js';
import { Store } from './store.js';
import { StudentDb } from './student-db.js';
import type { RentalRecord } from './template.js';
import { Updates } from './updates.js';
import { kubeletStats, liveUsage, readUsage } from './usage.js';
import { buildWaker } from './waker.js';

const cfg = loadConfig();
const logError = (what: string) => (err: Error): void =>
  console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', service: 'hosting', msg: `${what}: ${err.message}` }));

const kube = new HttpKube(cfg.kube);
const store = new Store(cfg.databaseUrl, logError('database pool'));
const studentDb = cfg.studentDb && new StudentDb(cfg.studentDb, logError('student database pool'));
const registry = cfg.registry && new Registry(cfg.registry);
const builds = cfg.build && cfg.registry && new Builds(kube, store, cfg.build, cfg.registry);
const updates = builds && cfg.build && new Updates(kube, store, cfg.build, { everyMs: cfg.build.updateCheckSeconds * 1000, settleMs: cfg.build.updateSettleSeconds * 1000 });
const objects = cfg.exports && new S3Store(cfg.exports);
const exports = cfg.exports && new Exports(kube, store, cfg.template, cfg.exports, objects!, cfg.envName);
const restores = cfg.exports && new Restores(kube, store, cfg.template, cfg.exports, objects!);
const stats = kubeletStats(kube, cfg.kube, cfg.usage);
// Pages ask every few seconds; the kubelet measures no more often than this.
const statsNow = shared(10_000, stats);
const usage = (list: RentalRecord[]) => readUsage(kube, stats, cfg.template, list);

const rentals = new Rentals(kube, cfg.template, store, {
  ...(builds ? { builds } : {}),
  ...(registry ? { registry } : {}),
  ...(studentDb ? { studentDb } : {}),
  ...(exports ? { exports } : {}),
  ...(restores ? { restores } : {}),
  // Stopping an app must work even when metering does not.
  sample: async (r) => {
    try {
      await store.addUsage(await usage([r]));
    } catch (err) {
      app.log.error({ err, rental_id: r.rental_id }, 'last usage sample failed');
    }
  },
}, undefined, { buildsPerDay: cfg.buildsPerDay, maxApps: cfg.maxApps, publicExposure: cfg.publicExposure });

const keys = createRemoteJWKSet(new URL(cfg.jwksUri));
const app = buildApp({
  logLevel: cfg.logLevel,
  checks: { kubernetes: () => kube.ping(), database: () => store.ping(), ...(cfg.checkKeys ? { sign_in_keys: keysReadable(cfg.jwksUri) } : {}) },
  outbox: store.pool,
  api: (a) => registerRentalApi(a, {
    rentals, store, keys, issuer: cfg.issuer, audience: cfg.audience, allowedClients: cfg.allowedClients, exportsBucket: cfg.exports?.bucket, publicExposure: cfg.publicExposure, maxProcesses: cfg.maxProcesses,
    capacity: shared(5000, async () => readCapacity(kube, { maxApps: cfg.maxApps, apps: (await rentals.all()).length, builds: cfg.build })),
    usageNow: async (r) => liveUsage(cfg.template, r, await statsNow()),
  }),
});
if (!cfg.template.runtimeClass) app.log.warn('RUNTIME_CLASS is empty: student pods share the host kernel (local dev only)');
for (const [name, on] of Object.entries({ builds, exports, studentDb, events: cfg.amqpUrl })) if (!on) app.log.warn(`${name}: not configured, switched off`);

const upload = exports && restores && buildUploadApp(cfg.logLevel, (id, token, body) => exports.receive(id, token, body), (id, token) => restores.send(id, token));

const controller = new Controller({
  store, rentals, builds, exports, restores, updates, studentDb, readUsage: usage, idleSleep: { minutes: cfg.idleSleepMinutes, visits: traefikVisits(kube, cfg.template) }, usage: cfg.usage, outboxRetentionDays: cfg.outboxRetentionDays, log: app.log, metrics: app.metricsRegistry,
  errors: new Counter({ name: 'controller_errors_total', help: 'Failed background steps', labelNames: ['part'], registers: [app.metricsRegistry] }),
});

await app.listen({ port: cfg.port, host: '0.0.0.0' });
await upload?.listen({ port: cfg.uploadPort, host: '0.0.0.0' });
// The same API for the core, which runs on another machine.
const secure = cfg.tls && createServer({ cert: readFileSync(cfg.tls.certFile), key: readFileSync(cfg.tls.keyFile), minVersion: 'TLSv1.2' }, (req, res) => app.routing(req, res)).listen(cfg.tls.port, '0.0.0.0');
const waker = buildWaker(cfg.template.appsDomain, (name) => rentals.wake(name), (err) => app.log.error({ err }, 'waker failed')).listen(cfg.wakerPort, '0.0.0.0');

const stopped = new AbortController();
/** Repeats a job until shutdown. A failing pass is logged and tried again, with pauses that grow to a minute. */
async function loop(what: string, pauseMs: number, fn: () => Promise<unknown>): Promise<void> {
  let failures = 0;
  while (!stopped.signal.aborted) {
    try {
      await fn();
      failures = 0;
    } catch (err) {
      failures++;
      app.log.error({ err }, `${what} pass failed`);
    }
    await new Promise<void>((r) => {
      const t = setTimeout(r, failures ? Math.min(60_000, pauseMs * 2 ** Math.min(failures, 6)) : pauseMs);
      stopped.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
    });
  }
}
const publisher = cfg.amqpUrl ? new AmqpPublisher(cfg.amqpUrl) : undefined;
const loops = [
  loop('controller', 5000, () => controller.tick()),
  ...(publisher ? [loop('outbox relay', 1000, async () => { await publisher.ready(); await relayOnce(store.pool, publisher.publish); })] : []),
];

// Graceful shutdown on SIGTERM: stop accepting, let running passes end, close connections.
async function stop(signal: string): Promise<void> {
  if (stopped.signal.aborted) return;
  app.log.info({ signal }, 'shutting down');
  stopped.abort();
  secure?.close();
  secure?.closeIdleConnections();
  waker.close();
  await Promise.allSettled([app.close(), upload?.close(), ...loops]);
  await Promise.allSettled([publisher?.close(), store.close(), studentDb?.close()]);
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
