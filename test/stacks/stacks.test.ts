/**
 * Every kind of project the detector knows, really built and run with the limits of the platform: another user, read-only file system, no
 * capabilities. Needs podman or docker and the internet: npm run test:stacks. ONLY=flask runs one.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { detect } from '../../src/detector.js';
import { samples } from './samples.js';

const E = process.env.CONTAINER_ENGINE ?? 'podman';
const run = promisify(execFile);
const root = mkdtempSync(path.join(tmpdir(), 'stacks-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('projects without a Dockerfile', () => {
  let n = 0;
  it.each(Object.entries(samples).filter(([name]) => !process.env.ONLY || name.includes(process.env.ONLY)))('%s', async (_name, s) => {
    const dir = path.join(root, String(++n));
    for (const [f, text] of Object.entries(s.files)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), text);
    }
    const plan = detect(dir);
    expect(plan.stack).toBe(s.stack);
    writeFileSync(path.join(root, `${n}.Dockerfile`), plan.dockerfile);
    writeFileSync(path.join(root, `${n}.ignore`), plan.ignore);
    const tag = `localhost/hosting-stack-test:${n}`;
    const name = `hosting-stack-test-${n}`;
    try {
      // --ignorefile is podman's name for the Dockerfile.dockerignore that BuildKit reads by itself.
      const built = await run(E, ['build', '-q', '-t', tag, '-f', path.join(root, `${n}.Dockerfile`), ...(E === 'podman' ? ['--layers=false', '--ignorefile', path.join(root, `${n}.ignore`)] : []), dir], { maxBuffer: 64 << 20 }).catch((e) => e);
      if (built instanceof Error) throw new Error(`${plan.dockerfile}\n${String((built as { stderr?: string }).stderr).slice(-3000)}`);
      await run(E, ['run', '-d', '--name', name, '--user', '10001:10001', '--read-only', ...(E === 'podman' ? ['--read-only-tmpfs=false'] : []), '--tmpfs', '/tmp', '--cap-drop', 'all', '--security-opt', 'no-new-privileges', '--memory', '512m', '-e', 'PORT=8080', '-p', '127.0.0.1::8080', tag]);
      const port = (await run(E, ['port', name, '8080'])).stdout.trim().split(':').pop();
      const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`).then(async (r) => ({ status: r.status, text: await r.text() }), () => ({ status: 0, text: '' }));
      let page = await get(s.path ?? '/');
      for (let i = 0; i < 60 && page.status !== 200; i++) { await new Promise((r) => setTimeout(r, 500)); page = await get(s.path ?? '/'); }
      const logs = page.text.includes(s.expect) ? '' : await run(E, ['logs', name]).then((l) => l.stdout + l.stderr, String);
      expect(page.text, logs.slice(-2000)).toContain(s.expect);
      for (const p of s.missing ?? []) expect([403, 404], p).toContain((await get(p)).status);
    } finally {
      await run(E, ['rm', '-f', '-t', '0', name]).catch(() => undefined);
      await run(E, ['rmi', '-f', tag]).catch(() => undefined);
    }
  });
});
