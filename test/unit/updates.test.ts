/** Automatic updates with a real git repository on this machine: the scripts of the jobs really run, only Kubernetes is faked. */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Builds, CLONE } from '../../src/builds.js';
import { loadConfig } from '../../src/config.js';
import { Controller } from '../../src/controller.js';
import type { KubeObject } from '../../src/kube/client.js';
import { Rentals } from '../../src/rentals.js';
import type { Store } from '../../src/store.js';
import { Updates } from '../../src/updates.js';
import { FakeKube } from './fake-kube.js';
import { freshStore, plan, settings } from './helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const cfg = loadConfig({ OIDC_ISSUER: 'http://one.test', DATABASE_URL: 'x', BUILDS_ENABLED: '1', REGISTRY_PUSH_HOST: 'zot:5000', REGISTRY_PULL_HOST: 'registry.hosting.internal', REGISTRY_USERNAME: 'u', REGISTRY_PASSWORD: 'p' });
const GIT = 'https://git.example/me/app.git';
const S = 1000;
const dir = mkdtempSync(path.join(tmpdir(), 'updates-'));
const repo = path.join(dir, 'me/app.git');
/** The address in the rental leads to the folder on this machine. */
const gitEnv = { PATH: process.env.PATH!, HOME: dir, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${dir}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://git.example/', GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...a], { encoding: 'utf8', env: gitEnv, stdio: 'pipe' }).trim();
const push = (text: string) => { writeFileSync(`${repo}/index.html`, text); git('add', '.'); git('commit', '-qm', text); return git('rev-parse', 'HEAD'); };

let store: Store;
let drop: () => Promise<void>;
let kube: FakeKube;
let rentals: Rentals;
let controller: Controller;
let now: number;
const owner = randomUUID();

beforeAll(async () => {
  ({ store, drop } = await freshStore());
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv });
});
afterAll(async () => { await drop(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  await store.pool.query('TRUNCATE rental_states, tombstones, outbox, builds, update_checks');
  kube = new FakeKube();
  now = Date.now();
  const builds = new Builds(kube, store, cfg.build!, cfg.registry!);
  rentals = new Rentals(kube, settings, store, { builds }, () => new Date(now));
  const updates = new Updates(kube, store, cfg.build!, { everyMs: 300 * S, settleMs: 60 * S }, () => 0.5);
  controller = new Controller({
    store, rentals, builds, updates, readUsage: async () => [], usage: cfg.usage, outboxRetentionDays: 14,
    log: { info: () => undefined, warn: () => undefined, error: (o) => { throw Object.assign(new Error('controller error'), { cause: o }); } },
  });
});

const job = (name: string) => kube.find('Job', 'hosting-builds', name) as any;
const dep = (id: string) => kube.find('Deployment', `rental-${id}`, 'app') as any;
const image = (id: string) => dep(id).spec.template.spec.containers[0].image as string;
const route = (id: string) => !!kube.find('Ingress', `rental-${id}`, 'app');
const update = async (id: string) => (await rentals.get(id)).update!;
const imageOf = (commit: string) => `sha256:${commit.padEnd(64, '0')}`;
const envOf = (c: any) => Object.fromEntries(c.env.map((e: any) => [e.name, e.value ?? '']));

/** Plays the node: runs the script of the job that asks the repositories. */
let asked = 0;
async function answer(): Promise<string> {
  const j = job('build-check');
  if (!j || j.status) return '';
  asked++;
  const c = j.spec.template.spec.containers[0];
  const { stdout } = spawnSync('sh', ['-c', c.command[2]], { encoding: 'utf8', env: { ...envOf(c), ...gitEnv } });
  j.status = { conditions: [{ type: 'Complete', status: 'True' }] };
  await kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'check', namespace: 'hosting-builds', labels: { 'batch.kubernetes.io/job-name': 'build-check' } } } as KubeObject);
  kube.logs = [['container=check', stdout]];
  return stdout;
}
const forget = (part: string) => { for (const k of [...kube.objects.keys()]) if (k.includes(part)) kube.objects.delete(k); };
/** Time goes by in steps of 10 seconds. */
async function pass(seconds: number): Promise<void> {
  for (let t = 0; t < seconds; t += 10) {
    now += 10 * S;
    await answer();
    await controller.tick(now);
    if (!job('build-check')) forget('/pods/check');
  }
}
/** Plays the node for a build: really fetches the code, then ends as told. */
async function build(id: string, ok = true): Promise<string> {
  const b = (await store.latestBuild(id))!;
  expect(b.state).toBe('running');
  const src = mkdtempSync(path.join(dir, 'src-'));
  const c = job(`build-${b.id}`).spec.template.spec.initContainers.find((x: any) => x.name === 'clone');
  const r = spawnSync('sh', ['-c', CLONE.replace(/\/src(?=[/\n])/g, src).replace('/dev/termination-log', `${src}/commit`)], { encoding: 'utf8', env: { ...envOf(c), ...gitEnv } });
  expect(r.status, r.stderr).toBe(0);
  const commit = execFileSync('cat', [`${src}/commit`], { encoding: 'utf8' });
  job(`build-${b.id}`).status = { conditions: [{ type: ok ? 'Complete' : 'Failed', status: 'True' }] };
  const st = (name: string, exitCode: number, message = '') => ({ name, state: { terminated: { exitCode, message } } });
  await kube.create({
    apiVersion: 'v1', kind: 'Pod', metadata: { name: `p-${b.id}`, namespace: 'hosting-builds', labels: { 'crisper.homes/build-id': b.id } },
    status: { initContainerStatuses: [st('clone', 0, commit), st('detect', 0, 'static'), st('build', ok ? 0 : 1)], containerStatuses: ok ? [st('push', 0, imageOf(commit))] : [] },
  } as KubeObject);
  await controller.tick(now);
  return commit;
}
const seen = (id: string) => ({ observedGeneration: dep(id).metadata.generation as number });
const up = (id: string) => { dep(id).status = { ...seen(id), replicas: 1, updatedReplicas: 1, availableReplicas: 1 }; };
/** The old pod answers, the new one not yet. */
const half = (id: string) => { dep(id).status = { ...seen(id), replicas: 2, updatedReplicas: 1, availableReplicas: 1 }; };
const crash = (id: string, log: string) => {
  kube.logs = [['container=app', log]];
  return kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'app-new', namespace: `rental-${id}`, labels: { 'crisper.homes/component': 'app' } }, spec: { containers: [{ image: image(id) }] }, status: { containerStatuses: [{ state: { waiting: { reason: 'CrashLoopBackOff' } } }] } } as KubeObject);
};
async function app(name: string, over: object = {}): Promise<{ id: string; first: string }> {
  const first = push(`${name} ${randomUUID()}`);
  const id = randomUUID();
  await rentals.put(id, owner, plan(), { app: name, git_url: GIT, git_ref: 'main', auto_update: true, ...over }, undefined);
  await controller.tick(now);
  expect(await build(id)).toBe(first);
  up(id);
  await controller.tick(now);
  return { id, first };
}

describe('automatic updates', () => {
  it('a new commit becomes the new version; the old one stays until the new one answers', async () => {
    const { id, first } = await app('auto');
    expect(await update(id)).toMatchObject({ auto: true, phase: null, running_commit: first, failed: null });
    await pass(600);
    expect(await store.builds(id)).toHaveLength(1); // nothing new, nothing built
    expect((await update(id)).checked_at).not.toBeNull();

    const next = push('second');
    await pass(400);
    expect(await update(id)).toMatchObject({ phase: 'downloading', running_commit: first });
    expect(await store.latestBuild(id)).toMatchObject({ commit_sha: next, automatic: true });
    expect(await build(id)).toBe(next);
    half(id);
    await controller.tick(now);
    expect(dep(id).spec.strategy.type).toBe('RollingUpdate');
    expect((kube.find('ResourceQuota', `rental-${id}`, 'rental-quota') as any).spec.hard['limits.memory']).toBe('640Mi');
    expect(route(id)).toBe(true);
    expect(await update(id)).toMatchObject({ phase: 'starting', running_commit: first });
    expect((await rentals.get(id)).state).toBe('running');
    up(id);
    await controller.tick(now);
    expect(await update(id)).toMatchObject({ phase: null, running_commit: next, failed: null });
    expect([dep(id).spec.strategy.type, dep(id).spec.minReadySeconds, route(id)]).toEqual(['Recreate', undefined, true]);
    expect((kube.find('ResourceQuota', `rental-${id}`, 'rental-quota') as any).spec.hard['limits.memory']).toBe('384Mi');
  });

  it('two quick pushes make one build, of the newer one', async () => {
    const { id } = await app('quick');
    await pass(290);
    push('one');
    for (let i = 0; i < 60 && !(await store.updateChecks())[0]!.seen_at; i++) await pass(10);
    const two = push('two');
    await pass(600);
    const all = await store.builds(id);
    expect(all).toHaveLength(2);
    expect(await build(id)).toBe(two);
  });

  it('a commit that does not build is not tried twice, the next one is; "Update now" may repeat it', async () => {
    const { id, first } = await app('broken');
    const bad = push('bad');
    await pass(500);
    await build(id, false);
    expect(await update(id)).toMatchObject({ phase: null, running_commit: first, failed: { commit: bad, reason: expect.stringMatching(/did not build/) } });
    expect((await rentals.get(id)).message).toBe('The app is running.');
    await pass(1800);
    expect(await store.builds(id)).toHaveLength(2);
    await rentals.rebuild(id);
    await controller.tick(now);
    await build(id, false);
    await pass(900);
    expect(await store.builds(id)).toHaveLength(3);
    const good = push('good');
    await pass(500);
    expect(await build(id)).toBe(good);
    up(id);
    await controller.tick(now);
    expect(await update(id)).toMatchObject({ running_commit: good, failed: null });
  });

  it('a version that builds but does not start is taken back, and the old one never stopped', async () => {
    const { id, first } = await app('crasher');
    const old = image(id);
    const bad = push('crashes');
    await pass(500);
    await build(id);
    expect(image(id)).not.toBe(old);
    half(id);
    await crash(id, 'TypeError: x');
    await controller.tick(now);
    expect([image(id), route(id), dep(id).spec.replicas, dep(id).spec.strategy.type]).toEqual([old, true, 1, 'Recreate']);
    expect((await rentals.record(id)).swapping).toBeUndefined();
    expect(await update(id)).toMatchObject({ running_commit: first, failed: { commit: bad, reason: expect.stringMatching(/keeps crashing/) } });
    up(id);
    await pass(900);
    expect(await store.builds(id)).toHaveLength(2);
  });

  it('a version that never answers is taken back after 5 minutes', async () => {
    const { id, first } = await app('silent');
    push('silent');
    await pass(500);
    await build(id);
    half(id);
    await pass(280);
    expect((await update(id)).phase).toBe('starting');
    await pass(40);
    expect(await update(id)).toMatchObject({ phase: null, running_commit: first, failed: { reason: expect.stringMatching(/did not answer in time/) } });
  });

  it('without room for both, the old one stops first and still comes back', async () => {
    const { id, first } = await app('tight');
    const old = image(id);
    push('tight 2');
    await pass(500);
    await build(id);
    half(id);
    await kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'app-new', namespace: `rental-${id}`, labels: { 'crisper.homes/component': 'app' } }, spec: { containers: [{ image: image(id) }] }, status: { conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable' }] } } as KubeObject);
    await controller.tick(now);
    expect([dep(id).spec.strategy.type, route(id)]).toEqual(['Recreate', false]);
    forget('/pods/app-new');
    dep(id).status = { ...seen(id), replicas: 1, updatedReplicas: 1, availableReplicas: 0 };
    await crash(id, 'boom');
    await controller.tick(now);
    expect(image(id)).toBe(old);
    up(id);
    await controller.tick(now);
    expect([route(id), (await update(id)).running_commit]).toEqual([true, first]);
  });

  it('a sleeping app is built but not woken; a version that does not start at the next visit is taken back', async () => {
    const { id, first } = await app('sleeper');
    const old = image(id);
    await rentals.sleep(id);
    const next = push('while asleep');
    await pass(500);
    expect(await build(id)).toBe(next);
    await pass(60);
    expect([dep(id).spec.replicas, route(id), (await rentals.record(id)).idle]).toEqual([0, false, 'asleep']);
    expect(await update(id)).toMatchObject({ phase: null, running_commit: next });
    now += 3600 * S;
    expect(await rentals.wake('sleeper')).toBe('waking');
    dep(id).status = { ...seen(id), replicas: 1, updatedReplicas: 1, availableReplicas: 0 };
    await controller.tick(now);
    expect(image(id)).not.toBe(old);
    await crash(id, 'boom');
    await controller.tick(now);
    expect(image(id)).toBe(old);
    up(id);
    await controller.tick(now);
    expect([route(id), (await update(id)).running_commit]).toEqual([true, first]);
  });

  it('a stopped app is not asked at all; nor is one that is switched off; switching on asks at once', async () => {
    const { id } = await app('stopped');
    await rentals.suspend(id);
    push('unseen');
    asked = 0;
    await pass(900);
    expect(asked).toBe(0);
    await rentals.resume(id);
    expect((await rentals.setAutoUpdate(id, false)).update).toMatchObject({ auto: false, checked_at: null });
    await pass(900);
    expect(asked).toBe(0);
    await rentals.put(id, owner, plan(), { app: 'stopped', git_url: GIT, git_ref: 'main' }, undefined); // an older core does not know the field
    expect((await update(id)).auto).toBe(false);
    await rentals.setAutoUpdate(id, true);
    await pass(20);
    expect(asked).toBe(1);
    await rentals.put(id, owner, plan(), { app: 'stopped', git_url: GIT, git_ref: 'main' }, undefined);
    expect((await update(id)).auto).toBe(true);
  });

  it('a repository that is gone: the app stays, the reason is shown, it is asked less often, and all is well when it is back', async () => {
    const { id, first } = await app('gone');
    execFileSync('mv', [repo, `${repo}.away`]);
    asked = 0;
    await pass(3000);
    expect(await update(id)).toMatchObject({ running_commit: first, failed: { commit: null, reason: expect.stringMatching(/cannot be reached/) } });
    expect((await rentals.get(id)).state).toBe('running');
    await pass(6000);
    expect(asked).toBeLessThan(8);
    execFileSync('mv', [`${repo}.away`, repo]);
    await pass(3700);
    expect((await update(id)).failed).toBeNull();
    git('branch', 'other');
    await rentals.put(id, owner, plan(), { app: 'gone', git_url: GIT, git_ref: 'other', auto_update: true }, undefined);
    await controller.tick(now);
    await build(id);
    up(id);
    git('branch', '-D', 'other');
    await pass(400);
    expect((await update(id)).failed).toEqual({ commit: null, reason: expect.stringMatching(/branch does not exist/) });
  });

  it('at the limit of 20 builds a day it says so and builds the newest commit later', async () => {
    const { id } = await app('limit');
    await store.pool.query("INSERT INTO builds (id, rental_id, git_url, state) SELECT gen_random_uuid(), $1, 'x', 'failed' FROM generate_series(1, 19)", [id]);
    await store.pool.query("UPDATE builds SET created_at = now() - interval '1 hour' WHERE rental_id = $1 AND git_url = 'x'", [id]);
    const next = push('too many');
    await pass(500);
    expect((await update(id)).failed).toEqual({ commit: next, reason: expect.stringMatching(/20 times.*newest version is built then/) });
    await store.pool.query("UPDATE builds SET created_at = created_at - interval '1 day'");
    await pass(400);
    expect(await build(id)).toBe(next);
  });

  it('a failure of ours does not count against the commit, but is not repeated for ever', async () => {
    const { id } = await app('unlucky');
    push('fine');
    for (let i = 0; i < 6; i++) {
      await pass(500);
      const b = (await store.latestBuild(id))!;
      if (b.state === 'running') kube.objects.delete(`/apis/batch/v1/namespaces/hosting-builds/jobs/build-${b.id}`);
      await controller.tick(now);
    }
    expect(await store.builds(id)).toHaveLength(4);
  });

  it('one address that does not answer changes nothing for the others', async () => {
    const [a, b] = [await app('good-one'), await app('bad-one')];
    await rentals.put(b.id, owner, plan(), { app: 'bad-one', git_url: 'https://git.example/none/x.git', auto_update: true }, undefined);
    await store.cancelBuilds(b.id, 'x');
    const next = push('for the good one');
    await pass(500);
    expect(await store.latestBuild(a.id)).toMatchObject({ state: 'running', commit_sha: next });
  });
});
