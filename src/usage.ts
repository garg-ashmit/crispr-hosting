import { readFileSync } from 'node:fs';
import { Agent, fetch } from 'undici';
import type { KubeSettings, TemplateSettings, UsageSettings } from './config.js';
import { type HttpKube, type Kube, type KubeObject, pathFor } from './kube/client.js';
import type { Reading } from './store.js';
import { type RentalRecord, LABEL, NAME, namespaceName, shouldRun } from './template.js';

export interface PodStats {
  podRef: { name: string; namespace: string; uid: string };
  /** usageNanoCores: right now, averaged by the kubelet over some seconds. */
  cpu?: { usageCoreNanoSeconds?: number; usageNanoCores?: number };
  memory?: { workingSetBytes?: number };
  volume?: { usedBytes?: number; pvcRef?: { name: string } }[];
  network?: { txBytes?: number; interfaces?: { name: string; txBytes?: number }[] };
}

/** Pod statistics of all nodes. */
export type StatsSource = () => Promise<PodStats[]>;

/**
 * Asks each kubelet directly. That needs only the "nodes/stats" permission; going through the API server would need "nodes/proxy",
 * which also allows running commands in any pod.
 */
export function kubeletStats(kube: HttpKube, k: KubeSettings, u: UsageSettings): StatsSource {
  const dispatcher = new Agent({ connect: k.caFile ? { ca: readFileSync(k.caFile) } : {} });
  return async () => {
    const nodes = await kube.list<KubeObject & { status?: { addresses?: { type: string; address: string }[] } }>(pathFor('v1', 'Node'));
    const all = await Promise.all(nodes.map(async (n) => {
      const ip = n.status?.addresses?.find((a) => a.type === 'InternalIP')?.address;
      if (!ip) return [];
      const res = await fetch(`https://${ip.includes(':') ? `[${ip}]` : ip}:${u.kubeletPort}/stats/summary`, { dispatcher, headers: { authorization: `Bearer ${kube.token() ?? ''}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`kubelet of ${n.metadata.name} answered ${res.status}`);
      return ((await res.json()) as { pods?: PodStats[] }).pods ?? [];
    }));
    return all.flat();
  };
}

interface PodObj extends KubeObject {
  status?: { conditions?: { type: string; status: string; lastTransitionTime?: string }[] };
}

export async function readUsage(kube: Kube, stats: StatsSource, t: TemplateSettings, rentals: RentalRecord[]): Promise<Reading[]> {
  const byNamespace = new Map<string, PodStats[]>();
  for (const p of await stats()) byNamespace.set(p.podRef.namespace, [...(byNamespace.get(p.podRef.namespace) ?? []), p]);
  return Promise.all(rentals.map(async (r) => {
    const ns = namespaceName(t, r.rental_id);
    const pods = await kube.list<PodObj>(pathFor('v1', 'Pod', ns), `${LABEL.component}=app`);
    const ready = pods.flatMap((p) => p.status?.conditions ?? []).find((c) => c.type === 'Ready' && c.status === 'True' && c.lastTransitionTime);
    const used = (byNamespace.get(ns) ?? []).flatMap((p) => p.volume ?? []).find((v) => v.pvcRef?.name === NAME.data)?.usedBytes;
    return {
      rentalId: r.rental_id,
      ownerSub: r.owner_sub,
      runningSince: ready ? new Date(ready.lastTransitionTime!) : undefined,
      // The space is reserved for the student whether it is full or not, and also while suspended.
      storageBytes: r.plan.storage_gib * 1024 ** 3,
      ...(used === undefined ? {} : { usedBytes: used }),
      pods: (byNamespace.get(ns) ?? []).map((p) => ({
        uid: p.podRef.uid,
        cpuNs: p.cpu?.usageCoreNanoSeconds ?? 0,
        memoryBytes: p.memory?.workingSetBytes ?? 0,
        txBytes: p.network?.txBytes ?? p.network?.interfaces?.reduce((a, i) => a + (i.txBytes ?? 0), 0) ?? 0,
      })),
    };
  }));
}

/** Both null: the app does not run, or it started a moment ago and there are no numbers yet. */
export interface LiveUsage { state: 'running' | 'paused'; cpu_percent: number | null; memory_percent: number | null }

/** What the app uses now, in percent of its plan. The numbers are those of the whole pod, so the sandbox around the app counts too. */
export function liveUsage(t: TemplateSettings, r: RentalRecord, stats: PodStats[]): LiveUsage {
  if (!shouldRun(r)) return { state: 'paused', cpu_percent: null, memory_percent: null };
  const pods = stats.filter((p) => p.podRef.namespace === namespaceName(t, r.rental_id) && p.podRef.name.startsWith(`${NAME.app}-`));
  const percent = (of: (p: PodStats) => number | undefined, plan: number): number | null => {
    const known = pods.map(of).filter((x) => x !== undefined);
    return known.length ? Math.min(100, Math.round((known.reduce((a, b) => a + b, 0) / plan) * 100)) : null;
  };
  return { state: 'running', cpu_percent: percent((p) => p.cpu?.usageNanoCores, r.plan.cpu_millicores * 1e6), memory_percent: percent((p) => p.memory?.workingSetBytes, r.plan.memory_mib * 1024 ** 2) };
}
