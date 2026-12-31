/**
 * Long connections through the real ingress controller: a game over one quiet WebSocket, or a long download, must keep an app awake although
 * the ingress controller counts no new request. After `dev/k3d-up.sh` or `dev/vm-up.sh`; about 12 minutes, so only with E2E=1.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { type Socket, connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOMAIN, call, kubectl, settings, sleep, start, stopForwards, until, visit } from './api.js';

const id = randomUUID();
const app = `ws-${id.slice(0, 6)}`;
const ingress = new URL(process.env.INGRESS_URL ?? 'http://127.0.0.1:8088/');
const replicas = () => kubectl('get', 'deployment', 'app', '-n', `rental-${id}`, '-o', 'jsonpath={.spec.replicas}');

/** Opens a connection by hand: the global WebSocket cannot send another Host header. Resolves with the head of the answer. */
async function open(path: string, headers: Record<string, string> = {}): Promise<{ socket: Socket; head: string; closed: () => boolean }> {
  const socket = connect(Number(ingress.port || 80), ingress.hostname);
  let gone = false;
  socket.on('close', () => { gone = true; }).on('error', () => { gone = true; });
  socket.write([`GET ${path} HTTP/1.1`, `Host: ${app}.${DOMAIN}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), '', ''].join('\r\n'));
  const head = await new Promise<string>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no answer')), 10_000);
    socket.once('data', (d) => { clearTimeout(t); resolve(d.toString('latin1')); }).once('close', () => reject(new Error('closed without an answer')));
  });
  return { socket, head, closed: () => gone };
}
const webSocket = () => open('/echo', { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') });

/** Sends one short text and waits for the echo. */
async function echo(s: Socket, text: string): Promise<string> {
  const mask = randomBytes(4);
  const body = Buffer.from(text).map((b, i) => b ^ mask[i % 4]!);
  const answer = new Promise<Buffer>((resolve, reject) => { s.once('data', resolve); setTimeout(() => reject(new Error('no echo')), 5000); });
  s.write(Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, body]));
  return (await answer).subarray(2).toString();
}

describe.runIf(process.env.E2E === '1')('long connections', () => {
  beforeAll(async () => {
    await start({ IDLE_SLEEP_MINUTES: '1' });
    const r = await call('PUT', `rentals/${id}`, {
      owner_sub: randomUUID(), plan: { cpu_millicores: 250, memory_mib: 128, storage_gib: 0, max_processes: 128, egress_mbps: 10 },
      spec: { app, image: 'docker.io/traefik/whoami:v1.10.3@sha256:43a68d10b9dfcfc3ffbfe4dd42100dc9aeaf29b3a5636c856337a5940f1b4f1c', env: { WHOAMI_PORT_NUMBER: '8080' } },
    });
    expect(r.status, r.text).toBe(202);
    await until('the app', 240, async () => (await visit(app)).endsWith('200'));
  });
  afterAll(async () => {
    await call('DELETE', `rentals/${id}`).catch(() => undefined);
    await settings({ IDLE_SLEEP_MINUTES: '0' }).catch(() => undefined);
    stopForwards();
  });

  it('an open, silent WebSocket keeps the app awake; it sleeps after the last one closed', async () => {
    const ws = await webSocket();
    expect(ws.head).toMatch(/^HTTP\/1\.1 101 /);
    expect(await echo(ws.socket, 'hello')).toBe('hello');
    for (const end = Date.now() + 200_000; Date.now() < end; await sleep(5000)) {
      expect([await replicas(), ws.closed()], `${Math.round((end - Date.now()) / 1000)} s before the end`).toEqual(['1', false]);
    }
    expect(await echo(ws.socket, 'still here')).toBe('still here');
    ws.socket.destroy();
    const closed = Date.now();
    await until('the app to sleep', 260, async () => (await replicas()) === '0');
    const after = Math.round((Date.now() - closed) / 1000);
    console.log(`MEASURED asleep ${after} s after the last WebSocket closed (limit: 60 s)`);
    expect(after).toBeGreaterThan(55);
  }, 600_000);

  it('a WebSocket wakes a sleeping app: 503 with Retry-After, then the client connects again', async () => {
    await until('its pod to stop', 60, async () => !(await kubectl('get', 'pods', '-n', `rental-${id}`, '-l', 'crisper.homes/component=app', '-o', 'name')));
    const first = await webSocket();
    first.socket.destroy();
    expect(first.head).toMatch(/^HTTP\/1\.1 503 /);
    expect(first.head).toMatch(/\r\nretry-after: \d+\r\n/i);
    await until('the WebSocket', 90, async () => { const w = await webSocket(); w.socket.destroy(); return w.head.startsWith('HTTP/1.1 101'); });
  });

  it('a slow download keeps the app awake and is not cut off', async () => {
    const d = await open('/data?size=100&unit=MB');
    expect(d.head).toMatch(/^HTTP\/1\.1 200 /);
    d.socket.pause(); // a reader that takes nothing
    for (const end = Date.now() + 150_000; Date.now() < end; await sleep(5000)) expect(await replicas()).toBe('1');
    let bytes = 0;
    d.socket.on('data', (b) => { bytes += b.length; }).resume();
    await until('the rest of the download', 60, async () => bytes > 90e6);
    d.socket.destroy();
  }, 300_000);
});
