/** Shared by the tests that use the backend in the cluster through its real API: a key server that stands in for Crispr One, and HTTP helpers. */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { SignJWT, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose';

/* eslint-disable @typescript-eslint/no-explicit-any */
export const sh = promisify(execFile);
export const kubectl = async (...args: string[]): Promise<string> => (await sh('kubectl', args, { timeout: 280_000, maxBuffer: 16 << 20 })).stdout.trim();
export const apply = async (...objects: object[]) => {
  const p = sh('kubectl', ['apply', '-f', '-']);
  p.child.stdin!.end(JSON.stringify({ apiVersion: 'v1', kind: 'List', items: objects }));
  await p;
};
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const SYS = 'hosting-system';
export const DOMAIN = process.env.APPS_DOMAIN!;
export const secrets = path.resolve(import.meta.dirname, '../../dev/.secrets');
const ISSUER = 'https://e2e-issuer';
const forwards: ChildProcess[] = [];

export async function forward(target: string, port: number): Promise<string> {
  const local = await new Promise<number>((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address() as { port: number }; s.close(() => resolve(p)); }); });
  forwards.push(spawn('kubectl', ['port-forward', '-n', SYS, target, `${local}:${port}`], { stdio: 'ignore' }));
  for (let i = 0; i < 50; i++) {
    if (await fetch(`http://127.0.0.1:${local}/`).then(() => true, () => false)) return `http://127.0.0.1:${local}`;
    await sleep(200);
  }
  throw new Error(`no port-forward to ${target}`);
}
export const stopForwards = () => { for (const f of forwards) f.kill(); };

export async function until<T>(what: string, seconds: number, fn: () => Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(2000)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
}

/** Through Traefik, like a visitor. The last line is the status. */
export const visit = async (name: string) => (await sh('curl', ['-s', '-m', '5', '-w', '\n%{http_code}', '-H', `Host: ${name}.${DOMAIN}`, process.env.INGRESS_URL ?? 'http://127.0.0.1:8088/']).catch(() => ({ stdout: '000' }))).stdout;

export const locked = { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } };
/** For the stand-ins beside the backend: deploy/check.sh looks at them too. */
export const boxed = { securityContext: { ...locked, readOnlyRootFilesystem: true }, resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { cpu: '500m', memory: '128Mi' } } };
export const pod = { ...(process.env.RUNTIME_CLASS ? { runtimeClassName: process.env.RUNTIME_CLASS } : {}), automountServiceAccountToken: false, securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } } };
export const deployment = (name: string, spec: object) => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace: SYS }, spec: { selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { ...pod, runtimeClassName: undefined, ...spec } } } });
export const service = (name: string, port: number) => ({ apiVersion: 'v1', kind: 'Service', metadata: { name, namespace: SYS }, spec: { selector: { app: name }, ports: [{ port }] } });

let api: string;
export let auth: string;

/** Changes settings of the running backend, for the time of a test. */
export async function settings(data: Record<string, string>): Promise<void> {
  await kubectl('patch', 'configmap', 'hosting-settings', '-n', SYS, '--type=merge', '-p', JSON.stringify({ data }));
  await kubectl('rollout', 'restart', '-n', SYS, 'deployment/hosting-backend');
  await kubectl('rollout', 'status', '-n', SYS, 'deployment/hosting-backend', '--timeout=180s');
  // The old pod must be gone, or the port-forward may pick it.
  await until('the old backend to stop', 60, async () => (await kubectl('get', 'pods', '-n', SYS, '-l', 'app.kubernetes.io/name=hosting-backend', '-o', 'name')).split('\n').length === 1);
  api = await forward('service/hosting-backend', 8080);
}

/** The same key for every run, so a restored machine can be asked with it again. */
export async function start(extra: Record<string, string> = {}): Promise<void> {
  const file = path.join(secrets, 'e2e-key.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey)), { mode: 0o600 });
  const jwk = JSON.parse(readFileSync(file, 'utf8')) as JWK;
  const { d: _, ...pub } = jwk;
  auth = await new SignJWT({ client_id: 'rental-service', scope: 'rental:backend' }).setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(ISSUER).setAudience('urn:crisper:rental').setIssuedAt().setExpirationTime('2h').sign(await importJWK(jwk, 'ES256'));
  await apply(
    deployment('e2e-keys', { containers: [{ name: 'c', image: 'docker.io/library/node:22.22.0-alpine3.22@sha256:7aa86fa052f6e4b101557ccb56717cb4311be1334381f526fe013418fe157384', command: ['node', '-e', "require('http').createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(process.env.JWKS)}).listen(8080)"], env: [{ name: 'JWKS', value: JSON.stringify({ keys: [{ ...pub, kid: 'e2e', alg: 'ES256' }] }) }], ...boxed, readinessProbe: { tcpSocket: { port: 8080 } } }] }),
    service('e2e-keys', 8080),
  );
  await kubectl('rollout', 'status', '-n', SYS, 'deployment/e2e-keys', '--timeout=180s');
  await settings({ OIDC_ISSUER: ISSUER, OIDC_JWKS_URI: `http://e2e-keys.${SYS}.svc:8080/`, ...extra });
}

export async function call(method: string, p: string, body?: object): Promise<{ status: number; text: string; json: any }> {
  const r = await fetch(`${api}/v1/${p}`, { method, headers: { authorization: `Bearer ${auth}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, text, json: r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined };
}

/** Waits until the newest build has ended and the app runs. */
export async function built(id: string): Promise<{ build: any; log: string }> {
  const end = await until('build and start', 900, async () => {
    const v = (await call('GET', `rentals/${id}`)).json;
    const [b] = (await call('GET', `rentals/${id}/builds`)).json.items;
    return (v.state === 'failed' || (v.state === 'running' && b.state === 'succeeded')) && v;
  });
  const [build] = (await call('GET', `rentals/${id}/builds`)).json.items;
  const log = (await call('GET', `rentals/${id}/builds/${build.id}/log`)).text;
  if (end.state !== 'running') throw new Error(`${end.message}\n${log.slice(-3000)}`);
  return { build, log };
}

/** Runs a shell script with PostgreSQL's tools inside the rental, with its volume and database, and returns the output. */
export async function inside(ns: string, script: string): Promise<string> {
  await kubectl('delete', 'pod', 'helper', '-n', ns, '--ignore-not-found');
  await apply({
    apiVersion: 'v1', kind: 'Pod', metadata: { name: 'helper', namespace: ns },
    spec: { ...pod, restartPolicy: 'OnFailure', volumes: [{ name: 'd', persistentVolumeClaim: { claimName: 'data' } }], containers: [{ name: 'c', image: 'docker.io/library/postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325', command: ['sh', '-c', script], envFrom: [{ secretRef: { name: 'app-db', optional: true } }], securityContext: locked, volumeMounts: [{ name: 'd', mountPath: '/data' }], resources: { limits: { cpu: '250m', memory: '128Mi', 'ephemeral-storage': '32Mi' }, requests: { cpu: '10m', memory: '128Mi', 'ephemeral-storage': '16Mi' } } }] },
  });
  await kubectl('wait', '-n', ns, '--for=jsonpath={.status.phase}=Succeeded', 'pod/helper', '--timeout=240s');
  const out = await kubectl('logs', 'helper', '-n', ns);
  await kubectl('delete', 'pod', 'helper', '-n', ns);
  return out;
}
