/** One app, looked at before and after the bad days. Run by dev/rehearse.sh, which sets PHASE. */
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { built, call, inside, kubectl, secrets, start, stopForwards, until, visit } from './api.js';

const file = path.join(secrets, 'rehearsal.json');
const phase = process.env.PHASE;

describe.runIf(phase)('rehearsal', () => {
  beforeAll(() => start());
  afterAll(stopForwards);

  it.runIf(phase === 'before')('makes the app', async () => {
    const id = randomUUID();
    const app = `kept-${id.slice(0, 6)}`;
    const owner = randomUUID();
    const r = await call('PUT', `rentals/${id}`, { owner_sub: owner, plan: { cpu_millicores: 500, memory_mib: 256, storage_gib: 1, max_processes: 128, egress_mbps: 10, extra: { database_mib: 50 } }, spec: { app, git_url: 'https://github.com/traefik/whoami', env: { WHOAMI_PORT_NUMBER: '8080', WHOAMI_NAME: 'kept-variable' } } });
    expect(r.status, r.text).toBe(202);
    const { build } = await built(id);
    await inside(id && `rental-${id}`, 'echo kept-file > /data/f.txt && psql "$DATABASE_URL" -c "CREATE TABLE kept AS SELECT 4242 AS answer"');
    writeFileSync(file, JSON.stringify({ id, app, owner, build: build.id }));
  });

  it.runIf(phase === 'after' || phase === 'rebuild')('everything is there', async () => {
    const { id, app, owner, build } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    await until('the page', 400, async () => { const v = await visit(app!); return v.endsWith('200') && v.includes('kept-variable'); });
    expect((await call('GET', `rentals/${id}`)).json).toMatchObject({ state: 'running' });
    expect((await call('GET', `rentals/${id}/builds`)).json.items.map((b: { id: string }) => b.id)).toContain(build);
    expect(await inside(`rental-${id}`, 'cat /data/f.txt; psql "$DATABASE_URL" -Atc "SELECT answer FROM kept"')).toBe('kept-file\n4242');
    // The walls came back too.
    expect(await kubectl('get', 'networkpolicy,resourcequota', '-n', `rental-${id}`, '-o', 'name')).toMatch(/default-deny[\s\S]*rental-quota/);
    expect((await call('PUT', `rentals/${randomUUID()}`, { owner_sub: owner, plan: { cpu_millicores: 100, memory_mib: 64, storage_gib: 0, max_processes: 64, egress_mbps: 1 }, spec: { app, image: 'x/y:1' } })).json.code).toBe('app_taken');
  });

  it.runIf(phase === 'rebuild')('with the new passwords an app is built, stored, fetched and started', async () => {
    const { id, app } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    // The image must come from the registry, not from the node's cache.
    expect((await call('PATCH', `rentals/${id}/env`, { set: { WHOAMI_NAME: 'after-rotation' } })).status).toBe(202);
    const again = await call('POST', `rentals/${id}/builds`);
    expect(again.status, again.text).toBe(202);
    await built(id!);
    await until('the page', 200, async () => (await visit(app!)).includes('after-rotation'));
  });
});
