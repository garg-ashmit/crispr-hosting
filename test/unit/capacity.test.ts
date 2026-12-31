import { describe, expect, it } from 'vitest';
import { quantity, readCapacity, shared } from '../../src/capacity.js';
import { FakeKube } from './fake-kube.js';

/** A node with 10 GiB, 8 CPUs and 100 pods; our own services take 2 GiB and 1 CPU. */
async function machine(apps: { memory: string; cpu?: string; phase?: string }[], build = false): Promise<FakeKube> {
  const kube = new FakeKube();
  const items: any[] = [{ kind: 'Node', metadata: { name: 'n' }, status: { allocatable: { memory: '10485760Ki', cpu: '8', pods: '100' } } }];
  const pod = (name: string, labels: object, requests: object, phase = 'Running', init: object = {}) => items.push({ kind: 'Pod', metadata: { name, namespace: 'x', labels }, spec: { containers: [{ resources: { requests } }], initContainers: [{ resources: { requests: init } }, {}] }, status: { phase } });
  pod('postgres', {}, { memory: '1Gi', cpu: '1' }, 'Running', { memory: '2Gi' });
  pod('old-job', {}, { memory: '5Gi' }, 'Succeeded');
  if (build) pod('build', { 'crisper.homes/component': 'build', 'app.kubernetes.io/managed-by': 'hosting-backend' }, { memory: '1Gi', cpu: '500m' });
  apps.forEach((a, i) => pod(`app-${i}`, { 'crisper.homes/component': 'app', 'app.kubernetes.io/managed-by': 'hosting-backend' }, { memory: a.memory, cpu: a.cpu ?? '10m' }, a.phase));
  kube.list = async (path: string) => items.filter((o) => path === (o.kind === 'Node' ? '/api/v1/nodes' : '/api/v1/pods')) as any;
  return kube;
}
const builds = { maxConcurrent: 2, cpuMillicores: 2000, memoryMib: 2048 };
const ask = async (kube: FakeKube, over: object = {}) => readCapacity(kube, { maxApps: 400, apps: 1, builds, ...over });

describe('capacity', () => {
  it('counts what the plans promise, leaves room for builds, and does not change while one runs', async () => {
    const apps = [{ memory: '1Gi' }, { memory: '512Mi' }];
    expect(await ask(await machine(apps))).toEqual({ state: 'normal', used: 1536, total: 6144 }); // 10 - 2 own - 2 for builds
    expect(await ask(await machine(apps, true))).toEqual({ state: 'normal', used: 1536, total: 6144 });
    expect((await ask(await machine(apps), { builds: undefined })).total).toBe(8192);
  });

  it('is busy from 80 % and full from 95 %, by whatever runs out first', async () => {
    const mem = (...gib: number[]) => machine(gib.map((g) => ({ memory: `${g * 1024}Mi` })));
    expect((await ask(await mem(4))).state).toBe('normal');
    expect((await ask(await mem(4, 1))).state).toBe('busy');
    expect((await ask(await mem(4, 1, 1))).state).toBe('full');
    expect((await ask(await machine([{ memory: '1Gi' }, { memory: '5Gi', phase: 'Pending' }]))).state).toBe('full'); // waiting for room counts
    expect((await ask(await machine([{ memory: '1Mi', cpu: '5' }]))).state).toBe('busy'); // 6 CPUs for apps
    expect((await ask(await machine(Array.from({ length: 95 }, () => ({ memory: '1Mi' }))))).state).toBe('full'); // pods
    expect((await ask(await machine([]), { apps: 400 })).state).toBe('full'); // sleeping apps too
  });

  it('reads the ways Kubernetes writes numbers', () => {
    expect([quantity('500m'), quantity('2'), quantity('128Mi'), quantity('1k'), quantity(undefined)]).toEqual([0.5, 2, 134217728, 1000, 0]);
    expect(() => quantity('1Xi')).toThrow();
  });

  it('asks once for many callers, and again after a failure', async () => {
    let n = 0;
    let at = 0;
    const get = shared(1000, async () => { if (++n === 1) throw new Error('down'); return n; }, () => at);
    await expect(get()).rejects.toThrow('down');
    expect(await Promise.all([get(), get()])).toEqual([2, 2]);
    at = 1500;
    expect(await get()).toBe(3);
  });
});
