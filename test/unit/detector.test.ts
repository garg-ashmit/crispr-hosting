import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { detect, fits } from '../../src/detector.js';
import { samples } from '../stacks/samples.js';

const root = mkdtempSync(path.join(tmpdir(), 'detector-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const repo = (files: Record<string, string | Buffer>): string => {
  const dir = path.join(root, String(++n));
  mkdirSync(dir);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  return dir;
};
const pkg = (o: object) => ({ 'package.json': JSON.stringify(o) });

describe('detector', () => {
  it.each(Object.entries(samples))('recognises: %s', (_n, s) => expect(detect(repo(s.files)).stack).toBe(s.stack));

  it.each([
    ['nothing', { 'README.md': 'x' }, /no app that can be recognised/],
    ['an app in a subfolder', { 'frontend/package.json': '{}', 'docs/x.md': '' }, /one in: frontend/],
    ['a start page with another name', { 'home.html': 'x' }, /index\.html \(found home\.html\)/],
    ['broken package.json', { 'package.json': '{' }, /not valid JSON/],
    ['package.json that is not an object', { 'package.json': 'null' }, /not valid JSON/],
    ['nothing to start', pkg({ dependencies: {} }), /no "start" script/],
    ['several python files', { 'a.py': '', 'b.py': '' }, /which Python file/],
    ['gradle without wrapper', { 'build.gradle': '' }, /gradle wrapper/],
    ['too new java', { 'pom.xml': '<java.version>99</java.version>' }, /Java 99 is not available/],
    ['sveltekit without an adapter for servers', pkg({ devDependencies: { '@sveltejs/kit': '2', vite: '7' }, scripts: { build: 'vite build' } }), /adapter-node/],
  ])('explains %s', (_n, files, message) => expect(() => detect(repo(files as Record<string, string>))).toThrow(message));

  it('ignores a development server as start command, and keeps a real one', () => {
    for (const start of ['react-scripts start', 'vite --host', 'ng serve', 'cross-env X=1 vite']) {
      expect(detect(repo(pkg({ scripts: { start, build: 'x' }, dependencies: { react: '1' } }))).dockerfile).toContain('exec nginx');
    }
    for (const start of ['node server.js', 'node dist/vite.js', 'npm run serve:prod']) {
      expect(detect(repo(pkg({ scripts: { start, build: 'x' } }))).dockerfile).not.toContain('nginx');
    }
  });

  it('a start command goes through npm only when it has to', () => {
    const start = (scripts: object) => detect(repo(pkg({ scripts }))).dockerfile.split('\n').at(-2);
    expect(start({ start: 'node a.js' })).toBe('CMD ["sh","-c","exec node a.js"]');
    expect(start({ start: 'node a.js && b' })).toBe('CMD ["sh","-c","exec npm start"]');
    expect(start({ start: 'node a.js', prestart: 'x' })).toBe('CMD ["sh","-c","exec npm start"]');
  });

  it.each([
    ['', 24], ['>=18', 24], ['^20.1.0', 20], ['22.x', 22], ['v22.11.0', 22], ['>=18 <23', 22], ['18 || 20', 20], ['lts/*', 24], ['>24', 26], ['>=20.0.0 <=22', 22], ['20 - 22', 22], ['16', 24], ['*', 24],
  ])('node version %j', (range, version) => {
    expect(detect(repo({ ...pkg({ main: 'a.js', engines: { node: range } }), 'a.js': '' })).dockerfile).toContain(`node:${version}-`);
  });
  it('version ranges', () => {
    expect([18, 19, 20, 21].map((v) => fits('>18.0.0 <21', v))).toEqual([true, true, true, false]);
  });

  it('python: version, start module and server', () => {
    const of = (files: Record<string, string | Buffer>) => detect(repo(files)).dockerfile;
    const flask = "from flask import Flask\ndef create_app(test=None):\n  return Flask(__name__)\n";
    expect(of({ 'requirements.txt': 'flask\ngunicorn==23', 'site_pkg.py': flask, '.python-version': '3.11.4' })).toMatch(/python:3\.11-[^]*'site_pkg:create_app\(\)'/);
    expect(of({ 'requirements.txt': 'flask\ngunicorn==23', 'app.py': flask })).not.toContain('pip install gunicorn');
    expect(of({ 'requirements.txt': 'fastapi', 'src/main.py': 'app = FastAPI()' })).toContain('--app-dir src main:app');
    expect(of({ 'requirements.txt': 'psycopg2-binary', 'app.py': '' })).not.toContain('apt-get');
    expect(of({ 'pyproject.toml': '[project]\nrequires-python = ">=3.14"', 'main.py': '' })).toContain('python:3.14-');
    // Windows PowerShell: pip freeze > requirements.txt
    expect(of({ 'requirements.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('gunicorn==23\r\nflask==3', 'utf16le')]), 'app.py': 'app = Flask(__name__)' })).not.toContain('pip install gunicorn');
    expect(of({ 'app.py': 'import streamlit as st', 'requirements.txt': 'streamlit' })).toContain('streamlit run app.py');
  });

  it('keeps the .dockerignore of the repository, and never follows links out of it', () => {
    const dir = repo({ 'index.html': 'x', '.dockerignore': 'private\n' });
    expect(detect(dir).ignore).toMatch(/^private\n/);
    const evil = repo({ 'README.md': 'x' });
    symlinkSync('/etc/passwd', path.join(evil, 'Dockerfile'));
    expect(() => detect(evil)).toThrow(/no app/);
    const inside = repo({ 'docker/Dockerfile': 'FROM scratch' });
    symlinkSync('docker/Dockerfile', path.join(inside, 'Dockerfile'));
    expect(detect(inside).stack).toBe('dockerfile');
  });

  it('runs as the text the build pod gets', () => {
    const text = readFileSync(new URL('../../src/detector.js', import.meta.url), 'utf8');
    expect(text).not.toMatch(/\$[$(]/); // Kubernetes would rewrite it
    const out = repo({});
    const go = (dir: string) => execFileSync('node', ['--input-type=module', '-e', text], { encoding: 'utf8', env: { PATH: process.env.PATH, DETECT_SOURCE: dir, DETECT_OUT: out, DETECT_RESULT: `${out}/result` } });
    expect(go(repo({ 'index.html': 'x' }))).toContain('Found: static');
    expect(readFileSync(`${out}/result`, 'utf8')).toBe('static');
    expect(readFileSync(`${out}/Dockerfile`, 'utf8')).toContain('FROM ');
    expect(() => go(repo({ 'README.md': 'x' }))).toThrow(expect.objectContaining({ status: 3 }));
    expect(readFileSync(`${out}/result`, 'utf8')).toMatch(/no app that can be recognised/);
  });
});
