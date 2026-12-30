import { readFileSync } from 'node:fs';
import { Agent, fetch } from 'undici';
import type { KubeSettings, TemplateSettings, UsageSettings } from './config.js';
import { type HttpKube, type Kube, type KubeObject, pathFor } from './kube/client.js';
import type { Reading } from './store.js';
import { type RentalRecord, LABEL, NAME, namespaceName } from './template.js';

export interface PodStats {
  podRef: { name: string; namespace: string; uid: string };
  cpu?: { usageCoreNanoSeconds?: number };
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
