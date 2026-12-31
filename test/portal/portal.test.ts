/**
 * The real client code of the portal rental-service (its folder: PORTAL_DIR) against the real API of this backend, over HTTP. Only Kubernetes is
 * faked. Finds the places where the two sides understand the API differently. Skipped where that folder does not exist (CI).
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, expect, describe, it } from 'vitest';
import { registerRentalApi } from '../../src/api.js';
import { buildApp } from '../../src/app.js';
import { pathFor } from '../../src/kube/client.js';
import { parsePutBody } from '../../src/model.js';
import { Rentals } from '../../src/rentals.js';
import type { Store } from '../../src/store.js';
import { FakeKube } from '../unit/fake-kube.js';
import { freshStore, plan, settings } from '../unit/helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const portal = process.env.PORTAL_DIR ?? path.resolve(import.meta.dirname, '../../../rental-service');
const load = (f: string): Promise<any> => import(/* @vite-ignore */ pathToFileURL(path.join(portal, f)).href);

describe.runIf(existsSync(`${portal}/src/backends/http.ts`))('portal and hosting', () => {
  const kube = new FakeKube();
  const id = randomUUID();
  const owner = randomUUID();
  let store: Store;
  let drop: () => Promise<void>;
  let app: FastifyInstance;
  let backend: any;
  let spec: any;

  beforeAll(async () => {
    ({ store, drop } = await freshStore());
    const pair = await generateKeyPair('ES256');
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k', alg: 'ES256' }] });
    const token = await new SignJWT({ client_id: 'rental-service', scope: 'rental:backend' }).setProtectedHeader({ alg: 'ES256', kid: 'k' })
      .setIssuer('https://one.test').setAudience('urn:crisper:rental').setIssuedAt().setExpirationTime('5m').sign(pair.privateKey);
    const rentals = new Rentals(kube, settings, store, { builds: { removeJob: async () => undefined, log: async () => 'building...' } });
    app = buildApp({
      logLevel: 'silent', checks: {},
      api: (a) => registerRentalApi(a, { rentals, keys, issuer: 'https://one.test', audience: 'urn:crisper:rental', allowedClients: ['rental-service'], store, maxProcesses: 1024, capacity: async () => ({ state: 'normal', used: 0, total: 1 }), usageNow: async () => ({ state: 'paused', cpu_percent: null, memory_percent: null }) }),
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    backend = (await load('src/backends/http.ts')).createHttpBackend('hosting', url, async () => token);
    spec = (await load('src/rentals/spec.ts')).buildSpec('hosting', { app: 'My-Site', git_url: 'https://github.com/a/b', git_ref: 'main' }).spec;
  });
  afterAll(async () => { await app?.close(); await drop?.(); });

  it('the rental form gives a request this backend accepts', () => {
    expect(parsePutBody({ owner_sub: owner, plan: plan(), spec }).spec).toEqual({ app: 'my-site', git_url: 'https://github.com/a/b', git_ref: 'main', port: 8080 });
  });

  it('create, status with the address, builds and their log', async () => {
    expect((await backend.put(id, { owner_sub: owner, plan: plan(), spec: { ...spec, env: { KEY: 'v' } } })).state).toBe('pending');
    const builds = await backend.builds(id);
    expect(builds).toEqual([expect.objectContaining({ state: 'queued', git_ref: 'main' })]);
    expect(await backend.buildLog(id, builds[0].id)).toBe('');
    await store.startBuild(builds[0].id);
    await rentalsReady();
    expect(await backend.get(id)).toMatchObject({ state: 'running', endpoints: [{ kind: 'https', url: 'https://my-site.apps.example.test/' }] });
  });

  /** What the controller does when a build has ended. */
  async function rentalsReady(): Promise<void> {
    const build = (await store.latestBuild(id))!;
    await new Rentals(kube, settings, store).deployBuild(build, { image: `r.test/x@sha256:${'a'.repeat(64)}`, commit: 'c'.repeat(40), log: 'done' });
    kube.objects.get(pathFor('apps/v1', 'Deployment', `rental-${id}`, 'app'))!.status = { availableReplicas: 1 };
  }

  it('environment, restart, logs, suspend and resume', async () => {
    await backend.patchEnv(id, { set: { A: '1' }, unset: ['KEY'] });
    await backend.restart(id);
    expect(await backend.logs(id, 200)).toBe('');
    await backend.suspend(id);
    await backend.suspend(id);
    expect((await backend.get(id)).state).toBe('suspended');
    await expect(backend.restart(id)).rejects.toMatchObject({ code: 'suspended', terminal: true });
    expect((await backend.resume(id)).state).toMatch(/running|pending/);
  });

  it('usage with the cursor', async () => {
    await store.addUsage([{ rentalId: id, ownerSub: owner, runningSince: new Date(Date.now() - 60_000), storageBytes: 5, pods: [{ uid: 'u', cpuNs: 2e9, txBytes: 7, memoryBytes: 10 }] }]);
    const first = await backend.usage(new Date(0));
    expect(first.items).toEqual([expect.objectContaining({ rental_id: id, cpu_seconds: 2, egress_bytes: 7, storage_bytes: 5 })]);
    expect((await backend.usage(first.until)).items).toEqual([]);
  });

  it('refusals carry a readable reason', async () => {
    await expect(backend.put(randomUUID(), { owner_sub: owner, plan: plan(), spec })).rejects.toMatchObject({ status: 409, code: 'app_taken', message: expect.stringMatching(/already used/) });
    await expect(backend.get(randomUUID())).rejects.toMatchObject({ status: 404 });
    await expect(backend.export(id)).rejects.toMatchObject({ code: 'exports_unavailable' });
  });

  it('delete', async () => {
    await backend.delete(id);
    await backend.delete(id);
    expect(await backend.get(id)).toMatchObject({ state: 'deleted', endpoints: [] });
  });
});
