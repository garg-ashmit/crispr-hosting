import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../../src/migrate.js';
import { Store } from '../../src/store.js';
import type { TemplateSettings } from '../../src/config.js';
import type { Limits } from '../../src/rentals.js';
import type { Plan, Spec } from '../../src/model.js';
import type { RentalRecord } from '../../src/template.js';

export const settings: TemplateSettings = {
  namespacePrefix: 'rental-',
  systemNamespace: 'hosting-system',
  appsDomain: 'apps.example.test',
  ingressClass: 'traefik',
  ingressNamespace: 'kube-system',
  ingressPodLabels: { 'app.kubernetes.io/name': 'traefik' },
  dnsNamespace: 'kube-system',
  dnsPodLabels: { 'k8s-app': 'kube-dns' },
  databaseNamespace: 'hosting-databases',
  runtimeClass: 'gvisor',
  podSecurityVersion: 'v1.32',
  egressDenyCidrs: ['203.0.113.0/24', '2001:db8::/32'],
  storageClass: 'local-path',
  gateImage: 'curl:1',
};

export const plan = (over: Partial<Plan> = {}): Plan => ({
  cpu_millicores: 500, memory_mib: 256, storage_gib: 1, max_processes: 128, egress_mbps: 10, extra: { max_pods: 3, ephemeral_gib: 2 }, ...over,
});

/** For tests about the life of an app, not about where its image comes from. */
export const direct: Limits = { buildsPerDay: 20, maxApps: 50, directImages: true };

export const spec = (over: Partial<Spec> = {}): Spec => ({ app: 'my-app', image: 'registry.local/r/abc:1', port: 8080, ...over });

export const record = (over: Partial<RentalRecord> = {}): RentalRecord => ({
  rental_id: randomUUID(), owner_sub: randomUUID(), plan: plan(), spec: spec(), built_image: 'registry.local/r/abc:1', desired: 'running',
  created_at: '2026-01-20T00:00:00.000Z', updated_at: '2026-01-20T00:00:00.000Z', ...over,
});

export const PG_URL = process.env.TEST_PG_URL ?? 'postgres://postgres:test@127.0.0.1:54338/postgres';

/** A fresh, migrated database, so test files never share state. Start PostgreSQL with dev/test-pg.sh. */
export async function freshStore(): Promise<{ store: Store; url: string; drop: () => Promise<void> }> {
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const admin = async (sql: string) => {
    const c = new pg.Client({ connectionString: PG_URL });
    await c.connect();
    await c.query(sql);
    await c.end();
  };
  await admin(`CREATE DATABASE ${name}`);
  const url = PG_URL.replace(/\/[^/]+$/, `/${name}`);
  await migrate(url, true);
  const store = new Store(url);
  return { store, url, drop: async () => { await store.close(); await admin(`DROP DATABASE ${name} WITH (FORCE)`); } };
}
