/**
 * The whole journey against the backend running in the local cluster, through its real API: build from git, serve, store, export, meter, delete.
 * Needs the internet (git, base images), so it only runs with E2E=1. Adds a key server and a Garage (S3) to the throwaway cluster.
 */
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOMAIN, SYS, apply, auth, boxed, built, call, deployment, forward, inside, kubectl, secrets, service, settings, sh, sleep, start, stopForwards, until, visit as visitApp } from './api.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const GIT_URL = process.env.E2E_GIT_URL ?? 'https://github.com/traefik/whoami';
/** Public projects of others WITHOUT a Dockerfile, pinned to a commit. */
const NO_DOCKERFILE = [
  { stack: 'static', url: 'https://github.com/mdn/beginner-html-site-styled', ref: 'ce5b1ceef4a83bd7fcb69571a0c8bfbc2e7b4129', text: 'Mozilla' },
  { stack: 'flask', url: 'https://github.com/render-examples/flask-hello-world', ref: 'facfc73c44b35d00bb1f72e8986f0ea47cab0755', text: 'Hello, World!' },
  { stack: 'node', url: 'https://github.com/render-examples/express-hello-world', ref: '039c34770852fb07cef7f9f0f8534c5de408b207', text: 'Hello from Render' },
];
const id = randomUUID();
const ns = `rental-${id}`;
const app = `e2e-${id.slice(0, 6)}`;
// The backend writes copies and reads them for a new app; the core (here: this test) only reads.
const readKey = { id: `GK${randomBytes(12).toString('hex')}`, secret: randomBytes(32).toString('hex') };
const s3Key = { id: `GK${randomBytes(12).toString('hex')}`, secret: randomBytes(32).toString('hex') };
let s3: S3Client;
const visit = (name = app) => visitApp(name);
const inVm = process.env.STORAGE_CLASS === 'student-volumes';

describe.runIf(process.env.E2E === '1')('a student app from git to deletion', () => {
  beforeAll(async () => {
    const garage = 'metadata_dir="/var/lib/garage/meta"\ndata_dir="/var/lib/garage/data"\ndb_engine="sqlite"\nreplication_factor=1\nrpc_bind_addr="[::]:3901"\nrpc_public_addr="127.0.0.1:3901"\n[s3_api]\ns3_region="garage"\napi_bind_addr="[::]:3900"\nroot_domain=".s3.garage"\n';
    await kubectl('delete', 'deployment', '-n', SYS, 'e2e-garage', '--ignore-not-found');
    await apply(
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'e2e-garage', namespace: SYS }, data: { 'garage.toml': garage } },
      deployment('e2e-garage', {
        containers: [{ name: 'c', image: 'docker.io/dxflrs/garage:v1.0.1@sha256:a5706cf1f3d7b349ac5133ec59ad8181b709270b75e5f2fa7b3e1a5c07d67137', env: [{ name: 'GARAGE_RPC_SECRET', value: randomBytes(32).toString('hex') }], ...boxed, readinessProbe: { tcpSocket: { port: 3900 } }, volumeMounts: [{ name: 'c', mountPath: '/etc/garage.toml', subPath: 'garage.toml' }, { name: 'd', mountPath: '/var/lib/garage' }] }],
        volumes: [{ name: 'c', configMap: { name: 'e2e-garage' } }, { name: 'd', emptyDir: {} }],
      }),
      service('e2e-garage', 3900),
    );
    await kubectl('rollout', 'status', '-n', SYS, 'deployment/e2e-garage', '--timeout=120s');
    const garageCli = (...a: string[]) => kubectl('exec', '-n', SYS, 'deployment/e2e-garage', '--', '/garage', ...a);
    const node = (await garageCli('node', 'id', '-q')).split('@')[0]!;
    await garageCli('layout', 'assign', '-z', 'dc1', '-c', '1G', node);
    await garageCli('layout', 'apply', '--version', '1');
    await garageCli('bucket', 'create', 'exports');
    await garageCli('key', 'import', '--yes', s3Key.id, s3Key.secret);
    await garageCli('bucket', 'allow', '--read', '--write', 'exports', '--key', s3Key.id);
    await garageCli('key', 'import', '--yes', readKey.id, readKey.secret);
    await garageCli('bucket', 'allow', '--read', 'exports', '--key', readKey.id);
    await kubectl('patch', 'secret', 'hosting-backend', '-n', SYS, '--type=merge', '-p', JSON.stringify({ stringData: { S3_ACCESS_KEY: s3Key.id, S3_SECRET_KEY: s3Key.secret } }));
    await start({ S3_ENDPOINT: `http://e2e-garage.${SYS}.svc:3900`, S3_EXPORTS_BUCKET: 'exports', USAGE_INTERVAL_SECONDS: '15', IDLE_SLEEP_MINUTES: '0' });
    s3 = new S3Client({ endpoint: await forward('service/e2e-garage', 3900), region: 'garage', forcePathStyle: true, credentials: { accessKeyId: readKey.id, secretAccessKey: readKey.secret } });
  });
  afterAll(async () => {
    await call('DELETE', `rentals/${id}`).catch(() => undefined);
    stopForwards();
  });

  const body = { owner_sub: randomUUID(), plan: { cpu_millicores: 500, memory_mib: 256, storage_gib: 1, max_processes: 128, egress_mbps: 10, extra: { database_mib: 50 } }, spec: { app, git_url: GIT_URL, env: { WHOAMI_PORT_NUMBER: '8080' } } };

  it('builds the repository and runs it', async () => {
    const r = await call('PUT', `rentals/${id}`, body);
    expect(r.status, r.text).toBe(202);
    expect(r.json.state).toBe('pending');
    expect(await until('the waiting page', 20, async () => { const v = await visit(); return v.includes('being built') && v; })).toMatch(/503$/);
    const { build, log } = await built(id);
    expect(build).toMatchObject({ state: 'succeeded', commit_sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(log).toContain('--- build');
  }, 960_000);

  it('serves it at its address, and shows its log', async () => {
    expect(await until('the page', 30, async () => { const v = await visit(); return v.endsWith('200') && v; })).toContain('Hostname: app-');
    expect((await call('GET', `rentals/${id}/logs`)).text).toMatch(/8080/);
  });

  const copies = async () => ((await s3.send(new ListObjectsV2Command({ Bucket: 'exports' }))).Contents ?? []).filter((o) => o.Key!.includes(id));
  const makeCopy = async () => {
    const x = (await call('POST', `rentals/${id}/export`)).json;
    return until('the copy', 240, async () => { const v = (await call('GET', `rentals/${id}/exports/${x.export_id}`)).json; return v.state !== 'running' && v; });
  };

  it('makes a last copy of files and database; its dump can be loaded again', async () => {
    await inside(ns, 'mkdir -p /data/node_modules/x /data/pictures && echo run > /data/tool && chmod 750 /data/tool && ln -s /data/pictures /data/link && echo big > /data/node_modules/x/f && echo hello > "/data/pictures/my cat.txt" && psql "$DATABASE_URL" -c "CREATE TABLE t AS SELECT 4242 AS answer"');
    const done = await makeCopy();
    expect(done, done.message).toMatchObject({ state: 'ready', bucket: 'exports', key: expect.stringMatching(/\.tar\.zst$/) });
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-'));
    try {
      const o = await s3.send(new GetObjectCommand({ Bucket: 'exports', Key: done.key }));
      const packed = await o.Body!.transformToByteArray();
      expect(packed.length).toBe(done.bytes);
      writeFileSync(`${dir}/x.tar`, zstdDecompressSync(packed));
      const show = async (f: string) => (await sh('tar', ['-xOf', `${dir}/x.tar`, f])).stdout;
      const names = (await sh('tar', ['-tf', `${dir}/x.tar`])).stdout;
      expect(names).not.toMatch(/node_modules/);
      expect(await show('data/pictures/my cat.txt')).toBe('hello\n');
      const about = await show('about/ABOUT.txt');
      expect(about).toContain(GIT_URL);
      expect(about).toMatch(/running: [0-9a-f]{40}/);
      const dump = Buffer.from(await show('database/dump.sql')).toString('base64');
      expect(await inside(ns, `psql -q "$DATABASE_URL" -c 'DROP TABLE t' && echo ${dump} | base64 -d | psql -q -v ON_ERROR_STOP=1 "$DATABASE_URL" >/dev/null && psql -At "$DATABASE_URL" -c 'SELECT answer FROM t'`)).toBe('4242');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('removes a copy after 7 days', async () => {
    const sql = (q: string) => kubectl('exec', '-n', SYS, 'deployment/hosting-postgres', '--', 'psql', '-U', 'postgres', '-d', 'hosting', '-Atc', q);
    const { key } = await makeCopy();
    expect((await copies()).length).toBe(2);
    await sql(`UPDATE exports SET updated_at = now() - interval '8 days' WHERE rental_id = '${id}' AND object_key <> '${key}'`);
    await settings({}); // old copies are looked for at the start and then every hour
    await until('the old copy to go', 60, async () => (await copies()).length === 1);
    expect((await s3.send(new HeadObjectCommand({ Bucket: 'exports', Key: key }))).ContentLength).toBeGreaterThan(0);
  });

  it.runIf(inVm)('a volume cannot hold more than the plan, and is usable again after cleaning up', async () => {
    // Piece by piece: unwritten data counts as memory. The limit on the number of files is set by the same command (deploy/storage.yaml).
    const out = await inside(ns, 'mkdir /data/fill; i=0; while [ $i -lt 24 ]; do dd if=/dev/zero of=/data/fill/$i bs=1M count=50 conv=fsync 2>&1 | grep -v records || true; i=$((i+1)); done; echo "used=$(du -sm /data/fill | cut -f1)"; rm -rf /data/fill; echo ok > /data/again && cat /data/again && rm /data/again');
    expect(out).toMatch(/No space left|quota exceeded/i);
    const used = Number(/used=(\d+)/.exec(out)![1]);
    expect(used).toBeGreaterThan(900);
    expect(used).toBeLessThanOrEqual(1024);
    expect(out).toMatch(/ok$/);
  });

  it('meters what the app used', async () => {
    const u = await until('a usage sample', 90, async () => (await call('GET', 'usage?since=2026-01-01T00:00:00Z')).json.items.find((i: any) => i.rental_id === id && i.seconds_running > 20 && i.egress_bytes > 0));
    expect(u).toMatchObject({ owner_sub: body.owner_sub, storage_bytes: 1024 ** 3 });
    expect(u.cpu_seconds).toBeGreaterThan(0);
    expect(u.cpu_seconds).toBeLessThan(u.seconds_running);
    expect(u.memory_byte_seconds).toBeGreaterThan(1e6);
  });

  it('says how full the server is and how much of its plan the app uses', async () => {
    const c = (await call('GET', 'capacity')).json;
    expect(c).toMatchObject({ state: expect.stringMatching(/^(normal|busy|full)$/), used: expect.any(Number) });
    expect(c.used).toBeGreaterThanOrEqual(256);
    expect(c.total).toBeGreaterThan(c.used);
    const u = await until('numbers', 60, async () => { const v = (await call('GET', `rentals/${id}/usage`)).json; return v.memory_percent !== null && v.cpu_percent !== null && v; });
    expect(u.state).toBe('running');
    expect(u.memory_percent).toBeGreaterThan(0);
    expect(u.memory_percent).toBeLessThan(80);
    expect(u.cpu_percent).toBeLessThan(80);
  });

  it('runs a ready image from our own registry; one that is too large or wants administrator rights says so', async () => {
    const plan = { cpu_millicores: 250, memory_mib: 128, storage_gib: 0, max_processes: 128, egress_mbps: 10 };
    // One after the other: a cluster without root on a laptop holds only few network rules.
    const try_ = async (name: string, spec: object, look: (rental: string, name: string) => Promise<void>) => {
      const other = randomUUID();
      const full = `${name}-${other.slice(0, 5)}`;
      const r = await call('PUT', `rentals/${other}`, { owner_sub: randomUUID(), plan, spec: { app: full, ...spec } });
      expect(r.status, r.text).toBe(202);
      try {
        await look(other, full);
      } finally {
        await call('DELETE', `rentals/${other}`);
        await until('the namespace to go', 120, async () => !(await kubectl('get', 'namespace', `rental-${other}`, '--ignore-not-found')));
      }
    };
    const failed = (rental: string) => until('the reason', 600, async () => { const v = (await call('GET', `rentals/${rental}`)).json; return v.state === 'failed' && v.message; });
    await try_('img', { image: 'traefik/whoami:v1.10.3', env: { WHOAMI_PORT_NUMBER: '8080' } }, async (rental, name) => {
      await built(rental);
      await until('the page', 60, async () => (await visitApp(name)).endsWith('200'));
      expect(await kubectl('get', 'pods', '-n', `rental-${rental}`, '-l', 'crisper.homes/component=app', '-o', 'jsonpath={.items[0].spec.containers[0].image}')).toMatch(/^registry\.hosting\.internal\/rentals\//);
    });
    await try_('img-large', { image: 'docker.io/pytorch/pytorch:latest' }, async (rental) => { expect(await failed(rental)).toMatch(/larger than 2 GB/); });
    await try_('img-root', { image: 'nginx:1.29-alpine' }, async (rental) => { expect(await failed(rental)).toMatch(/needs administrator rights/); });
  }, 1_000_000);

  it('changes the environment, stops, and starts again', async () => {
    expect((await call('PATCH', `rentals/${id}/env`, { set: { WHOAMI_NAME: 'changed-name' } })).status).toBe(202);
    await until('the new name', 120, async () => (await visit()).includes('changed-name'));
    expect((await call('POST', `rentals/${id}/suspend`)).json.state).toBe('suspended');
    await until('the page of a stopped site', 60, async () => (await visit()).includes('This site is stopped'));
    await call('POST', `rentals/${id}/resume`);
    await until('the app to return', 120, async () => (await visit()).endsWith('200'));
  });

  it('deploys again: up during the build, a short pause when the new version takes over', async () => {
    const again = await call('POST', `rentals/${id}/builds`);
    expect(again.status, again.text).toBe(202);
    const down: number[] = [];
    const seen = new Set<string>();
    const look = async () => { const v = await visit(); const ok = v.endsWith('200'); if (!ok) { down.push(Date.now()); seen.add(v); } return ok; };
    const end = await until('the second build', 900, async () => {
      await look();
      const b = (await call('GET', `rentals/${id}/builds`)).json.items.find((x: any) => x.id === again.json.id);
      return ['succeeded', 'failed'].includes(b.state) && b;
    });
    expect(end).toMatchObject({ state: 'succeeded', stack: 'dockerfile' });
    await until('the new version', 90, look);
    const pause = down.length ? (down.at(-1)! - down[0]!) / 1000 : 0;
    console.log(`pause: about ${Math.round(pause)} s`);
    expect(pause).toBeLessThan(60);
    expect([...seen].join('\n')).not.toMatch(/no available server|404$/m); // our own page, never the bare one
  }, 960_000);

  it('sleeps when nobody visits it, and the next visit wakes it', async () => {
    const replicas = () => kubectl('get', 'deployment', 'app', '-n', ns, '-o', 'jsonpath={.spec.replicas}');
    await settings({ IDLE_SLEEP_MINUTES: '1' });
    try {
      // Visited: stays awake for longer than the limit.
      for (const end = Date.now() + 100_000; Date.now() < end; await sleep(5000)) expect(await visit()).toMatch(/200$/);
      // Traefik keeps a finished connection for up to 90 seconds, and until then the app counts as visited.
      await until('the app to sleep', 260, async () => (await replicas()) === '0');
      expect((await call('GET', `rentals/${id}`)).json).toMatchObject({ state: 'running', message: expect.stringMatching(/asleep/) });
      await until('its pod to stop', 60, async () => !(await kubectl('get', 'pods', '-n', ns, '-l', 'crisper.homes/component=app', '-o', 'name')));
      const from = Date.now();
      expect(await until('the waiting page', 20, async () => { const v = await visit(); return v.includes('waking up') && v; })).toMatch(/503$/);
      await until('the app itself', 90, async () => { const v = await visit(); return v.endsWith('200') && v.includes('Hostname: app-'); });
      console.log(`MEASURED wake: ${Math.round((Date.now() - from) / 1000)} s from the first visit to the page`);
    } finally {
      await settings({ IDLE_SLEEP_MINUTES: '0' });
    }
  }, 600_000);

  it.runIf(inVm)('the core reaches the API over TLS, and no other machine does', async () => {
    const ask = (token?: string) => new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port: 30443, servername: 'hosting.example.org', ca: readFileSync(path.join(secrets, 'api.crt')), path: `/v1/rentals/${id}`, timeout: 5000, headers: token ? { authorization: `Bearer ${token}` } : {} }, (r) => { r.resume(); resolve(r.statusCode!); })
        .on('timeout', function (this: any) { this.destroy(new Error('no answer')); }).on('error', reject).end();
    });
    expect(await ask()).toBe(401);
    expect(await ask(auth)).toBe(200);
    // For the VM this laptop is the one machine that may call the API. Name another address, and the same call must get nothing.
    const allow = (cidr: string) => kubectl('patch', 'networkpolicy', 'hosting-backend', '-n', SYS, '--type=json', '-p', JSON.stringify([{ op: 'replace', path: '/spec/ingress/2/from/0/ipBlock/cidr', value: cidr }]));
    expect(await kubectl('get', 'networkpolicy', 'hosting-backend', '-n', SYS, '-o', 'jsonpath={.spec.ingress[2].from[0].ipBlock.cidr}')).toBe('10.0.2.2/32');
    await allow('192.0.2.10/32');
    try {
      await sleep(5000);
      await expect(ask(auth)).rejects.toThrow();
    } finally {
      await allow('10.0.2.2/32');
    }
    await until('the way back', 30, () => ask(auth).then((s) => s === 200, () => false));
  });

  it.each(NO_DOCKERFILE)('builds and serves a $stack project without a Dockerfile', async ({ stack, url, ref, text }) => {
    const other = randomUUID();
    const name = `e2e-${stack}-${other.slice(0, 5)}`;
    const r = await call('PUT', `rentals/${other}`, { owner_sub: randomUUID(), plan: { cpu_millicores: 500, memory_mib: 256, storage_gib: 0, max_processes: 128, egress_mbps: 10 }, spec: { app: name, git_url: url, git_ref: ref } });
    expect(r.status, r.text).toBe(202);
    try {
      const { build, log } = await built(other);
      expect(build.stack).toBe(stack);
      expect(log).toContain('Made by CRISPR hosting');
      expect(await until('the page', 60, async () => { const v = await visit(name); return v.endsWith('200') && v; })).toContain(text);
      // Memory of the whole pod as the node counts it, the sandbox included, a minute after the start.
      await sleep(60_000);
      const node = await kubectl('get', 'nodes', '-o', 'jsonpath={.items[0].metadata.name}');
      const { pods } = JSON.parse(await kubectl('get', '--raw', `/api/v1/nodes/${node}/proxy/stats/summary`)) as { pods: any[] };
      const m = pods.find((p) => p.podRef.namespace === `rental-${other}`)?.memory;
      console.log(`MEASURED ${stack}: ${Math.round((m?.workingSetBytes ?? 0) / 1048576)} MiB in use`);
      expect(m?.workingSetBytes).toBeGreaterThan(0);
    } finally {
      await call('DELETE', `rentals/${other}`);
    }
  }, 1_000_000);

  describe('a new version', () => {
    const rental = randomUUID();
    const name = `upd-${rental.slice(0, 5)}`;
    const mine = `rental-${rental}`;
    const plan = { cpu_millicores: 250, memory_mib: 128, storage_gib: 1, max_processes: 128, egress_mbps: 10 };
    const env = { WHOAMI_PORT_NUMBER: '8080' };
    const get = async () => (await call('GET', `rentals/${rental}`)).json;
    const pods = async () => (await kubectl('get', 'pods', '-n', mine, '-l', 'crisper.homes/component=app', '-o', 'name')).split('\n').filter(Boolean);
    const sql = (q: string) => kubectl('exec', '-n', SYS, 'deployment/hosting-postgres', '--', 'psql', '-U', 'postgres', '-d', 'hosting', '-Atc', q);
    /** Asks the site all the time until `done`, and gives back every answer that was not the site itself. */
    const watch = async (seconds: number, done: () => Promise<boolean>) => {
      const bad: string[] = [];
      let n = 0;
      let stop = false;
      const asking = (async () => { while (!stop) { n++; const v = await visitApp(name); if (!v.endsWith('200')) bad.push(v); await sleep(200); } })();
      try { await until('the new version', seconds, done); await sleep(8000); } finally { stop = true; await asking; }
      console.log(`${n} requests during the change, ${bad.length} not answered by the site`);
      return bad;
    };
    afterAll(async () => { await call('DELETE', `rentals/${rental}`); await settings({ UPDATE_CHECK_SECONDS: '300', UPDATE_SETTLE_SECONDS: '60' }); });

    it('comes by itself after a new commit, without a single failed request', async () => {
      await settings({ UPDATE_CHECK_SECONDS: '20', UPDATE_SETTLE_SECONDS: '10' });
      await call('PUT', `rentals/${rental}`, { owner_sub: randomUUID(), plan, spec: { app: name, git_url: GIT_URL, env, auto_update: true } });
      await built(rental);
      await until('the page', 60, async () => (await visitApp(name)).endsWith('200'));
      const commit = (await get()).update.running_commit;
      const [old] = await pods();
      // As if an older commit were running: the newest one in the repository is then "new".
      await sql(`UPDATE builds SET commit_sha = repeat('0', 40) WHERE rental_id = '${rental}'`);
      const phases = new Set<string>();
      const bad = await watch(600, async () => { const { update } = await get(); phases.add(String(update.phase)); return update.running_commit === commit && update.phase === null; });
      expect([...phases]).toEqual(expect.arrayContaining(['building', 'starting']));
      expect(bad).toEqual([]);
      expect(await pods()).not.toContain(old);
      expect((await call('GET', `rentals/${rental}/builds`)).json.items).toHaveLength(2);
    }, 1_000_000);

    it('that does not start is taken back; the old one never stopped', async () => {
      const before = await pods();
      const owner = JSON.parse(await kubectl('get', 'namespace', mine, '-o', 'jsonpath={.metadata.annotations.crisper\\.homes/record}')).owner_sub;
      // An image that wants administrator rights stands for a broken version.
      await call('PUT', `rentals/${rental}`, { owner_sub: owner, plan, spec: { app: name, image: 'nginx:1.29-alpine' } });
      const bad = await watch(400, async () => (await get()).update.failed !== null);
      expect((await get()).update.failed.reason).toMatch(/needs administrator rights/);
      expect(bad).toEqual([]);
      await until('the broken pod to go', 60, async () => (await pods()).length === 1);
      expect(await pods()).toEqual(before);
      expect((await get()).state).toBe('running');
      expect(await kubectl('get', 'resourcequota', 'rental-quota', '-n', mine, '-o', 'jsonpath={.spec.hard.limits\\.memory}')).toBe('256Mi');
    }, 600_000);
  });

  it('keeps base images and packages for the next build', async () => {
    const kept = (kind: string) => kubectl('exec', '-n', 'hosting-cache', 'deployment/cache', '--', 'sh', '-c', `grep -rlam1 "^KEY: ${kind}:" /cache/data | wc -l`).then(Number);
    expect(await kept('blob')).toBeGreaterThan(3);
    expect(await kept('npm')).toBeGreaterThan(10); // express
    expect(await kept('pip')).toBeGreaterThan(3); // flask
  });

  it('deletes everything', async () => {
    const volume = await kubectl('get', 'pvc', 'data', '-n', ns, '-o', 'jsonpath={.spec.volumeName}');
    expect((await call('DELETE', `rentals/${id}`)).json).toEqual({ rental_id: id, state: 'deleted' });
    expect((await call('GET', `rentals/${id}`)).json.state).toBe('deleted');
    await until('the namespace to go', 120, async () => !(await kubectl('get', 'namespace', ns, '--ignore-not-found')));
    expect(await kubectl('exec', '-n', 'hosting-databases', 'deployment/student-postgres', '--', 'psql', '-U', 'postgres', '-Atc', `SELECT count(*) FROM pg_database WHERE datname = 'r_${id.replaceAll('-', '')}'`)).toBe('0');
    await until('its volume to go', 60, async () => !(await kubectl('get', 'pv', volume, '--ignore-not-found')));
    expect(await visit()).toMatch(/no site here[\s\S]*404$/);
    // The last copy stays for the student: a new app can start with it ...
    const [{ id: copy }] = JSON.parse(await kubectl('exec', '-n', SYS, 'deployment/hosting-postgres', '--', 'psql', '-U', 'postgres', '-d', 'hosting', '-Atc', `SELECT json_agg(json_build_object('id', id)) FROM exports WHERE rental_id = '${id}' AND state = 'ready'`));
    const next = randomUUID();
    try {
      const again = { ...body, spec: { ...body.spec, image: 'traefik/whoami:v1.10.3', git_url: undefined }, restore_from: copy };
      const r = await call('PUT', `rentals/${next}`, again);
      expect(r.status, r.text).toBe(202);
      await built(next);
      await until('the new app', 90, async () => (await visit()).endsWith('200'));
      expect(await inside(`rental-${next}`, `cd /data && cat "link/my cat.txt" && test -x tool && ls && psql -At "$DATABASE_URL" -c 'SELECT answer FROM t'`)).toBe('hello\nlink\npictures\ntool\n4242');
      // Repeated: nothing is written over. Without the variables, which would restart the app.
      expect((await call('PUT', `rentals/${next}`, { ...again, spec: { ...again.spec, env: undefined } })).status).toBe(202);
      expect((await call('GET', `rentals/${next}`)).json.state).toBe('running');
    } finally {
      await call('DELETE', `rentals/${next}`);
    }
    // ... until "delete permanently".
    expect((await copies()).length).toBe(1);
    expect((await call('DELETE', `rentals/${id}?permanent=true`)).json.state).toBe('deleted');
    expect(await copies()).toEqual([]);
  });
});
