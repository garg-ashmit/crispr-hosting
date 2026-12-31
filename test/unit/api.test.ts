import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, keysReadable } from '../../src/app.js';
import { registerRentalApi } from '../../src/api.js';
import { pathFor } from '../../src/kube/client.js';
import { parseImage } from '../../src/model.js';
import { Rentals } from '../../src/rentals.js';
import { type PodStats, liveUsage } from '../../src/usage.js';
import { FakeKube } from './fake-kube.js';
import type { Store } from '../../src/store.js';
import { direct, freshStore, plan, settings } from './helpers.js';

const ISSUER = 'https://one.test';
let privateKey: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;

let store: Store;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ store, drop } = await freshStore());
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] });
});

afterAll(() => drop());

const token = (claims: Record<string, unknown> = {}, aud = 'urn:crisper:rental'): Promise<string> =>
  new SignJWT({ client_id: 'rental-service', scope: 'rental:backend', ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer(ISSUER).setAudience(aud).setIssuedAt().setExpirationTime('5m').sign(privateKey);

let kube: FakeKube;
let stats: PodStats[] = [];
let app: FastifyInstance;
let auth: { authorization: string };

beforeEach(async () => {
  kube = new FakeKube();
  app = buildApp({
    logLevel: 'silent',
    checks: { kubernetes: () => kube.ping() },
    api: (a) => registerRentalApi(a, { rentals: new Rentals(kube, settings, store, { builds: { removeJob: async () => undefined, log: async () => 'building...' } }, undefined, direct), keys, issuer: ISSUER, audience: 'urn:crisper:rental', allowedClients: ['rental-service'], store, maxProcesses: 1024, capacity: async () => ({ state: 'normal', used: 0, total: 1 }), usageNow: async (r) => liveUsage(settings, r, stats) }),
  });
  auth = { authorization: `Bearer ${await token()}` };
});

const owner = randomUUID();
const body = (over: Record<string, unknown> = {}) => ({ owner_sub: owner, plan: plan(), spec: { app: 'my-app', image: 'registry.example.org/r/a:1', env: { SECRET_KEY: 's3cret' } }, ...over });

async function put(id: string, b: unknown = body()) {
  return app.inject({ method: 'PUT', url: `/v1/rentals/${id}`, headers: auth, payload: b as object });
}

function setAvailable(id: string): void {
  const dep = kube.objects.get(pathFor('apps/v1', 'Deployment', `rental-${id}`, 'app'))!;
  dep.status = { availableReplicas: 1 };
}

describe('standard endpoints', () => {
  it('serves healthz, readyz and metrics with a request id', async () => {
    const h = await app.inject({ url: '/healthz', headers: { 'x-request-id': 'abc' } });
    expect(h.statusCode).toBe(200);
    expect(h.headers['x-request-id']).toBe('abc');
    expect((await app.inject({ url: '/readyz' })).statusCode).toBe(200);
    kube.down = true;
    const r = await app.inject({ url: '/readyz' });
    expect(r.statusCode).toBe(503);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect((await app.inject({ url: '/metrics' })).body).toContain('http_requests_total');
  });
});

it('readiness notices a wrong address of the sign-in keys, and does not depend on them later', async () => {
  let answer: { status: number; body: string } = { status: 404, body: 'not here' };
  const s = createServer((_q, r) => r.writeHead(answer.status).end(answer.body)).listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const check = keysReadable(`http://127.0.0.1:${(s.address() as { port: number }).port}/jwks`);
  await expect(check()).rejects.toThrow(/OIDC_JWKS_URI/);
  for (const body of ['<html>', '{"keys":[]}', '{}']) { answer = { status: 200, body }; await expect(check()).rejects.toThrow(/no keys/); }
  answer = { status: 200, body: '{"keys":[{"kid":"1"}]}' };
  await check();
  answer = { status: 500, body: '' };
  await check();
  s.close();
});

it('writes out the full address of an image', () => {
  const d = `sha256:${'a'.repeat(64)}`;
  expect(['nginx', 'nginx:1.29', 'me/app', 'docker.io/nginx', 'index.docker.io/me/app:V1_x', 'ghcr.io/me/sub/app:1', 'ghcr.io:443/me/app:1', `quay.io/me/app:1@${d}`, 'registry.gitlab.com/a/b/c__d-e.f'].map(parseImage)).toEqual([
    'docker.io/library/nginx:latest', 'docker.io/library/nginx:1.29', 'docker.io/me/app:latest', 'docker.io/library/nginx:latest', 'docker.io/me/app:V1_x', 'ghcr.io/me/sub/app:1', 'ghcr.io/me/app:1', `quay.io/me/app@${d}`, 'registry.gitlab.com/a/b/c__d-e.f:latest']);
});

it('"delete permanently" is ?permanent=true and nothing else', async () => {
  const seen: boolean[] = [];
  const real = Rentals.prototype.delete;
  Rentals.prototype.delete = async (rental_id, permanent = false) => { seen.push(permanent); return { rental_id, state: 'deleted' }; };
  try {
    const del = async (q: string) => (await app.inject({ method: 'DELETE', url: `/v1/rentals/${randomUUID()}${q}`, headers: auth })).statusCode;
    expect([await del(''), await del('?permanent=true'), await del('?permanent=false'), await del('?permanent=1')]).toEqual([200, 200, 200, 400]);
    expect(seen).toEqual([false, true, false]);
  } finally {
    Rentals.prototype.delete = real;
  }
});

describe('visible on the internet', () => {
  it('is locked: the core can ask, and gets 409; campus is the default', async () => {
    expect((await app.inject({ url: '/v1/capabilities' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/v1/capabilities', headers: auth })).json()).toEqual({ public_exposure: false, reason: expect.stringMatching(/campus/) });
    const spec = (exposure: unknown) => body({ spec: { app: 'my-app', image: 'x/y:1', exposure } });
    const id = randomUUID();
    const r = await put(id, spec('public'));
    expect([r.statusCode, r.json().code]).toEqual([409, 'exposure_locked']);
    expect((await put(id, spec('everybody'))).statusCode).toBe(400);
    expect((await put(id, spec('campus'))).statusCode).toBe(202);
    expect((await put(id, spec('public'))).statusCode).toBe(409);
  });
});

it('tells the core how full the server is and how much of its plan an app uses', async () => {
  expect((await app.inject({ url: '/v1/capacity' })).statusCode).toBe(401);
  expect((await app.inject({ url: '/v1/capacity', headers: auth })).json()).toEqual({ state: 'normal', used: 0, total: 1 });
  const id = randomUUID();
  const usage = async (of = id) => (await app.inject({ url: `/v1/rentals/${of}/usage`, headers: auth })).json();
  expect((await usage()).code).toBe('unknown_rental');
  await put(id);
  expect(await usage()).toEqual({ state: 'running', cpu_percent: null, memory_percent: null }); // no numbers yet
  const pod = (name: string, namespace = `rental-${id}`) => ({ podRef: { name, namespace, uid: name }, cpu: { usageNanoCores: 125e6 }, memory: { workingSetBytes: 64 * 1024 ** 2 } });
  stats = [pod('app-1'), pod('export-1'), pod('app-1', 'rental-other')];
  expect(await usage()).toEqual({ state: 'running', cpu_percent: 25, memory_percent: 25 }); // of 500m and 256 MiB
  stats[0]!.cpu = { usageNanoCores: 520e6 }; // a moment above the limit
  expect((await usage()).cpu_percent).toBe(100);
  await app.inject({ method: 'POST', url: `/v1/rentals/${id}/suspend`, headers: auth });
  expect(await usage()).toEqual({ state: 'paused', cpu_percent: null, memory_percent: null });
});

it('switches automatic updates, only for an app from a repository', async () => {
  const id = randomUUID();
  const set = (of: string, enabled: unknown) => app.inject({ method: 'PUT', url: `/v1/rentals/${of}/auto-update`, headers: auth, payload: { enabled } as object });
  await put(id, body({ spec: { app: 'auto-app', git_url: 'https://git.example/a.git', auto_update: true } }));
  const get = async () => (await app.inject({ url: `/v1/rentals/${id}`, headers: auth })).json().update;
  expect(await get()).toEqual({ auto: true, phase: 'downloading', running_commit: null, updated_at: null, checked_at: null, failed: null });
  const off = await set(id, false);
  expect([off.statusCode, off.json().update.auto, (await get()).auto]).toEqual([202, false, false]);
  expect((await set(id, 'yes')).statusCode).toBe(400);
  expect((await set(randomUUID(), true)).statusCode).toBe(404);
  const image = randomUUID();
  await put(image, body({ spec: { app: 'image-app', image: 'x/y:1', auto_update: true } }));
  expect((await set(image, true)).json().code).toBe('no_repository');
});

describe('service authentication', () => {
  const id = randomUUID();
  it('refuses missing, foreign-audience, wrong-client and wrong-scope tokens', async () => {
    expect((await app.inject({ url: `/v1/rentals/${id}` })).statusCode).toBe(401);
    const wrongAud = await app.inject({ url: `/v1/rentals/${id}`, headers: { authorization: `Bearer ${await token({}, 'crisper-ledger')}` } });
    expect(wrongAud.statusCode).toBe(401);
    const wrongClient = await app.inject({ url: `/v1/rentals/${id}`, headers: { authorization: `Bearer ${await token({ client_id: 'another-app' })}` } });
    expect(wrongClient.json().code).toBe('forbidden_client');
    const wrongScope = await app.inject({ url: `/v1/rentals/${id}`, headers: { authorization: `Bearer ${await token({ scope: 'ledger:read' })}` } });
    expect(wrongScope.json().code).toBe('insufficient_scope');
  });
});

describe('lifecycle', () => {
  it('creates the namespace template and reports pending, then running', async () => {
    const id = randomUUID();
    const r = await put(id);
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ rental_id: id, state: 'pending', backend: 'hosting', endpoints: [{ kind: 'https', url: 'https://my-app.apps.example.test' }] });
    const ns = `rental-${id}`;
    for (const [kind, name] of [['ResourceQuota', 'rental-quota'], ['LimitRange', 'rental-limits'], ['NetworkPolicy', 'default-deny'], ['Deployment', 'app'], ['Ingress', 'app'], ['PersistentVolumeClaim', 'data'], ['Secret', 'app-env']] as const) {
      expect(kube.find(kind, ns, name), `${kind}/${name}`).toBeDefined();
    }
    // quota exists before anything can make pods
    expect(kube.calls.indexOf('apply ResourceQuota/rental-quota')).toBeLessThan(kube.calls.indexOf('apply Deployment/app'));
    setAvailable(id);
    expect((await app.inject({ url: `/v1/rentals/${id}`, headers: auth })).json().state).toBe('running');
  });

  it('never stores env values on the namespace', async () => {
    const id = randomUUID();
    await put(id);
    expect(JSON.stringify(kube.find('Namespace', undefined, `rental-${id}`))).not.toContain('s3cret');
  });

  it('is idempotent on rental_id', async () => {
    const id = randomUUID();
    expect((await put(id)).statusCode).toBe(202);
    expect((await put(id)).statusCode).toBe(202);
  });

  it('suspends (scale to zero, data kept), repeats safely, and resumes', async () => {
    const id = randomUUID();
    await put(id);
    const dep = () => kube.find('Deployment', `rental-${id}`, 'app')!.spec as { replicas: number };
    for (let i = 0; i < 2; i++) {
      const s = await app.inject({ method: 'POST', url: `/v1/rentals/${id}/suspend`, headers: auth });
      expect(s.statusCode).toBe(202);
      expect(s.json().state).toBe('suspended');
    }
    expect(dep().replicas).toBe(0);
    expect(kube.find('PersistentVolumeClaim', `rental-${id}`, 'data')).toBeDefined();
    // a PUT while suspended keeps it suspended
    expect((await put(id)).json().state).toBe('suspended');
    const r = await app.inject({ method: 'POST', url: `/v1/rentals/${id}/resume`, headers: auth });
    expect(r.json().state).toBe('pending');
    expect(dep().replicas).toBe(1);
  });

  it('deletes everything and repeats safely; the name becomes free', async () => {
    const id = randomUUID();
    await put(id);
    for (let i = 0; i < 2; i++) expect((await app.inject({ method: 'DELETE', url: `/v1/rentals/${id}`, headers: auth })).json()).toEqual({ rental_id: id, state: 'deleted' });
    expect(kube.find('Namespace', undefined, `rental-${id}`)).toBeUndefined();
    const g = await app.inject({ url: `/v1/rentals/${id}`, headers: auth });
    expect(g.statusCode).toBe(200);
    expect(g.json()).toMatchObject({ state: 'deleted', endpoints: [] });
    expect((await put(id)).json().code).toBe('rental_deleted');
    // never seen before: also a success
    expect((await app.inject({ method: 'DELETE', url: `/v1/rentals/${randomUUID()}`, headers: auth })).statusCode).toBe(200);
    expect((await put(randomUUID())).statusCode).toBe(202);
  });

  it('reports a crashing app as failed with a plain message', async () => {
    const id = randomUUID();
    await put(id);
    await kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'app-1', namespace: `rental-${id}`, labels: { 'crisper.homes/component': 'app' } }, status: { containerStatuses: [{ state: { waiting: { reason: 'CrashLoopBackOff' } } }] } });
    const g = (await app.inject({ url: `/v1/rentals/${id}`, headers: auth })).json();
    expect(g.state).toBe('failed');
    expect(g.message).toMatch(/crashing/);
  });

  it('reports pending while the app waits for its build', async () => {
    const id = randomUUID();
    const r = await put(id, body({ spec: { app: 'built-later', git_url: 'https://git.example/s/app.git' } }));
    expect(r.json()).toMatchObject({ state: 'pending', message: 'The app is being built.' });
  });
});

describe('environment, restart, logs, builds', () => {
  const envOf = (id: string) => Object.fromEntries(Object.entries(kube.find('Secret', `rental-${id}`, 'app-env')!.data as Record<string, string>).map(([k, v]) => [k, Buffer.from(v, 'base64').toString()]));
  const rollout = (id: string) => (kube.find('Deployment', `rental-${id}`, 'app')!.spec as { template: { metadata: { annotations: Record<string, string> } } }).template.metadata.annotations['crisper.homes/rollout'];
  const call = (method: 'POST' | 'PATCH' | 'GET', id: string, path: string, payload?: object) => app.inject({ method, url: `/v1/rentals/${id}/${path}`, headers: auth, ...(payload ? { payload } : {}) });

  it('changes variables without returning them, and replaces the pods', async () => {
    const id = randomUUID();
    await put(id);
    expect(rollout(id)).toBeUndefined();
    const r = await call('PATCH', id, 'env', { set: { NEW: 'v1' }, unset: ['SECRET_KEY'] });
    expect(r.statusCode).toBe(202);
    expect(r.body).not.toContain('v1"');
    expect(envOf(id)).toEqual({ NEW: 'v1' });
    expect(rollout(id)).toBeDefined();
  });

  it('a PUT with env removes variables that are no longer listed', async () => {
    const id = randomUUID();
    await put(id);
    await put(id, body({ spec: { app: 'my-app', image: 'registry.example.org/r/a:1', env: { OTHER: 'x' } } }));
    expect(envOf(id)).toEqual({ OTHER: 'x' });
  });

  it('refuses a patch that would make the environment too large, and changes nothing', async () => {
    const id = randomUUID();
    await put(id, body({ spec: { app: 'my-app', image: 'registry.example.org/r/a:1', env: { A: 'x'.repeat(40_000) } } }));
    expect((await call('PATCH', id, 'env', { set: { B: 'x'.repeat(40_000) } })).statusCode).toBe(400);
    expect(Object.keys(envOf(id))).toEqual(['A']);
    for (const bad of [{}, { set: { PORT: '1' } }, { set: { A: '1' }, unset: ['A'] }, { unset: 'A' }]) expect((await call('PATCH', id, 'env', bad)).statusCode).toBe(400);
  });

  it('restarts a running app, not a suspended one', async () => {
    const id = randomUUID();
    await put(id);
    expect((await call('POST', id, 'restart')).statusCode).toBe(202);
    expect(rollout(id)).toBeDefined();
    await call('POST', id, 'suspend');
    expect((await call('POST', id, 'restart')).json().code).toBe('suspended');
  });

  it('returns app logs as text, falling back to the previous run', async () => {
    const id = randomUUID();
    await put(id);
    expect((await call('GET', id, 'logs')).body).toBe('');
    await kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'app-1', namespace: `rental-${id}`, labels: { 'crisper.homes/component': 'app' } } });
    kube.logs = [['previous=true', 'boom']];
    const r = await call('GET', id, 'logs?tail=10&since=2026-01-20T00:00:00Z');
    expect(r.headers['content-type']).toContain('text/plain');
    expect(r.body).toBe('boom');
    expect(kube.calls.at(-1)).toContain('tailLines=10');
    expect((await call('GET', id, 'logs?tail=0')).statusCode).toBe(400);
    expect((await call('GET', id, 'logs?since=yesterday')).statusCode).toBe(400);
  });

  it('lists builds only for the rental they belong to', async () => {
    const id = randomUUID();
    const git = { app: 'git-app', git_url: 'https://git.example/x.git' };
    await put(id, body({ spec: git }));
    await put(id, body({ spec: git })); // same source: no second build
    const { items } = (await call('GET', id, 'builds')).json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ state: 'queued', git_url: git.git_url });
    const other = randomUUID();
    await put(other);
    expect((await call('GET', other, `builds/${items[0].id}/log`)).statusCode).toBe(404);
    await put(id, body({ spec: { ...git, git_ref: 'v2' } }));
    expect((await call('GET', id, 'builds')).json().items.map((b: { state: string }) => b.state)).toEqual(['queued', 'failed']);
  });
});

describe('conflicts and validation', () => {
  it('answers 429 with a clear message after too many builds', async () => {
    const id = randomUUID();
    const spec = { app: 'eager', git_url: 'https://git.example/x.git' };
    await put(id, body({ spec }));
    await store.pool.query("INSERT INTO builds (id, rental_id, git_url, state) SELECT gen_random_uuid(), $1, 'https://git.example/x.git', 'failed' FROM generate_series(1, 19)", [id]);
    await store.pool.query("UPDATE builds SET state = 'succeeded' WHERE rental_id = $1", [id]);
    const r = await app.inject({ method: 'POST', url: `/v1/rentals/${id}/builds`, headers: auth });
    expect(r.statusCode).toBe(429);
    expect(r.json()).toMatchObject({ code: 'too_many_builds', title: expect.stringMatching(/20 times in the last 24 hours/) });
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(80_000);
  });

  it('gives an app name to one rental only', async () => {
    expect((await put(randomUUID())).statusCode).toBe(202);
    const r = await put(randomUUID());
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('app_taken');
  });

  it('refuses to change the owner of a rental', async () => {
    const id = randomUUID();
    await put(id);
    const r = await put(id, body({ owner_sub: randomUUID() }));
    expect(r.json().code).toBe('owner_mismatch');
  });

  it('releases the old name when the app is renamed', async () => {
    const id = randomUUID();
    await put(id);
    await put(id, body({ spec: { app: 'renamed', image: 'registry.example.org/r/a:1' } }));
    expect((await put(randomUUID())).statusCode).toBe(202); // my-app is free again
  });

  it.each([
    ['bad rental id', 'not-a-uuid', body()],
    ['bad owner', null, body({ owner_sub: 'alice' })],
    ['reserved app name', null, body({ spec: { app: 'admin', image: 'x/y:1' } })],
    ...['one', 'minecraft', 'sign-in', 'staff'].map((app) => [`the name ${app}, which looks official`, null, body({ spec: { app, image: 'x/y:1' } })] as [string, null, object]),
    ...['registry.hosting.internal/rentals/a@sha256:' + 'a'.repeat(64), 'zot.hosting-registry.svc:5000/rentals/a:1', '10.43.0.50:5000/rentals/a:1', '10.43.0.50/rentals/a:1', '127.1/a:1', '0x7f.1/a:1',
      'localhost/a:1', 'localhost:5000/a:1', 'registry.hosting.internal./a:1', 'REGISTRY.hosting.internal/a:1', 'registry.hosting.internal:443/a:1', 'ghcr.io:8443/a/b:1', 'https://ghcr.io/a/b', 'a b', '--help', 'x/y:1 --flag', 'x//y', '../y', 'x/y:', 'x/y@sha256:12', '']
      .map((image) => [`image ${JSON.stringify(image)}`, null, body({ spec: { app: 'my-app', image } })] as [string, null, object]),
    ['uppercase app name', null, body({ spec: { app: 'MyApp', image: 'x/y:1' } })],
    ['no source', null, body({ spec: { app: 'my-app' } })],
    ['shell in git url', null, body({ spec: { app: 'my-app', git_url: 'https://x/$(id).git' } })],
    ['git url with a password', null, body({ spec: { app: 'my-app', git_url: 'https://me:secret@git.example/x.git' } })],
    ...['../x', '/etc', '.git', 'a/../b', 'a//b', 'a b', '-x', ''].map((root_dir) => [`app folder ${JSON.stringify(root_dir)}`, null, body({ spec: { app: 'my-app', git_url: 'https://git.example/x.git', root_dir } })] as [string, null, object]),
    ['git url on a port that builds cannot reach', null, body({ spec: { app: 'my-app', git_url: 'https://git.example:8443/x.git' } })],
    ['git ref that is an option', null, body({ spec: { app: 'my-app', git_url: 'https://git.example/x.git', git_ref: '--upload-pack' } })],
    ['more processes than the node allows', null, body({ plan: plan({ max_processes: 2048 }) })],
    ['database without a database server', null, body({ plan: plan({ extra: { database_mib: 100 } }) })],
    ['privileged port', null, body({ spec: { app: 'my-app', image: 'x/y:1', port: 80 } })],
    ['PORT override', null, body({ spec: { app: 'my-app', image: 'x/y:1', env: { PORT: '1' } } })],
    ['a copy that is no id', null, body({ restore_from: '../x' })],
    ['auto_update that is no switch', null, body({ spec: { app: 'my-app', git_url: 'https://git.example/x.git', auto_update: 'on' } })],
    ['zero cpu', null, body({ plan: plan({ cpu_millicores: 0 }) })],
  ])('refuses %s with 400 problem+json', async (_name, id, b) => {
    const r = await app.inject({ method: 'PUT', url: `/v1/rentals/${id ?? randomUUID()}`, headers: auth, payload: b as object });
    expect(r.statusCode).toBe(400);
    expect(r.headers['content-type']).toContain('application/problem+json');
  });

  it('returns 404 for an unknown rental and for a foreign namespace with the same name', async () => {
    const id = randomUUID();
    expect((await app.inject({ url: `/v1/rentals/${id}`, headers: auth })).statusCode).toBe(404);
    await kube.create({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: `rental-${id}` } });
    expect((await app.inject({ method: 'POST', url: `/v1/rentals/${id}/suspend`, headers: auth })).statusCode).toBe(404);
  });

  it('refuses a storage size change instead of failing half way', async () => {
    const id = randomUUID();
    await put(id);
    expect((await put(id, body({ plan: plan({ storage_gib: 5 }) }))).json().code).toBe('storage_change');
  });
});
