import { type Kube, type KubeObject, pathFor } from './kube/client.js';
import { LABEL, MANAGER } from './template.js';

export interface Capacity {
  /** busy: the core sells no paid plans. full: it only lets people queue. */
  state: 'normal' | 'busy' | 'full';
  /** Memory in MiB: promised to the apps that are awake, and what there is for apps. */
  used: number;
  total: number;
}

const BUSY = 0.8;
const FULL = 0.95;
const MIB = 1024 ** 2;
const UNIT: Record<string, number> = { '': 1, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 1024, Mi: MIB, Gi: 1024 ** 3, Ti: 1024 ** 4 };

/** "500m", "128Mi", "2" as a number. */
export function quantity(q: string | number | undefined): number {
  const m = /^([0-9.]+)([A-Za-z]*)$/.exec(String(q ?? 0));
  const unit = m && UNIT[m[2]!];
  if (!unit) throw new Error(`unknown quantity ${q}`);
  return Number(m[1]) * unit;
}

type Requests = Record<string, string> | undefined;
interface NodeObj extends KubeObject { status?: { allocatable?: Requests } }
interface PodObj extends KubeObject {
  spec: { containers: { resources?: { requests?: Requests } }[]; initContainers?: { resources?: { requests?: Requests } }[] };
  status?: { phase?: string };
}

/** What the scheduler counts: all containers together, or the largest step before them. */
function request(p: PodObj, what: string): number {
  const of = (c: { resources?: { requests?: Requests } }): number => quantity(c.resources?.requests?.[what]);
  return Math.max(p.spec.containers.reduce((a, c) => a + of(c), 0), ...(p.spec.initContainers ?? []).map(of));
}

/**
 * How much room there is, counted like the scheduler does: by what the plans promise, not by what the apps use. The fullest of memory, CPU, pods and the number
 * of apps decides. Builds have a fixed share, so that the answer does not jump whenever somebody builds.
 */
export async function readCapacity(kube: Kube, o: { maxApps: number; apps: number; builds?: { maxConcurrent: number; cpuMillicores: number; memoryMib: number } | undefined }): Promise<Capacity> {
  const nodes = await kube.list<NodeObj>(pathFor('v1', 'Node'));
  const pods = (await kube.list<PodObj>(pathFor('v1', 'Pod'))).filter((p) => p.status?.phase !== 'Succeeded' && p.status?.phase !== 'Failed');
  const isBuild = (p: PodObj): boolean => p.metadata.labels?.[LABEL.component] === 'build';
  const isApp = (p: PodObj): boolean => p.metadata.labels?.[LABEL.managedBy] === MANAGER && p.metadata.labels[LABEL.component] === 'app';
  const apps = pods.filter(isApp);
  const own = pods.filter((p) => !isApp(p) && !isBuild(p));
  // As in builds.ts: a build asks for a quarter of its CPU and half of its memory.
  const builds = { n: o.builds?.maxConcurrent ?? 0, cpu: (o.builds?.cpuMillicores ?? 0) / 4000, memory: ((o.builds?.memoryMib ?? 0) / 2) * MIB };
  const room = (what: 'cpu' | 'memory'): { used: number; total: number } => ({
    used: apps.reduce((a, p) => a + request(p, what), 0),
    total: Math.max(0, nodes.reduce((a, n) => a + quantity(n.status?.allocatable?.[what]), 0) - own.reduce((a, p) => a + request(p, what), 0) - builds.n * builds[what]),
  });
  const memory = room('memory');
  const cpu = room('cpu');
  const places = { used: apps.length, total: Math.max(0, nodes.reduce((a, n) => a + quantity(n.status?.allocatable?.pods), 0) - own.length - builds.n) };
  const share = Math.max(...[memory, cpu, places, { used: o.apps, total: o.maxApps }].map((r) => (r.total > 0 ? r.used / r.total : 1)));
  return { state: share >= FULL ? 'full' : share >= BUSY ? 'busy' : 'normal', used: Math.round(memory.used / MIB), total: Math.round(memory.total / MIB) };
}

/** The same answer for everybody who asks within a few seconds, and only one question at a time. A failure is not kept. */
export function shared<T>(ms: number, ask: () => Promise<T>, now: () => number = Date.now): () => Promise<T> {
  let last: { at: number; value: Promise<T> } | undefined;
  return () => {
    if (!last || now() - last.at >= ms) {
      const mine = { at: now(), value: ask() };
      last = mine;
      mine.value.catch(() => { if (last === mine) last = undefined; });
    }
    return last.value;
  };
}
