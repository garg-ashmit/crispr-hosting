/**
 * Generates every password the cluster parts need and writes files with mode 600 into one folder. Prints file names, never values.
 * Called by deploy/make-secrets.sh.   node dist/make-secrets.js <folder>
 * secrets.json      kubectl create -f <folder>/secrets.json   (create, not apply: existing passwords are never overwritten)
 * registries.yaml   goes to /etc/rancher/k3s/registries.yaml: how the node logs in to the registry of student images
 */
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const folder = process.argv[2];
if (!folder) throw new Error('usage: make-secrets.js <folder>');
mkdirSync(folder, { recursive: true, mode: 0o700 });
if (existsSync(path.join(folder, 'secrets.json'))) {
  console.log(`${folder}/secrets.json exists: nothing changed`);
  process.exit(0);
}
const password = () => randomBytes(24).toString('hex');

const users = { builder: password(), puller: password(), backend: password() };
const studentDb = password();
const own = { super: password(), app: password(), migrate: password() };
const url = (role: string, pw: string) => `postgres://${role}:${pw}@hosting-postgres.hosting-system.svc:5432/hosting`;

const secret = (namespace: string, name: string, stringData: Record<string, string>, type = 'Opaque') => ({ apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace }, type, stringData });
const items = [
  secret('hosting-registry', 'registry-users', { htpasswd: Object.entries(users).map(([u, p]) => `${u}:${bcrypt.hashSync(p, 10)}`).join('\n') + '\n' }),
  secret('hosting-builds', 'registry-push', {
    '.dockerconfigjson': JSON.stringify({ auths: { 'zot.hosting-registry.svc:5000': { auth: Buffer.from(`builder:${users.builder}`).toString('base64') } } }),
  }, 'kubernetes.io/dockerconfigjson'),
  secret('hosting-databases', 'student-postgres', { password: studentDb }),
  secret('hosting-system', 'hosting-backend', {
    DATABASE_URL: url('hosting_app', own.app),
    REGISTRY_PASSWORD: users.backend,
    STUDENT_DB_ADMIN_URL: `postgres://postgres:${studentDb}@student-postgres.hosting-databases.svc:5432/postgres`,
  }),
  secret('hosting-system', 'hosting-backend-migrate', { DATABASE_MIGRATE_URL: url('hosting_migrate', own.migrate) }),
  secret('hosting-system', 'hosting-postgres', own),
];
const write = (name: string, text: string) => {
  writeFileSync(path.join(folder, name), text, { mode: 0o600 });
  console.log(`wrote ${folder}/${name}`);
};
write('secrets.json', JSON.stringify({ apiVersion: 'v1', kind: 'List', items }));
write('registries.yaml', JSON.stringify({
  mirrors: { 'registry.hosting.internal': { endpoint: ['http://10.43.0.50:5000'] } },
  configs: { '10.43.0.50:5000': { auth: { username: 'puller', password: users.puller } } },
}));
