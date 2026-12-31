import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { Readable } from 'node:stream';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseConnections, parseVisits, traefikVisits } from '../../src/activity.js';
import { buildUploadApp } from '../../src/app.js';
import { Builds, buildJob } from '../../src/builds.js';
import { loadConfig } from '../../src/config.js';
import { Controller } from '../../src/controller.js';
import { Exports, type ObjectStore, exportJob } from '../../src/exports.js';
import type { KubeObject } from '../../src/kube/client.js';
import { migrate } from '../../src/migrate.js';
import { outboxStats, relayOnce } from '../../src/outbox.js';
import { Registry } from '../../src/registry.js';
import { Rentals } from '../../src/rentals.js';
import { Restores } from '../../src/restores.js';
import type { Reading, Store } from '../../src/store.js';
import { StudentDb } from '../../src/student-db.js';
import { readUsage } from '../../src/usage.js';
import { buildWaker } from '../../src/waker.js';
import { FakeKube } from './fake-kube.js';
import { PG_URL, direct, freshStore, plan, record, settings } from './helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const cfg = loadConfig({
  OIDC_ISSUER: 'http://one.test', DATABASE_URL: 'unused', BUILDS_ENABLED: '1', REGISTRY_PUSH_HOST: 'zot:5000', REGISTRY_PULL_HOST: 'registry.hosting.internal', REGISTRY_INSECURE: '1', REGISTRY_USERNAME: 'u', REGISTRY_PASSWORD: 'p',
  S3_ENDPOINT: 'http://s3', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b',
});
const GIT = 'https://git.example/me/app.git';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const COMMIT = 'b'.repeat(40);

let store: Store;
let drop: () => Promise<void>;
let kube: FakeKube;
let objects: ObjectStore & { data: Map<string, string> };
let exports_: Exports;
let restores: Restores;
let rentals: Rentals;
let controller: Controller;
let readings: Reading[];
let warnings: object[];
let clock: Date;
let visits: Map<string, number>;
let open: Set<string>;

beforeAll(async () => { ({ store, drop } = await freshStore()); });
afterAll(() => drop());
beforeEach(async () => {
  await store.pool.query('TRUNCATE rental_states, tombstones, outbox, builds, exports, restores, update_checks, usage_counters, usage_samples');
  kube = new FakeKube();
  const data = new Map<string, string>();
  objects = {
    data,
    put: async (key, body) => { let s = ''; for await (const c of body) s += c; data.set(key, s); },
    get: async (key) => Readable.from([data.get(key)!]),
    delete: async (key) => void data.delete(key),
  };
  exports_ = new Exports(kube, store, settings, cfg.exports!, objects, 'test');
  const builds = new Builds(kube, store, cfg.build!, cfg.registry!);
  clock = new Date();
  restores = new Restores(kube, store, settings, cfg.exports!, objects);
  rentals = new Rentals(kube, settings, store, { builds, exports: exports_, restores }, () => clock, direct);
  visits = new Map();
  open = new Set();
  readings = [];
  warnings = [];
  controller = new Controller({
    store, rentals, builds, exports: exports_, restores, readUsage: async () => readings, idleSleep: { minutes: 30, visits: async () => ({ requests: visits, open }) }, usage: { ...cfg.usage, abuseHours: 1 }, outboxRetentionDays: 14,
    log: { info: () => undefined, warn: (o) => warnings.push(o), error: (o) => { if ('export_id' in o || ('part' in o && o.part === 'restores')) return; throw Object.assign(new Error('controller error'), { cause: o }); } },
  });
});

const events = async () => (await store.pool.query<{ payload: any }>('SELECT payload FROM outbox ORDER BY n')).rows.map((r) => r.payload);

describe('events', () => {
  it('announces each change once, in the shape of the event schema', async () => {
    const id = randomUUID();
    const owner = randomUUID();
    await rentals.put(id, owner, plan(), { app: 'evt', image: 'x/y:1' }, undefined);
    await rentals.put(id, owner, plan(), { app: 'evt', image: 'x/y:1' }, undefined);
    (kube.find('Deployment', `rental-${id}`, 'app') as any).status = { availableReplicas: 1 };
    await controller.tick();
    await controller.tick();
    await rentals.suspend(id);
    await rentals.delete(id);
    await rentals.delete(id);
    const all = await events();
    expect(all.map((e) => e.data.state)).toEqual(['pending', 'running', 'suspended', 'deleted']);
    const dir = new URL('../schemas/', import.meta.url);
    const read = (f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    const ajv = new Ajv2020({ strict: false });
    (addFormats as any)(ajv);
    ajv.addSchema(read('envelope.schema.json'));
    const valid = ajv.compile(read('rental.state_changed.schema.json'));
    for (const e of all) expect(valid(e), JSON.stringify(valid.errors)).toBe(true);
  });

  it('marks events sent only after the broker confirmed them', async () => {
    for (const app of ['aaa', 'bbb']) await store.recordState({ rentalId: randomUUID(), ownerSub: randomUUID(), app }, 'pending', 'x');
    let n = 0;
    await expect(relayOnce(store.pool, async () => { if (++n === 2) throw new Error('broker down'); })).rejects.toThrow('broker down');
    expect((await outboxStats(store.pool)).pending).toBe(1);
    expect(await relayOnce(store.pool, async () => undefined)).toBe(1);
  });
});

describe('builds', () => {
  const finishJob = async (buildId: string, type: 'Complete' | 'Failed', statuses: { gate?: object; clone?: object; detect?: object; build?: object; push?: object }, reason?: string) => {
    (kube.find('Job', 'hosting-builds', `build-${buildId}`) as any).status = { conditions: [{ type, status: 'True', reason }] };
    const st = (name: string, terminated?: object) => ({ name, state: terminated ? { terminated } : { waiting: {} } });
    await kube.create({
      apiVersion: 'v1', kind: 'Pod', metadata: { name: `p-${buildId}`, namespace: 'hosting-builds', labels: { 'crisper.homes/build-id': buildId } },
      status: { initContainerStatuses: [st('network-gate', statuses.gate), st('clone', statuses.clone), st('detect', statuses.detect), st('build', statuses.build)], containerStatuses: [st('push', statuses.push)] },
    });
  };
  const start = async (app = 'built') => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan(), { app, git_url: GIT }, undefined);
    await controller.tick();
    return { id, build: (await store.latestBuild(id))! };
  };

  it('builds, deploys the image by digest, stores commit and log, removes the job', async () => {
    const { id, build } = await start();
    expect(build.state).toBe('running');
    kube.logs = [['container=build', 'step 1\0/3']];
    await finishJob(build.id, 'Complete', { clone: { exitCode: 0, message: COMMIT }, detect: { exitCode: 0, message: 'flask' }, build: { exitCode: 0 }, push: { exitCode: 0, message: DIGEST } });
    await controller.tick();
    const dep = kube.find('Deployment', `rental-${id}`, 'app')!.spec as any;
    expect(dep.replicas).toBe(1);
    expect(dep.template.spec.containers[0].image).toBe(`registry.hosting.internal/rentals/${id}@${DIGEST}`);
    expect(await store.latestBuild(id)).toMatchObject({ state: 'succeeded', commit_sha: COMMIT, stack: 'flask' });
    expect(await rentals.buildLog(id, build.id)).toContain('step 1/3');
    expect(kube.find('Job', 'hosting-builds', `build-${build.id}`)).toBeUndefined();
    expect((await rentals.get(id)).message).toBe('The app is starting.');
  });

  describe('a ready image', () => {
    const IMAGE = 'docker.io/name/app:1.0';
    const fetchJob = async (buildId: string, type: 'Complete' | 'Failed', fetch: object | undefined, more: { push?: object; reason?: string; pod?: string } = {}) => {
      (kube.find('Job', 'hosting-builds', `build-${buildId}`) as any).status = { conditions: [{ type, status: 'True', reason: more.reason }] };
      await kube.create({
        apiVersion: 'v1', kind: 'Pod', metadata: { name: `p-${buildId}`, namespace: 'hosting-builds', labels: { 'crisper.homes/build-id': buildId } },
        status: { reason: more.pod, initContainerStatuses: [{ name: 'fetch', state: fetch ? { terminated: fetch } : {} }], containerStatuses: [{ name: 'push', state: more.push ? { terminated: more.push } : {} }] },
      });
    };
    const ready = async (app: string) => {
      const strict = new Rentals(kube, settings, store, { builds: new Builds(kube, store, cfg.build!, cfg.registry!) });
      const id = randomUUID();
      await strict.put(id, randomUUID(), plan(), { app, image: IMAGE }, undefined);
      const waiting = await strict.get(id);
      await controller.tick();
      return { id, strict, waiting, build: (await store.latestBuild(id))! };
    };

    it('is copied into our registry in the sandbox and runs from there, never from its own address', async () => {
      const { id, strict, waiting, build } = await ready('ready-image');
      expect(waiting).toMatchObject({ state: 'pending', message: 'The image is being fetched.' });
      expect(build).toMatchObject({ state: 'running', source_image: IMAGE, git_url: '', stack: 'image' });
      const pod = (kube.find('Job', 'hosting-builds', `build-${build.id}`)!.spec as any).template.spec;
      expect(pod.initContainers.map((c: any) => c.name)).toEqual(['network-gate', 'fetch']);
      expect(pod.initContainers[1].volumeMounts.map((m: any) => m.name)).not.toContain('auth');
      expect(pod.runtimeClassName).toBe('gvisor');
      await fetchJob(build.id, 'Complete', { exitCode: 0 }, { push: { exitCode: 0, message: DIGEST } });
      await controller.tick();
      expect((kube.find('Deployment', `rental-${id}`, 'app')!.spec as any).template.spec.containers[0].image).toBe(`registry.hosting.internal/rentals/${id}@${DIGEST}`);
      const owner = (await strict.record(id)).owner_sub;
      await strict.put(id, owner, plan(), { app: 'ready-image', image: IMAGE }, undefined);
      expect(await store.builds(id)).toHaveLength(1); // the same again: nothing to fetch
      expect((await strict.rebuild(id)).source_image).toBe(IMAGE);
      await strict.put(id, owner, plan(), { app: 'ready-image', git_url: GIT }, undefined);
      expect(await store.latestBuild(id)).toMatchObject({ source_image: null, git_url: GIT });
    });

    it.each([
      ['larger than 2 GB', { exitCode: 3 }, {}, /larger than 2 GB/],
      ['growing past the disk of the job', undefined, { pod: 'Evicted' }, /larger than 2 GB/],
      ['unknown or private', { exitCode: 1 }, {}, /could not be downloaded.*public/],
      ['too slow', undefined, { reason: 'DeadlineExceeded' }, /too long/],
      ['not storable', { exitCode: 0 }, {}, /could not be stored/],
    ])('%s is said in plain words', async (_n, fetch, more, message) => {
      const { id, strict, build } = await ready('bad-image');
      await fetchJob(build.id, 'Failed', fetch, more);
      await controller.tick();
      expect(await strict.get(id)).toMatchObject({ state: 'failed', message: expect.stringMatching(message) });
      expect((await strict.get(id)).message).not.toMatch(/The build failed/);
    });

    it('that needs administrator rights is told apart from any other crash', async () => {
      const crash = async (app: string, spec: object, log: string) => {
        const id = randomUUID();
        await rentals.put(id, randomUUID(), plan(), { app, ...spec }, undefined);
        const ns = kube.find('Namespace', undefined, `rental-${id}`)!;
        const r = JSON.parse(ns.metadata.annotations!['crisper.homes/record']!);
        ns.metadata.annotations!['crisper.homes/record'] = JSON.stringify({ ...r, built_image: 'x' });
        await kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'app-1', namespace: `rental-${id}`, labels: { 'crisper.homes/component': 'app' } }, status: { containerStatuses: [{ state: { waiting: { reason: 'CrashLoopBackOff' } } }] } });
        kube.logs = [['container=app', log]];
        const v = await rentals.get(id);
        expect(v.state).toBe('failed');
        return v.message;
      };
      expect(await crash('root-image', { image: IMAGE }, 'nginx: [emerg] bind() to 0.0.0.0:80 failed (13: Permission denied)')).toMatch(/This image needs administrator rights/);
      expect(await crash('ro-image', { image: IMAGE }, 'mkdir() "/var/cache/nginx" failed (30: Read-only file system)')).toMatch(/This image needs administrator rights/);
      expect(await crash('ro-code', { git_url: GIT }, "Error: EROFS: read-only file system, open '/app/x'")).toMatch(/Only \/data and \/tmp/);
      expect(await crash('plain-crash', { image: IMAGE }, 'TypeError: x is undefined')).toMatch(/keeps crashing/);
      expect(await crash('db-rights', { git_url: GIT }, 'ERROR: permission denied for table users')).toMatch(/keeps crashing/);
    });
  });

  it('are refused until they are switched on', async () => {
    const closed = loadConfig({ OIDC_ISSUER: 'http://x', DATABASE_URL: 'x', REGISTRY_PUSH_HOST: 'z', REGISTRY_USERNAME: 'u', REGISTRY_PASSWORD: 'p' });
    expect(closed.build).toBeUndefined();
    await expect(new Rentals(kube, settings, store).put(randomUUID(), randomUUID(), plan(), { app: 'closed', git_url: GIT }, undefined)).rejects.toThrow(/not configured/);
  });

  it('old records go after 90 days, but not the one that is deployed', async () => {
    const { id } = await start('old');
    await store.queueBuild(id, { git_url: GIT, git_ref: 'v2' });
    await store.pool.query("UPDATE builds SET state = 'succeeded', finished_at = now() - interval '100 days'");
    await store.purge({ outboxDays: 14, usageDays: 90 });
    expect((await store.builds(id)).map((b) => b.git_ref)).toEqual(['v2']);
  });

  it.each([
    ['a wrong app folder', { clone: { exitCode: 3 } }, undefined, /folder does not exist/],
    ['an unknown kind of app', { clone: { exitCode: 0 }, detect: { exitCode: 3, message: 'Name it index.html.' } }, undefined, /failed\. Name it index\.html/],
    ['clone failure', { clone: { exitCode: 128 } }, undefined, /could not be downloaded/],
    ['build error', { clone: { exitCode: 0 }, build: { exitCode: 1 } }, undefined, /did not build/],
    ['out of memory', { clone: { exitCode: 0 }, build: { exitCode: 137, reason: 'OOMKilled' } }, undefined, /memory/],
    ['timeout', {}, 'DeadlineExceeded', /too long/],
    ['a machine where the network rules do not work', { gate: { exitCode: 1 } }, undefined, /could not start/],
    ['a forged digest', { clone: { exitCode: 0 }, build: { exitCode: 0 }, push: { exitCode: 0, message: 'evil/image:1' } }, 'forged', /could not be stored/],
  ])('reports %s in plain words', async (_n, statuses, reason, message) => {
    const { id, build } = await start();
    await finishJob(build.id, reason === 'forged' ? 'Complete' : 'Failed', statuses, reason);
    await controller.tick();
    expect(await rentals.get(id)).toMatchObject({ state: 'failed', message: expect.stringMatching(message) });
  });

  it('runs a limited number at once, and a newer build replaces an older one', async () => {
    const one = await start('one');
    await start('two');
    const three = await start('three');
    expect((await store.latestBuild(three.id))!.state).toBe('queued');
    const owner = (await rentals.record(one.id)).owner_sub;
    await rentals.put(one.id, owner, plan(), { app: 'one', git_url: GIT, git_ref: 'v2' }, undefined);
    expect(kube.find('Job', 'hosting-builds', `build-${one.build.id}`)).toBeUndefined();
    await controller.tick();
    expect((await store.latestBuild(three.id))!.state).toBe('running');
  });

  it('deploys again on request, while the running version stays up', async () => {
    const { id, build } = await start('again');
    await finishJob(build.id, 'Complete', { clone: { exitCode: 0, message: COMMIT }, build: { exitCode: 0 }, push: { exitCode: 0, message: DIGEST } });
    await controller.tick();
    const next = await rentals.rebuild(id);
    expect(next).toMatchObject({ state: 'queued', git_url: GIT });
    expect((await rentals.rebuild(id)).id).toBe(next.id); // pressed twice
    await controller.tick();
    await finishJob(next.id, 'Failed', { clone: { exitCode: 0 }, build: { exitCode: 1 } });
    await controller.tick();
    expect((await rentals.get(id)).state).toBe('pending'); // still the first image, not "failed"
    expect((kube.find('Deployment', `rental-${id}`, 'app')!.spec as any).template.spec.containers[0].image).toContain(DIGEST);
  });

  it('at most 20 a day for one app, however they are asked for', async () => {
    const { id } = await start('busy-builder');
    const owner = (await rentals.record(id)).owner_sub;
    const spec = (git_ref: string) => ({ app: 'busy-builder', git_url: GIT, git_ref });
    for (let i = 1; i < 20; i++) await rentals.put(id, owner, plan(), spec(`v${i}`), undefined);
    await controller.tick();
    await expect(rentals.rebuild(id)).rejects.toThrow(/20 times in the last 24 hours/);
    await expect(rentals.put(id, owner, plan(), spec('v20'), undefined)).rejects.toThrow(/limit/);
    expect((await rentals.record(id)).spec.git_ref).toBe('v19'); // refused before anything changed
    await rentals.put(id, owner, plan(), spec('v19'), { A: '1' }); // no new build: allowed
    await store.pool.query("UPDATE builds SET created_at = created_at - interval '25 hours' WHERE git_ref = 'v1'");
    expect((await rentals.rebuild(id)).state).toBe('queued');
  });

  it('another folder of the same repository is another source', async () => {
    const { id, build } = await start('folder');
    const owner = (await rentals.record(id)).owner_sub;
    await rentals.put(id, owner, plan(), { app: 'folder', git_url: GIT, root_dir: 'frontend' }, undefined);
    const latest = (await store.latestBuild(id))!;
    expect(latest).toMatchObject({ root_dir: 'frontend', state: 'queued' });
    expect(latest.id).not.toBe(build.id);
  });

  it('uses the cache for images and packages when there is one, and the internet when not', () => {
    const steps = (over: object, source: object) => (buildJob({ ...cfg.build!, ...over }, cfg.registry!, { id: randomUUID(), rental_id: randomUUID(), git_url: GIT, git_ref: null, root_dir: null, ...source }).spec as any).template.spec.initContainers;
    const env = (all: any[], step: string, name: string) => all.find((c) => c.name === step).env.find((e: any) => e.name === name).value as string;
    const git = steps({ cacheHost: 'cache.example.test' }, {});
    expect(env(git, 'clone', 'BUILDKIT_CONFIG')).toBe('[registry."docker.io"]\n  mirrors = ["cache.example.test:8080", "mirror.gcr.io"]\n[registry."cache.example.test:8080"]\n  http = true');
    expect(env(git, 'build', 'PACKAGE_ARGS').split(' ')).toContain('npm_config_registry=http://cache.example.test:8081/');
    expect(env(steps({ cacheHost: 'cache.example.test' }, { source_image: 'docker.io/a/b:1' }), 'fetch', 'REGISTRIES_CONFIG')).toMatch(/cache\.example\.test:8080"\ninsecure = true\n[^]*mirror\.gcr\.io/);
    const without = steps({}, {});
    expect(env(without, 'clone', 'BUILDKIT_CONFIG')).toBe('[registry."docker.io"]\n  mirrors = ["mirror.gcr.io"]');
    expect(env(without, 'build', 'PACKAGE_ARGS')).toBe('');
  });

  it('gives student code neither registry credentials nor a cluster token', () => {
    const spec = (buildJob(cfg.build!, cfg.registry!, { id: randomUUID(), rental_id: randomUUID(), git_url: GIT, git_ref: '$(id)', root_dir: null }).spec as any).template.spec;
    const build = spec.initContainers.find((c: any) => c.name === 'build');
    expect(build.volumeMounts.map((m: any) => m.name)).not.toContain('auth');
    expect(spec.containers[0].volumeMounts.map((m: any) => m.name)).toContain('auth');
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(JSON.stringify(spec)).not.toMatch(/"privileged":true|hostPath/);
    expect(spec.initContainers.map((c: any) => c.name)).toEqual(['network-gate', 'clone', 'detect', 'build']);
    expect(spec.initContainers.map((c: any) => c.command.join(' ')).join(' ')).not.toContain('$(id)');
  });
});

describe('exports', () => {
  it('is ready only when the archive arrived and the job succeeded; the token works once', async () => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan(), { app: 'exp', image: 'x/y:1' }, undefined);
    const x = await rentals.startExport(id);
    expect((await rentals.startExport(id)).id).toBe(x.id);
    const job = kube.find('Job', `rental-${id}`, `export-${x.id}`) as any;
    const token = job.spec.template.spec.containers[0].env[0].value as string;
    const upload = buildUploadApp('silent', (i, t, b) => exports_.receive(i, t, b, 100), (i, t) => restores.send(i, t));
    const send = (t: string, payload: string) => upload.inject({ method: 'PUT', url: `/exports/${x.id}`, headers: { authorization: `Bearer ${t}`, 'content-type': 'application/zstd' }, payload });
    expect((await send('0'.repeat(64), 'data')).statusCode).toBe(401);
    expect((await send(token, 'archive')).statusCode).toBe(204);
    expect((await send(token, 'again')).statusCode).toBe(401);
    await controller.tick();
    expect((await rentals.getExport(id, x.id)).state).toBe('running');
    job.status = { conditions: [{ type: 'Complete', status: 'True' }] };
    await controller.tick();
    expect(await rentals.getExport(id, x.id)).toMatchObject({ state: 'ready', bytes: '7' });
    expect(objects.data.get(x.object_key)).toBe('archive');
    expect(x.object_key).toMatch(new RegExp(`^test/hosting/${id}/[0-9a-f-]{36}\\.tar\\.zst$`));
    await controller.tick();
    expect(objects.data.size).toBe(1);
    await store.pool.query("UPDATE exports SET updated_at = now() - interval '8 days'");
    await controller.tick(9e15);
    expect(objects.data.size).toBe(0);
  });

  it('refuses archives over the limit and cut-off uploads, and cleans up after a failed job', async () => {
    for (const body of [Readable.from(['x'.repeat(200)]), new Readable({ read() { this.push('part'); this.destroy(); } })]) {
      const id = randomUUID();
      await rentals.put(id, randomUUID(), plan(), { app: `exp-${id.slice(0, 6)}`, image: 'x/y:1' }, undefined);
      const x = await rentals.startExport(id);
      const job = kube.find('Job', `rental-${id}`, `export-${x.id}`) as any;
      await expect(exports_.receive(x.id, job.spec.template.spec.containers[0].env[0].value, body, 100)).rejects.toThrow();
      job.status = { conditions: [{ type: 'Failed', status: 'True' }] };
      await controller.tick();
      expect((await rentals.getExport(id, x.id)).state).toBe('failed');
    }
    expect(objects.data.size).toBe(0);
  });

  it('ends as failed when the storage itself does not work', async () => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan(), { app: 'no-bucket', image: 'x/y:1' }, undefined);
    const x = await rentals.startExport(id);
    (kube.find('Job', `rental-${id}`, `export-${x.id}`) as any).status = { conditions: [{ type: 'Failed', status: 'True' }] };
    objects.delete = async () => { throw new Error('NoSuchBucket'); };
    await controller.tick();
    expect((await rentals.getExport(id, x.id)).state).toBe('failed');
  });

  it('of an app without stored data is empty, at once', async () => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan({ storage_gib: 0 }), { app: 'no-data', image: 'x/y:1' }, undefined);
    const x = await rentals.startExport(id);
    expect(x).toMatchObject({ state: 'empty', message: 'This app has no stored data.' });
    expect((await rentals.getExport(id, x.id)).state).toBe('empty');
    await store.pool.query("UPDATE exports SET updated_at = now() - interval '8 days'");
    await controller.tick(9e15);
    await expect(rentals.getExport(id, x.id)).rejects.toThrow();
  });

  it('a copy that is too large fails with a text the student understands', async () => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan(), { app: 'huge', image: 'x/y:1' }, undefined);
    const x = await rentals.startExport(id);
    (kube.find('Job', `rental-${id}`, `export-${x.id}`) as any).status = { conditions: [{ type: 'Failed', status: 'True' }] };
    await kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'e', namespace: `rental-${id}`, labels: { 'batch.kubernetes.io/job-name': `export-${x.id}` } }, status: { initContainerStatuses: [{ name: 'pack', state: { terminated: { exitCode: 3 } } }] } });
    await controller.tick();
    expect(await rentals.getExport(id, x.id)).toMatchObject({ state: 'failed', message: expect.stringMatching(/larger than 2 GB/) });
  });

  it('warns long before that, once, without flipping at the limit', async () => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan({ storage_gib: 5 }), { app: 'filling', image: 'x/y:1' }, undefined);
    (kube.find('Deployment', `rental-${id}`, 'app') as any).status = { availableReplicas: 1 };
    const seen = [];
    for (const [i, gib] of [1.45, 1.6, 1.45, 1.3].entries()) {
      readings = [{ rentalId: id, ownerSub: randomUUID(), runningSince: undefined, storageBytes: 1, usedBytes: gib * 1024 ** 3, pods: [] }];
      await controller.tick(1e12 + i * 4e5);
      seen.push(/2 GB/.test((await rentals.get(id)).message));
    }
    expect(seen).toEqual([false, true, true, false]);
  });

  it('a deleted app keeps its last copy; "delete permanently" leaves nothing, also later and while a copy arrives', async () => {
    const make = async (app: string) => {
      const id = randomUUID();
      await rentals.put(id, randomUUID(), plan(), { app, image: 'x/y:1' }, undefined);
      const x = await rentals.startExport(id);
      const job = kube.find('Job', `rental-${id}`, `export-${x.id}`) as any;
      return { id, x, job, token: job.spec.template.spec.containers[0].env[0].value as string };
    };
    const a = await make('kept-copy');
    await exports_.receive(a.x.id, a.token, Readable.from(['zst']));
    a.job.status = { conditions: [{ type: 'Complete', status: 'True' }] };
    await controller.tick();
    await rentals.delete(a.id);
    expect(objects.data.size).toBe(1);
    expect((await rentals.getExport(a.id, a.x.id)).state).toBe('ready');
    await rentals.delete(a.id, true);
    expect(objects.data.size).toBe(0);
    await expect(rentals.getExport(a.id, a.x.id)).rejects.toThrow();

    const b = await make('gone-copy');
    const slow = new Readable({ read() { /* pushed below */ } });
    const arriving = exports_.receive(b.x.id, b.token, slow);
    slow.push('half');
    await rentals.delete(b.id, true);
    slow.push(null);
    await arriving;
    expect(objects.data.size).toBe(0);
  });

  it('mounts the data read-only', () => {
    const c = (exportJob(settings, cfg.exports!, record({ has_database: true }), randomUUID(), 't').spec as any).template.spec;
    for (const x of [...c.initContainers, ...c.containers]) for (const m of x.volumeMounts ?? []) expect([x.name, m.name, !!m.readOnly]).toEqual([x.name, m.name, !((x.name === 'dump' && m.name === 'dump') || (x.name === 'pack' && ['out', 'about'].includes(m.name)))]);
    expect(c.runtimeClassName).toBe('gvisor');
  });
});

describe('a new app from a last copy', () => {
  const owner = randomUUID();
  /** An app that ended: deleted, with its copy still there. */
  const ended = async (app: string, content = 'archive') => {
    const id = randomUUID();
    await rentals.put(id, owner, plan(), { app, image: 'x/y:1' }, undefined);
    const x = await rentals.startExport(id);
    const job = kube.find('Job', `rental-${id}`, `export-${x.id}`) as any;
    await exports_.receive(x.id, job.spec.template.spec.containers[0].env[0].value, Readable.from([content]));
    job.status = { conditions: [{ type: 'Complete', status: 'True' }] };
    await controller.tick();
    await rentals.delete(id);
    return x.id;
  };
  const jobOf = async (id: string) => kube.find('Job', `rental-${id}`, `restore-${(await store.restore(id))!.id}`) as any;
  const replicas = (id: string) => (kube.find('Deployment', `rental-${id}`, 'app')!.spec as any).replicas;
  const again = (id: string, from: string) => rentals.put(id, owner, plan(), { app: 'reborn', image: 'x/y:1' }, undefined, from);

  it('starts only when its data is back; the copy is fetched once with a token; repeating the request changes nothing', async () => {
    const from = await ended('reborn');
    const id = randomUUID();
    expect(await again(id, from)).toMatchObject({ state: 'pending', message: expect.stringMatching(/put back/) });
    expect([replicas(id), kube.find('Ingress', `rental-${id}`, 'app')]).toEqual([0, undefined]);
    expect(await rentals.wake('reborn')).toBe('starting');
    await expect(rentals.startExport(id)).rejects.toMatchObject({ code: 'restoring' });
    const job = await jobOf(id);
    const [token, url] = job.spec.template.spec.initContainers[1].env.map((e: any) => e.value);
    const listener = buildUploadApp('silent', async () => false, (i, t) => restores.send(i, t));
    const get = (t: string) => listener.inject({ url: new URL(url).pathname, headers: { authorization: `Bearer ${t}` } });
    expect((await get('0'.repeat(64))).statusCode).toBe(401);
    expect(await get(token)).toMatchObject({ statusCode: 200, body: 'archive', headers: { 'content-length': '7' } });
    expect((await get(token)).statusCode).toBe(401);
    await again(id, from);
    expect((await jobOf(id)).metadata.name).toBe(job.metadata.name);
    await controller.tick();
    expect(replicas(id)).toBe(0);
    job.status = { conditions: [{ type: 'Complete', status: 'True' }] };
    await controller.tick();
    expect(replicas(id)).toBe(1);
    expect((await rentals.get(id)).message).toBe('The app is starting.');
    expect(await jobOf(id)).toBeUndefined();
    await again(id, from); // long after: newer data must stay
    expect([replicas(id), await jobOf(id)]).toEqual([1, undefined]);
    expect((await rentals.record(id)).restoring).toBeUndefined();
  });

  it.each([[7, /does not fit/], [5, /has none.*database/], [6, /no storage/], [1, /could not be put back/]])('a failure (exit code %i) is explained, the app does not start with half of its data, and the same request tries again', async (exitCode, text) => {
    const from = await ended('reborn');
    const id = randomUUID();
    await again(id, from);
    const first = await jobOf(id);
    first.status = { conditions: [{ type: 'Failed', status: 'True' }] };
    await kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'r', namespace: `rental-${id}`, labels: { 'batch.kubernetes.io/job-name': first.metadata.name } }, status: { containerStatuses: [{ name: 'unpack', state: { terminated: { exitCode } } }] } });
    await controller.tick();
    expect(await rentals.get(id)).toMatchObject({ state: 'failed', message: expect.stringMatching(text) });
    expect(await rentals.wake('reborn')).toBe('broken');
    expect(replicas(id)).toBe(0);
    expect(await again(id, from)).toMatchObject({ state: 'pending' });
    expect((await jobOf(id)).metadata.name).not.toBe(first.metadata.name);
  });

  it('refuses the copy of somebody else, one that is gone, and an app that already exists; an empty copy is no obstacle', async () => {
    const from = await ended('reborn');
    const refused = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
    await refused(rentals.put(randomUUID(), randomUUID(), plan(), { app: 'thief', image: 'x/y:1' }, undefined, from), 'copy_unavailable');
    expect(kube.find('ConfigMap', 'hosting-system', 'app-thief')).toBeUndefined();
    await refused(again(randomUUID(), randomUUID()), 'copy_unavailable');
    const old = randomUUID();
    await rentals.put(old, owner, plan(), { app: 'reborn', image: 'x/y:1' }, undefined);
    await refused(again(old, from), 'not_new');
    const none = randomUUID();
    await rentals.put(none, owner, plan({ storage_gib: 0 }), { app: 'nothing', image: 'x/y:1' }, undefined);
    const empty = await rentals.startExport(none);
    const id = randomUUID();
    await rentals.put(id, owner, plan(), { app: 'fresh', image: 'x/y:1' }, undefined, empty.id);
    expect(replicas(id)).toBe(1);
  });

  it('the copy is not deleted under a running restore', async () => {
    const from = await ended('reborn');
    const id = randomUUID();
    await again(id, from);
    await store.pool.query("UPDATE exports SET updated_at = now() - interval '8 days'");
    await controller.tick(9e15);
    expect(objects.data.size).toBe(1);
    (await jobOf(id)).status = { conditions: [{ type: 'Complete', status: 'True' }] };
    await controller.tick(9.1e15);
    await controller.tick(9.2e15);
    expect(objects.data.size).toBe(0);
  });
});

describe('usage', () => {
  const r = (over: Partial<Reading> & { rentalId: string }): Reading => ({ ownerSub: randomUUID(), runningSince: new Date(Date.now() - 100_000), storageBytes: 5, pods: [{ uid: 'p1', cpuNs: 10e9, txBytes: 1000, memoryBytes: 100 }], ...over });

  it('turns cumulative counters into differences and never counts time twice', async () => {
    const a = r({ rentalId: randomUUID() });
    await store.addUsage([a]);
    const first = await store.usageSince(new Date(0));
    expect(first.items[0]).toMatchObject({ seconds_running: 100, cpu_seconds: 10, egress_bytes: 1000, memory_byte_seconds: expect.closeTo(10_000, -2), storage_bytes: 5 });
    expect((await store.usageSince(first.until)).items).toEqual([]);
    await new Promise((d) => setTimeout(d, 5));
    await store.addUsage([{ ...a, pods: [{ uid: 'p1', cpuNs: 12e9, txBytes: 1500, memoryBytes: 100 }] }]);
    const second = await store.usageSince(first.until);
    expect(second.items[0]).toMatchObject({ seconds_running: 0, cpu_seconds: 2, egress_bytes: 500 });
    await store.addUsage([{ ...a, runningSince: undefined, pods: [{ uid: 'p1', cpuNs: 1e9, txBytes: 10, memoryBytes: 0 }] }]);
    expect((await store.usageSince(new Date(0))).items[0]).toMatchObject({ cpu_seconds: 13, storage_bytes: 5 });
  });

  it('reads pods of the right namespace, and reports storage of a suspended app', async () => {
    const x = record();
    const ns = `rental-${x.rental_id}`;
    const stats = async () => [
      { podRef: { name: 'a', namespace: ns, uid: 'u1' }, cpu: { usageCoreNanoSeconds: 5 }, memory: { workingSetBytes: 6 }, network: { txBytes: 7 } },
      { podRef: { name: 'b', namespace: 'kube-system', uid: 'u2' } },
    ];
    expect(await readUsage(kube, stats, settings, [x])).toEqual([{ rentalId: x.rental_id, ownerSub: x.owner_sub, runningSince: undefined, storageBytes: 1024 ** 3, pods: [{ uid: 'u1', cpuNs: 5, memoryBytes: 6, txBytes: 7 }] }]);
  });

  it('flags an app that burns its whole CPU plan for hours, once', async () => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan({ cpu_millicores: 500 }), { app: 'miner', image: 'x/y:1' }, undefined);
    readings = [r({ rentalId: id, runningSince: new Date(Date.now() - 3600_000), pods: [{ uid: 'm', cpuNs: 1790e9, txBytes: 0, memoryBytes: 0 }] })];
    await controller.tick(1e12);
    await controller.tick(2e12);
    expect(warnings).toEqual([expect.objectContaining({ rental_id: id })]);
  });
});

it('stops an app after its maximum run time and says why; resuming starts the clock again', async () => {
  const id = randomUUID();
  await rentals.put(id, randomUUID(), plan({ max_runtime_seconds: 3600 }), { app: 'timed', image: 'x/y:1' }, undefined);
  await controller.tick();
  expect((await rentals.get(id)).state).toBe('pending');
  clock = new Date(clock.getTime() + 3601_000);
  await controller.tick();
  expect(await rentals.get(id)).toMatchObject({ state: 'suspended', message: expect.stringMatching(/maximum run time/) });
  await rentals.resume(id);
  await controller.tick();
  expect((await rentals.get(id)).state).toBe('pending');
});

it('overlapping changes to one rental are applied one after the other', async () => {
  const id = randomUUID();
  const owner = randomUUID();
  await rentals.put(id, owner, plan(), { app: 'busy', image: 'x/y:1' }, undefined);
  await Promise.all([rentals.suspend(id), ...Array.from({ length: 15 }, () => rentals.put(id, owner, plan(), { app: 'busy', image: 'x/y:2' }, undefined))]);
  expect(await rentals.record(id)).toMatchObject({ desired: 'suspended', spec: { image: 'x/y:2' } });
});

describe('student databases', () => {
  const db = new StudentDb({ adminUrl: PG_URL, host: 'student-postgres', port: 5432 });
  afterAll(() => db.close());
  const connect = async (env: Record<string, string>, database = env.PGDATABASE!) => {
    const c = new pg.Client({ connectionString: PG_URL.replace(/\/\/.*@/, `//${env.PGUSER}:${env.PGPASSWORD}@`).replace(/\/[^/]+$/, `/${database}`) });
    c.on('error', () => undefined);
    await c.connect();
    return c;
  };

  it('gives each app its own database that others cannot open, limits its size, and drops it', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const [ea, eb] = [await db.provision(a), await db.provision(b)];
    const c = await connect(ea);
    await c.query('CREATE TABLE t AS SELECT 1 AS x');
    await expect(c.query('CREATE DATABASE other')).rejects.toThrow(/permission denied/);
    await expect(c.query('CREATE ROLE other')).rejects.toThrow(/permission denied/);
    await expect(connect(ea, eb.PGDATABASE)).rejects.toThrow(/permission denied/);
    await expect(connect(ea, 'postgres')).rejects.toThrow(/permission denied/);
    expect(await db.enforceSize(a, 100)).toBe('ok');
    await c.query("CREATE TABLE big AS SELECT repeat(md5(i::text), 30) AS s FROM generate_series(1, 4000) i"); // about 4 MiB
    expect(await db.enforceSize(a, 3)).toBe('read_only');
    const ro = await connect(ea);
    await expect(ro.query('CREATE TABLE no (x int)')).rejects.toThrow(/read-only/);
    expect(await db.enforceSize(a, 1)).toBe('blocked');
    await expect(connect(ea)).rejects.toThrow(/not permitted to log in/);
    await db.drop(a);
    await db.drop(a);
    await db.drop(b);
  });

  it('is created with the rental, passed as a Secret, and removed with it', async () => {
    const withDb = new Rentals(kube, settings, store, { studentDb: db }, undefined, direct);
    const id = randomUUID();
    await withDb.put(id, randomUUID(), plan({ extra: { database_mib: 50 } }), { app: 'with-db', image: 'x/y:1' }, undefined);
    const url = Buffer.from((kube.find('Secret', `rental-${id}`, 'app-db')!.data as any).DATABASE_URL, 'base64').toString();
    expect(url).toMatch(/^postgres:\/\/r_[0-9a-f]{32}:[0-9a-f]{48}@student-postgres:5432\//);
    expect(JSON.stringify(kube.find('Namespace', undefined, `rental-${id}`))).not.toContain(url.slice(20, 60));
    expect(kube.find('NetworkPolicy', `rental-${id}`, 'allow-student-database')).toBeDefined();
    await withDb.delete(id);
    expect((await store.pool.query('SELECT 1 FROM pg_database WHERE datname = $1', [`r_${id.replaceAll('-', '')}`])).rowCount).toBe(0);
  });
});

it('registry clean-up keeps images that a kept build shares', async () => {
  const digests: Record<string, string> = { new: 'sha256:1', same: 'sha256:1', old: 'sha256:2' };
  const deleted: string[] = [];
  const f = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/tags/list')) return Response.json({ tags: Object.keys(digests) });
    const ref = url.split('/').at(-1)!;
    if (init.method === 'DELETE') { deleted.push(ref); return new Response(null, { status: 202 }); }
    return new Response(null, { headers: { 'docker-content-digest': digests[ref]! } });
  }) as typeof fetch;
  await new Registry(cfg.registry!, f).prune('rentals/x', ['new']);
  expect(deleted).toEqual(['same', 'sha256:2']);
});

it('a namespace made by someone else is ignored', async () => {
  const foreign: KubeObject = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'x', labels: { 'app.kubernetes.io/managed-by': 'hosting-backend' }, annotations: { 'crisper.homes/record': JSON.stringify(record()) } } };
  await kube.create(foreign);
  expect(await rentals.all()).toEqual([]);
});

describe('sleeping apps', () => {
  const M = 60_000;
  const up = (id: string, n = 1) => { (kube.find('Deployment', `rental-${id}`, 'app') as any).status = { availableReplicas: n }; };
  const replicas = (id: string) => (kube.find('Deployment', `rental-${id}`, 'app')!.spec as any).replicas;
  const route = (id: string) => !!kube.find('Ingress', `rental-${id}`, 'app');
  const start = async (app: string) => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan(), { app, image: 'x/y:1' }, undefined);
    up(id);
    return id;
  };

  it('an app without visits sleeps, a visited one does not; the next visit starts it and it keeps its data', async () => {
    const [quiet, busy] = [await start('quiet'), await start('busy-site')];
    for (let t = 1; t <= 31; t++) { visits.set(busy, t); await controller.tick(1e12 + t * M); }
    expect([replicas(quiet), route(quiet)]).toEqual([0, false]);
    expect([replicas(busy), route(busy)]).toEqual([1, true]);
    expect(kube.find('PersistentVolumeClaim', `rental-${quiet}`, 'data')).toBeDefined();
    expect(await rentals.get(quiet)).toMatchObject({ state: 'running', message: expect.stringMatching(/asleep/) });

    up(quiet, 0);
    expect(await rentals.wake('quiet')).toBe('waking');
    expect([replicas(quiet), route(quiet)]).toEqual([1, false]); // no route yet: visitors keep seeing the waiting page
    expect(await rentals.get(quiet)).toMatchObject({ state: 'running', message: 'The app is waking up.' });
    expect(await rentals.wake('quiet')).toBe('waking');
    expect(route(quiet)).toBe(false);
    up(quiet);
    await controller.tick(1e12 + 32 * M);
    expect(route(quiet)).toBe(true);
    await controller.tick(1e12 + 33 * M);
    expect(replicas(quiet)).toBe(1); // waking counts as a visit
  });

  it('an open connection keeps an app awake without a single new request; the time starts when the last one closes', async () => {
    const id = await start('long-game');
    open.add(id);
    for (let t = 1; t <= 100; t++) await controller.tick(1e12 + t * M);
    expect(replicas(id)).toBe(1);
    open.clear();
    for (let t = 101; t < 131; t++) await controller.tick(1e12 + t * M);
    expect(replicas(id)).toBe(1);
    await controller.tick(1e12 + 131 * M);
    expect(replicas(id)).toBe(0);
  });

  it('reads the open connections of the ingress controller, and trusts only a complete list', async () => {
    expect(parseConnections('1500 x\n15002A0A:1F90 2\n0000000000000000FFFF000016002A0A:0050 1\n01002B0A:01BB 1\nend\n')).toEqual(new Set(['10.42.0.21', '10.42.0.22', '10.43.0.1']));
    for (const cut of ['', '15002A0A:1F90 2\n', '<html>']) expect(() => parseConnections(cut)).toThrow(/not complete/);

    const id = await start('one-socket');
    await start('no-socket');
    let list = '0100007F:1F90 1\nend\n';
    const server = createServer((q, r) => r.end(q.url === '/metrics' ? '' : list)).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as { port: number };
    const pod = (namespace: string, name: string, labels: Record<string, string>, podIP: string) => kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace, labels }, spec: { containers: [{ ports: [{ name: 'metrics', containerPort: port }, { name: 'connections', containerPort: port }] }] }, status: { phase: 'Running', podIP } } as KubeObject);
    const all = kube.list.bind(kube);
    // The fake lists one folder; a real server lists the pods of all namespaces at this path.
    kube.list = async (path: string, selector?: string) => (path === '/api/v1/pods' ? [...kube.objects.values()].filter((o) => o.kind === 'Pod' && o.metadata.labels?.['crisper.homes/component'] === 'app') as any : all(path, selector));
    try {
      await expect(traefikVisits(kube, settings)()).rejects.toThrow(/no running/);
      await pod('kube-system', 'traefik', { 'app.kubernetes.io/name': 'traefik' }, '127.0.0.1');
      await pod(`rental-${id}`, 'app-1', { 'crisper.homes/component': 'app', 'crisper.homes/rental-id': id, 'app.kubernetes.io/managed-by': 'hosting-backend' }, '127.0.0.1');
      expect((await traefikVisits(kube, settings)()).open).toEqual(new Set([id]));
      list = '0100007F:1F90 1\n';
      await expect(traefikVisits(kube, settings)()).rejects.toThrow(/not complete/);
    } finally {
      server.close();
    }
  });

  it('a woken app that crashes shows its error instead of waking for ever', async () => {
    const id = await start('crash-wake');
    expect(await rentals.sleep(id)).toBe(true);
    up(id, 0);
    await rentals.wake('crash-wake');
    await kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'app-1', namespace: `rental-${id}`, labels: { 'crisper.homes/component': 'app' } }, status: { containerStatuses: [{ state: { waiting: { reason: 'CrashLoopBackOff' } } }] } });
    await controller.tick();
    expect(await rentals.get(id)).toMatchObject({ state: 'failed' });
    expect(route(id)).toBe(true);
    expect(await rentals.wake('crash-wake')).toBe('broken'); // the ingress controller finds no pod behind the route
  });

  it('a new version takes the route away before the old pod goes, and gets it back when it is ready', async () => {
    const id = await start('swap-site');
    await controller.tick();
    expect(route(id)).toBe(true);
    const order: string[] = [];
    const [del, app] = [kube.delete.bind(kube), kube.apply.bind(kube)];
    kube.delete = async (p: string) => { if (p.includes('/ingresses/')) order.push('route off'); return del(p); };
    kube.apply = async (o: any) => { if (o.kind === 'Deployment') order.push('new pod'); return app(o); };
    await rentals.restart(id);
    expect(order).toEqual(['route off', 'new pod']);
    up(id, 0);
    await controller.tick();
    expect([route(id), await rentals.wake('swap-site')]).toEqual([false, 'starting']);
    up(id);
    await rentals.wake('swap-site'); // a visitor does not have to wait for the next pass
    expect(route(id)).toBe(true);
    await controller.tick();
    expect(route(id)).toBe(true);
  });

  it('tells a visitor why a new site is not there yet', async () => {
    const id = randomUUID();
    await rentals.put(id, randomUUID(), plan(), { app: 'brand-new', git_url: GIT }, undefined);
    expect(await rentals.wake('brand-new')).toBe('building');
    await store.finishBuild((await store.latestBuild(id))!.id, { state: 'failed', message: 'secret detail', log: '' });
    expect(await rentals.wake('brand-new')).toBe('build_failed');
    const up2 = randomUUID();
    await rentals.put(up2, randomUUID(), plan(), { app: 'first-start', image: 'x/y:1' }, undefined);
    expect(await rentals.wake('first-start')).toBe('starting');
  });

  it('never sleeps when the visits cannot be read, when it is not working, or when it is stopped', async () => {
    const [a, broken] = [await start('no-numbers'), await start('broken')];
    up(broken, 0);
    expect(await rentals.sleep(broken)).toBe(false);
    const blind = new Controller({ store, rentals, readUsage: async () => [], usage: cfg.usage, outboxRetentionDays: 14, idleSleep: { minutes: 1, visits: async () => { throw new Error('no metrics'); } }, log: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    for (let t = 1; t < 5; t++) await blind.tick(1e12 + t * M);
    expect(replicas(a)).toBe(1);
    await rentals.suspend(a);
    expect(await rentals.sleep(a)).toBe(false);
    expect(await rentals.wake('no-numbers')).toBe('stopped');
    expect(replicas(a)).toBe(0);
    expect(await rentals.wake('nobody-here')).toBe('unknown');
  });

  it.each(['restart', 'resume', 'env', 'put'])('%s wakes it', async (action) => {
    const id = await start(`by-${action}`);
    await rentals.sleep(id);
    if (action === 'env') await rentals.patchEnv(id, { A: '1' }, []);
    else if (action === 'put') await rentals.put(id, (await rentals.record(id)).owner_sub, plan(), { app: 'by-put', image: 'x/y:2' }, undefined);
    else await rentals[action as 'restart' | 'resume'](id);
    expect([replicas(id), route(id)]).toEqual([1, true]);
  });

  it('counts visits per app from the numbers of the ingress controller', () => {
    const id = randomUUID();
    const line = (code: number, service: string, n: string) => `traefik_service_requests_total{code="${code}",method="GET",protocol="http",service="${service}"} ${n}`;
    const text = ['# HELP x', line(200, `rental-${id}-app-http@kubernetes`, '1.5e+01'), line(404, `rental-${id}-app-http@kubernetes`, '2'), line(200, 'hosting-system-x@kubernetes', '9'), 'traefik_service_request_duration_seconds_count{service="rental-x"} 5'].join('\n');
    expect(parseVisits(text, 'rental-')).toEqual(new Map([[id, 17]]));
  });

  it('the page for visitors: waiting, unknown and hostile host names', async () => {
    const asked: string[] = [];
    const server = buildWaker('apps.example.test', async (app) => { asked.push(app); if (app === 'error') throw new Error('x'); return app === 'sleepy' ? 'waking' : app === 'bad-build' ? 'build_failed' : 'unknown'; }, () => undefined).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as { port: number };
    const get = (host: string, accept = 'text/html') => new Promise<{ status: number; body: string; headers: any }>((resolve, reject) => {
      request({ port, host: '127.0.0.1', path: '/x', headers: { host, accept } }, (res) => { let body = ''; res.on('data', (c) => { body += c; }).on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers })); }).on('error', reject).end();
    });
    try {
      const w = await get('Sleepy.apps.example.test:443');
      expect(w).toMatchObject({ status: 503, body: expect.stringMatching(/http-equiv="refresh".*waking up/), headers: { 'retry-after': '2', 'cache-control': 'no-store' } });
      const upgrade = await new Promise<{ status: number; headers: any }>((resolve, reject) => {
        request({ port, host: '127.0.0.1', path: '/echo', headers: { host: 'sleepy.apps.example.test', connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'eA==' } }, (res) => { res.resume(); resolve({ status: res.statusCode!, headers: res.headers }); }).on('error', reject).end();
      });
      expect(upgrade).toMatchObject({ status: 503, headers: { 'retry-after': '2' } }); // a WebSocket wakes it too
      expect((await get('sleepy.apps.example.test', '*/*')).body).toMatch(/^This site is waking up/);
      expect(w.body).toContain('#1FAE98');
      expect(w.body).not.toMatch(/src=|href=|url\(|https?:/); // nothing from outside
      expect(await get('bad-build.apps.example.test')).toMatchObject({ status: 503, body: expect.stringMatching(/refresh.*The last build failed.*The owner/s), headers: { 'retry-after': '30' } });
      expect(await get('error.apps.example.test')).toMatchObject({ status: 503, body: expect.stringMatching(/refresh/), headers: { 'cache-control': 'no-store' } });
      for (const h of ['none.apps.example.test', 'apps.example.test', 'evil.com', '<script>.apps.example.test', 'a.b.apps.example.test']) {
        const r = await get(h);
        expect(r.status).toBe(404);
        expect(r.body).not.toContain('script');
      }
      expect(asked).toEqual(['sleepy', 'bad-build', 'error', 'none']);
    } finally {
      server.close();
    }
  });
});

it('refuses new apps when the server is full, and never an existing one', async () => {
  const small = new Rentals(kube, settings, store, {}, undefined, { ...direct, maxApps: 1 });
  const [id, owner] = [randomUUID(), randomUUID()];
  await small.put(id, owner, plan(), { app: 'first', image: 'x/y:1' }, undefined);
  await small.put(id, owner, plan(), { app: 'first', image: 'x/y:2' }, undefined);
  await expect(small.put(randomUUID(), owner, plan(), { app: 'second', image: 'x/y:1' }, undefined)).rejects.toMatchObject({ code: 'server_full' });
  expect(kube.find('ConfigMap', 'hosting-system', 'app-second')).toBeUndefined();
});

it('rebuilds what a restored backup does not hold', async () => {
  const id = randomUUID();
  await rentals.put(id, randomUUID(), plan(), { app: 'restored', image: 'x/y:1' }, undefined);
  for (const [path, o] of kube.objects) if (!['Namespace', 'Secret', 'PersistentVolumeClaim', 'ConfigMap'].includes(o.kind)) kube.objects.delete(path);
  await controller.tick();
  for (const kind of ['ResourceQuota', 'NetworkPolicy', 'Deployment', 'Ingress']) expect([...kube.objects.values()].some((o) => o.kind === kind), kind).toBe(true);
});

it('migrations: up on an empty database, back, and up again', async () => {
  const { store: s, url, drop: gone } = await freshStore();
  try {
    const tables = async () => (await s.pool.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2")).rows;
    const before = await tables();
    await migrate(url, true, 'down');
    expect((await tables()).map((r: { table_name: string }) => r.table_name).filter((t) => t !== 'pgmigrations')).toEqual([]);
    await migrate(url, true);
    expect(await tables()).toEqual(before);
  } finally {
    await gone();
  }
});
