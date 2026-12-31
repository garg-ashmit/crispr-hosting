/**
 * The manifests in deploy/ and the whole rental lifecycle against a real kube-apiserver, using the backend's own token.
 * Proves: every object is valid, RBAC is sufficient and no wider than intended, and the admission policies hold.
 * There are no nodes or controllers here: pods never run and quotas are not counted (that is test/cluster).
 * Needs dev/get-apiserver.sh and dev/test-pg.sh.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Builds, buildJob } from '../../src/builds.js';
import { loadConfig } from '../../src/config.js';
import { Controller } from '../../src/controller.js';
import { Exports } from '../../src/exports.js';
import { HttpKube, KubeError, type KubeObject, pathFor } from '../../src/kube/client.js';
import { Rentals } from '../../src/rentals.js';
import { restoreJob } from '../../src/restores.js';
import { checkJob } from '../../src/updates.js';
import type { Store } from '../../src/store.js';
import { ALWAYS_DENIED_V4, ALWAYS_DENIED_V6 } from '../../src/template.js';
import { direct, freshStore, plan } from '../unit/helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const bin = process.env.ENVTEST_DIR ?? path.join(homedir(), '.cache/crisper-envtest');
const root = path.resolve(import.meta.dirname, '../..');
const dir = mkdtempSync(path.join(tmpdir(), 'hosting-apiserver-'));
const procs: ChildProcess[] = [];
const cfg = loadConfig({
  OIDC_ISSUER: 'http://one.test', EGRESS_DENY_CIDRS: '198.51.100.10/32,203.0.113.0/24', DATABASE_URL: 'unused', BUILDS_ENABLED: '1', REGISTRY_PUSH_HOST: 'zot.hosting-registry.svc:5000', REGISTRY_PULL_HOST: 'registry.hosting.internal', REGISTRY_INSECURE: '1',
  REGISTRY_USERNAME: 'u', REGISTRY_PASSWORD: 'p', S3_ENDPOINT: 'http://s3', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b',
});

let admin: HttpKube;
let kube: HttpKube;
let store: Store;
let drop: () => Promise<void>;
let rentals: Rentals;
let controller: Controller;
let kubectl: (...args: string[]) => string;

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
});

beforeAll(async () => {
  const [etcd, etcdPeer, api] = [await freePort(), await freePort(), await freePort()];
  const start = (cmd: string, args: string[]) => procs.push(spawn(path.join(bin, cmd), args, { stdio: ['ignore', 'ignore', process.env.DEBUG_APISERVER ? 'inherit' : 'ignore'] }));
  start('etcd', [`--data-dir=${dir}/etcd`, `--listen-client-urls=http://127.0.0.1:${etcd}`, `--advertise-client-urls=http://127.0.0.1:${etcd}`, `--listen-peer-urls=http://127.0.0.1:${etcdPeer}`, `--initial-advertise-peer-urls=http://127.0.0.1:${etcdPeer}`, `--initial-cluster=default=http://127.0.0.1:${etcdPeer}`, '--unsafe-no-fsync']);
  execFileSync('openssl', ['genrsa', '-out', `${dir}/sa.key`, '2048'], { stdio: 'ignore' });
  writeFileSync(`${dir}/tokens.csv`, 'admin-token,admin,admin,system:masters\n');
  start('kube-apiserver', [
    `--etcd-servers=http://127.0.0.1:${etcd}`, `--secure-port=${api}`, '--bind-address=127.0.0.1', `--cert-dir=${dir}/certs`, '--service-cluster-ip-range=10.43.0.0/16', '--authorization-mode=RBAC',
    `--token-auth-file=${dir}/tokens.csv`, '--service-account-issuer=https://test', `--service-account-key-file=${dir}/sa.key`, `--service-account-signing-key-file=${dir}/sa.key`,
    '--allow-privileged=true', // as k3s does
    // Without controllers nobody counts quotas or creates default service accounts, and these two would then refuse everything.
    '--disable-admission-plugins=ResourceQuota,ServiceAccount',
  ]);
  const connect = async (token: string) => new HttpKube({ apiUrl: `https://127.0.0.1:${api}`, token, caFile: `${dir}/certs/apiserver.crt` });
  for (let i = 0; ; i++) {
    try {
      admin = await connect('admin-token');
      if ((await admin.text('/readyz')) === 'ok') break;
    } catch (e) {
      if (i > 120) throw e;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  kubectl = (...args) => execFileSync(path.join(bin, 'kubectl'), [`--server=https://127.0.0.1:${api}`, `--certificate-authority=${dir}/certs/apiserver.crt`, '--token=admin-token', ...args], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, KUBECONFIG: '/dev/null' } });
  execFileSync('npx', ['tsx', 'src/make-secrets.ts', `${dir}/secrets`], { cwd: root, stdio: 'ignore' });
  const fill: Record<string, string> = { '@IMAGE@': 'x/y:1', '@APPS_DOMAIN@': 'student-sites.test', '@CORE_CIDR@': '192.0.2.10/32', '@EGRESS_DENY@': cfg.template.egressDenyCidrs.map((c) => `"${c}"`).join(', '), '@CHECKSUM@': 'x' };
  for (const f of ['rbac', 'admission-policies', 'sandbox-binding', 'builds', 'cache', 'registry', 'postgres', 'student-db', 'storage', 'backend']) {
    const text = Object.entries(fill).reduce((t, [k, v]) => t.replaceAll(k, v), readFileSync(`${root}/deploy/${f}.yaml`, 'utf8'));
    writeFileSync(`${dir}/${f}.yaml`, text);
    kubectl('apply', '-f', `${dir}/${f}.yaml`);
  }
  kubectl('create', '-f', `${dir}/secrets/secrets.json`);
  kube = await connect(kubectl('-n', 'hosting-system', 'create', 'token', 'hosting-backend').trim());
  ({ store, drop } = await freshStore());
  const builds = new Builds(kube, store, cfg.build!, cfg.registry!);
  const exports_ = new Exports(kube, store, cfg.template, cfg.exports!, { put: async () => undefined, get: async () => Readable.from([]), delete: async () => undefined }, 'test');
  const studentDb = { provision: async () => ({ DATABASE_URL: 'postgres://x' }), drop: async () => undefined, allowLogin: async () => undefined };
  rentals = new Rentals(kube, cfg.template, store, { builds, exports: exports_, studentDb }, undefined, direct);
  controller = new Controller({
    store, rentals, builds, exports: exports_, readUsage: async () => [], usage: cfg.usage, outboxRetentionDays: 14,
    log: { info: () => undefined, warn: () => undefined, error: (o) => { throw (o as { err: Error }).err; } },
  });
  // Policies start to apply a moment after they are created.
  for (let i = 0; i < 100; i++) {
    const refused = await kube.create({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: `warm-${i}` } }).then(() => false, () => true);
    if (refused) break;
    await new Promise((r) => setTimeout(r, 200));
  }
}, 90_000);

afterAll(async () => {
  await drop?.();
  for (const p of procs.reverse()) p.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const refused = async (p: Promise<unknown>, message?: RegExp) => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e, 'the API server accepted it').toBeInstanceOf(KubeError);
  // 403: RBAC, Pod Security, limits. 422: admission policy.
  expect([403, 422]).toContain((e as KubeError).status);
  if (message) expect((e as KubeError).message).toMatch(message);
};
const owner = randomUUID();
const secretOf = async (id: string, name: string) => Object.fromEntries(Object.entries((await admin.get<any>(pathFor('v1', 'Secret', `rental-${id}`, name))).data ?? {}).map(([k, v]) => [k, Buffer.from(v as string, 'base64').toString()]));
const podFrom = (o: KubeObject, name: string): KubeObject => {
  const t = (o.spec as any).template;
  return { apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace: o.metadata.namespace!, labels: t.metadata.labels }, spec: t.spec };
};

describe('lifecycle with the backend token', () => {
  const id = randomUUID();
  const full = plan({ extra: { max_pods: 3, ephemeral_gib: 2, database_mib: 100 } });

  it('creates, repeats, updates and changes the environment', async () => {
    const spec = { app: 'real-app', image: 'x/y:1', port: 8080 };
    expect((await rentals.put(id, owner, full, spec, { A: '1', B: '2' })).state).toBe('pending');
    await rentals.put(id, owner, full, spec, undefined);
    await rentals.put(id, owner, { ...full, cpu_millicores: 750 }, spec, { B: '3' });
    expect(await secretOf(id, 'app-env')).toEqual({ B: '3' });
    await rentals.patchEnv(id, { C: '4' }, ['B']);
    expect(await secretOf(id, 'app-env')).toEqual({ C: '4' });
    expect(await secretOf(id, 'app-db')).toEqual({ DATABASE_URL: 'postgres://x' });
    await rentals.restart(id);
    await expect(rentals.put(randomUUID(), owner, full, spec, undefined)).rejects.toThrow(/already used/);
  });

  it('its pods satisfy Pod Security "restricted", the limit range and the sandbox policy', async () => {
    const dep = (await admin.get<KubeObject>(pathFor('apps/v1', 'Deployment', `rental-${id}`, 'app')))!;
    expect(await admin.create(podFrom(dep, 'app-pod'))).toBe(true);
    const x = await rentals.startExport(id);
    const job = (await admin.get<KubeObject>(pathFor('batch/v1', 'Job', `rental-${id}`, `export-${x.id}`)))!;
    expect(await admin.create(podFrom(job, 'export-pod'))).toBe(true);
    const filled = restoreJob(cfg.template, cfg.exports!, await rentals.record(id), randomUUID(), 't');
    expect(await admin.create(podFrom(filled, 'restore-pod'))).toBe(true);
    // The pod has not started, so there is no log yet. This also proves the pods/log permission.
    expect(await rentals.logs(id, { tail: 10 })).toBe('');
  });

  it('suspends, resumes, deletes', async () => {
    const replicas = async () => (await admin.get<any>(pathFor('apps/v1', 'Deployment', `rental-${id}`, 'app'))).spec.replicas;
    await rentals.suspend(id);
    expect(await replicas()).toBe(0);
    await rentals.resume(id);
    expect(await replicas()).toBe(1);
    // Asleep: no pod and no route; the backend may delete a route, and only that way it can come back.
    const route = () => admin.get(pathFor('networking.k8s.io/v1', 'Ingress', `rental-${id}`, 'app'));
    await admin.patch(`${pathFor('apps/v1', 'Deployment', `rental-${id}`, 'app')}/status`, { status: { replicas: 1, readyReplicas: 1, updatedReplicas: 1, availableReplicas: 1 } });
    expect(await rentals.sleep(id)).toBe(true);
    expect([await replicas(), await route()]).toEqual([0, undefined]);
    expect(await rentals.wake('real-app')).toBe('waking');
    await controller.tick();
    expect(await replicas()).toBe(1);
    expect(await route()).toBeDefined();
    await rentals.delete(id);
    expect((await admin.get<any>(pathFor('v1', 'Namespace', undefined, `rental-${id}`)))?.status.phase ?? 'gone').toMatch(/Terminating|gone/);
    expect((await rentals.get(id)).state).toBe('deleted');
  });

  it('builds: the job is accepted, its pod passes the build guard, and the digest is deployed', async () => {
    const git = randomUUID();
    await rentals.put(git, owner, plan(), { app: 'git-app', git_url: 'https://git.example/a/b.git', port: 8080 }, undefined);
    await controller.tick();
    const build = (await store.latestBuild(git))!;
    const at = pathFor('batch/v1', 'Job', 'hosting-builds', `build-${build.id}`);
    expect(await admin.create(podFrom((await admin.get<KubeObject>(at))!, `build-${build.id}`))).toBe(true);
    const now = new Date().toISOString();
    const done = (name: string, message: string) => ({ name, image: 'i', imageID: '', ready: false, restartCount: 0, state: { terminated: { exitCode: 0, message } } });
    const digest = `sha256:${'c'.repeat(64)}`;
    await admin.patch(`${pathFor('v1', 'Pod', 'hosting-builds', `build-${build.id}`)}/status`, { status: { initContainerStatuses: [done('clone', 'd'.repeat(40)), done('build', '')], containerStatuses: [done('push', digest)] } });
    await admin.patch(`${at}/status`, { status: { startTime: now, completionTime: now, succeeded: 1, conditions: [{ type: 'SuccessCriteriaMet', status: 'True', lastTransitionTime: now }, { type: 'Complete', status: 'True', lastTransitionTime: now }] } });
    await controller.tick();
    expect(await store.latestBuild(git)).toMatchObject({ state: 'succeeded', commit_sha: 'd'.repeat(40) });
    const dep = pathFor('apps/v1', 'Deployment', `rental-${git}`, 'app');
    const spec = async () => (await admin.get<any>(dep)).spec;
    expect((await spec()).template.spec.containers[0].image).toBe(`registry.hosting.internal/rentals/${git}@${digest}`);
    // A new version beside the old one, and back to the usual way: the API server accepts both changes.
    const status = async () => admin.patch(`${dep}/status`, { status: { observedGeneration: (await admin.get<any>(dep)).metadata.generation, replicas: 1, readyReplicas: 1, updatedReplicas: 1, availableReplicas: 1 } });
    await status();
    await rentals.rebuild(git);
    await store.pool.query("UPDATE builds SET state = 'running' WHERE rental_id = $1 AND state = 'queued'", [git]);
    await rentals.deployBuild((await store.latestBuild(git))!, { image: 'x/y:2', commit: undefined, log: '' });
    expect(await spec()).toMatchObject({ minReadySeconds: 10, strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } } });
    await status();
    await rentals.sync(await rentals.record(git));
    expect((await spec()).strategy).toEqual({ type: 'Recreate' });
    expect((await spec()).template.spec.containers[0].image).toBe('x/y:2');
  });
});

describe('a stolen backend token', () => {
  const managed = { 'app.kubernetes.io/managed-by': 'hosting-backend', 'pod-security.kubernetes.io/enforce': 'restricted' };
  const id = randomUUID();
  const ns = `rental-${id}`;
  beforeAll(async () => { await rentals.put(id, owner, plan(), { app: 'victim', image: 'x/y:1' }, undefined); });

  it('cannot create, adopt, delete or weaken namespaces', async () => {
    const nsObj = (name: string, labels: Record<string, string>): KubeObject => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name, labels } });
    await refused(kube.create(nsObj('evil', managed)), /rental-/);
    await refused(kube.apply(nsObj('kube-system', managed)));
    await refused(kube.apply(nsObj('hosting-builds', managed)));
    await refused(kube.delete('/api/v1/namespaces/kube-system'));
    await refused(kube.apply(nsObj(ns, { ...managed, 'pod-security.kubernetes.io/enforce': 'privileged' })));
    kubectl('create', 'namespace', 'rental-foreign');
    await refused(kube.apply(nsObj('rental-foreign', managed)));
  });

  it('cannot write outside its namespaces', async () => {
    const put = (kind: string, apiVersion: string, namespace: string, rest: object) => kube.apply({ apiVersion, kind, metadata: { name: 'x', namespace }, ...rest });
    const deployment = { spec: { selector: { matchLabels: { a: 'b' } }, template: { metadata: { labels: { a: 'b' } }, spec: { containers: [{ name: 'c', image: 'i' }] } } } };
    for (const n of ['kube-system', 'default', 'hosting-system', 'hosting-builds', 'hosting-registry', 'hosting-databases']) {
      await refused(put('Secret', 'v1', n, { data: {} }));
      await refused(put('Deployment', 'apps/v1', n, deployment));
      await refused(put('NetworkPolicy', 'networking.k8s.io/v1', n, { spec: { podSelector: {} } }));
    }
    await refused(kube.create({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'other', namespace: 'hosting-system' } }));
  });

  it('cannot read secrets, use pods directly or reach node proxies', async () => {
    await refused(kube.get(`/api/v1/namespaces/${ns}/secrets`));
    await refused(kube.get('/api/v1/namespaces/hosting-system/secrets/hosting-backend'));
    await refused(kube.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p', namespace: ns }, spec: { containers: [{ name: 'c', image: 'i' }] } }));
    await refused(kube.text('/api/v1/nodes/x/proxy/pods'));
    await refused(kube.text(`/api/v1/namespaces/${ns}/pods/x/exec?command=id`));
  });
});

describe('guards apply to everybody, admins included', () => {
  const id = randomUUID();
  let good: KubeObject;
  beforeAll(async () => {
    await rentals.put(id, owner, plan(), { app: 'guarded', image: 'x/y:1' }, undefined);
    good = podFrom((await admin.get<KubeObject>(pathFor('apps/v1', 'Deployment', `rental-${id}`, 'app')))!, 'p');
  });
  const tryPod = (base: KubeObject, change: (spec: any) => void) => {
    const p = structuredClone(base);
    p.metadata.name = `p-${randomUUID()}`;
    change(p.spec);
    return admin.create(p);
  };

  it('student pods: sandbox, no token, not privileged, no host access, within the plan', async () => {
    await refused(tryPod(good, (s) => { delete s.runtimeClassName; }), /sandbox/);
    await refused(tryPod(good, (s) => { s.automountServiceAccountToken = true; }), /token/);
    await refused(tryPod(good, (s) => { s.containers[0].securityContext.privileged = true; }));
    await refused(tryPod(good, (s) => { s.hostNetwork = true; }));
    await refused(tryPod(good, (s) => { s.volumes.push({ name: 'h', hostPath: { path: '/' } }); }));
    await refused(tryPod(good, (s) => { s.containers[0].resources.limits.memory = '8Gi'; }), /maximum memory/);
    const svc = (spec: object): KubeObject => ({ apiVersion: 'v1', kind: 'Service', metadata: { name: `s-${randomUUID()}`, namespace: `rental-${id}` }, spec: { ports: [{ port: 80 }], ...spec } });
    await refused(admin.create(svc({ type: 'NodePort' })), /ClusterIP/);
    await refused(admin.create(svc({ externalIPs: ['1.2.3.4'] })), /externalIPs/);
  });

  it('build pods: only what rootless BuildKit needs', async () => {
    const builder = (s: any) => s.initContainers.find((c: any) => c.name === 'build');
    const pod = podFrom(buildJob(cfg.build!, cfg.registry!, { id: randomUUID(), rental_id: id, git_url: 'https://g/x', git_ref: null, root_dir: null }), 'b');
    expect(await tryPod(pod, () => undefined)).toBe(true);
    expect(await tryPod(podFrom(checkJob(cfg.build!, [await rentals.record(id)]), 'c'), () => undefined)).toBe(true);
    const ready = podFrom(buildJob(cfg.build!, cfg.registry!, { id: randomUUID(), rental_id: id, git_url: '', git_ref: null, root_dir: null, source_image: 'docker.io/a/b:1' }), 'i');
    expect(await tryPod(ready, () => undefined)).toBe(true);
    await refused(tryPod(ready, (s) => { s.initContainers.find((c: any) => c.name === 'fetch').volumeMounts.push({ name: 'auth', mountPath: '/auth' }); }), /build/);
    for (const change of [
      (s: any) => { delete s.runtimeClassName; },
      (s: any) => { builder(s).securityContext.privileged = true; },
      (s: any) => { builder(s).securityContext.capabilities.add.push('SYS_ADMIN'); },
      (s: any) => { builder(s).securityContext.runAsUser = 0; builder(s).securityContext.runAsNonRoot = false; },
      (s: any) => { delete builder(s).securityContext.capabilities; },
      (s: any) => { builder(s).volumeMounts.push({ name: 'auth', mountPath: '/auth' }); },
      (s: any) => { s.volumes.push({ name: 'h', hostPath: { path: '/' } }); },
      (s: any) => { s.volumes.push({ name: 'x', secret: { secretName: 'other' } }); },
      (s: any) => { s.hostPID = true; },
      (s: any) => { s.automountServiceAccountToken = true; },
    ]) await refused(tryPod(pod, change), /build/);
  });
});

it('builds.yaml and cache.yaml deny the same addresses as student apps', () => {
  const text = (f: string) => readFileSync(`${dir}/${f}.yaml`, 'utf8');
  for (const c of [...ALWAYS_DENIED_V4, ...ALWAYS_DENIED_V6, ...cfg.template.egressDenyCidrs]) expect(text('builds')).toContain(`"${c}"`);
  for (const c of [...ALWAYS_DENIED_V4, ...cfg.template.egressDenyCidrs]) expect(text('cache')).toContain(`"${c}"`); // IPv4 only
});

it('builds and apps reach the internet only on ports 80 and 443, and never the closed ranges', async () => {
  await rentals.put(randomUUID(), owner, plan(), { app: 'web-only', image: 'x/y:1' }, undefined);
  const all = JSON.parse(kubectl('get', 'networkpolicy', '-A', '-o', 'json')).items as any[];
  // Every rule that opens an address range to the outside, wherever it is.
  const open = all.flatMap((p) => (p.spec.egress ?? []).filter((r: any) => !r.to || r.to.some((t: any) => t.ipBlock)).map((r: any) => ({ ns: p.metadata.namespace as string, r })));
  const students = open.filter((o) => o.ns === 'hosting-builds' || o.ns.startsWith('rental-'));
  expect(new Set(students.map((o) => (o.ns === 'hosting-builds' ? 'build' : 'app')))).toEqual(new Set(['build', 'app']));
  for (const { ns, r } of students) {
    expect(r.ports, ns).toEqual([{ protocol: 'TCP', port: 80 }, { protocol: 'TCP', port: 443 }]);
    expect(r.to[0].ipBlock.except, ns).toEqual([...ALWAYS_DENIED_V4, ...cfg.template.egressDenyCidrs]);
    expect(r.to[1].ipBlock.except, ns).toEqual(ALWAYS_DENIED_V6);
  }
});
