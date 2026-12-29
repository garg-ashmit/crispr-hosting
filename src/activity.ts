import { fetch } from 'undici';
import type { TemplateSettings } from './config.js';
import { type Kube, type KubeObject, pathFor } from './kube/client.js';
import type { RentalRecord } from './template.js';

/** Requests answered so far, by rental id. Only changes matter: the counters start again when the ingress controller restarts. */
export type VisitSource = () => Promise<Map<string, number>>;

/** Adds up traefik_service_requests_total by rental. Its service names look like rental-<uuid>-app-http@kubernetes. */
export function parseVisits(text: string, namespacePrefix: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split('\n')) {
    const m = /^traefik_service_requests_total\{(.*)\} (\S+)/.exec(line);
    const service = m && /(?:^|,)service="([^"]+)"/.exec(m[1]!)?.[1];
    if (!service?.startsWith(namespacePrefix)) continue;
    const id = service.slice(namespacePrefix.length, namespacePrefix.length + 36);
    out.set(id, (out.get(id) ?? 0) + Number(m![2]));
  }
  return out;
}

interface PodObj extends KubeObject {
  spec: { containers: { ports?: { name?: string; containerPort: number }[] }[] };
  status?: { phase?: string; podIP?: string };
}

/** Reads the metrics of every ingress controller pod. Throws when there is none: without numbers nothing may be put to sleep. */
export function traefikVisits(kube: Kube, t: TemplateSettings): VisitSource {
  const selector = Object.entries(t.ingressPodLabels).map(([k, v]) => `${k}=${v}`).join(',');
  return async () => {
    const pods = (await kube.list<PodObj>(pathFor('v1', 'Pod', t.ingressNamespace), selector)).filter((p) => p.status?.phase === 'Running' && p.status.podIP);
    if (!pods.length) throw new Error('no running ingress controller');
    const total = new Map<string, number>();
    for (const p of pods) {
      const port = p.spec.containers.flatMap((c) => c.ports ?? []).find((x) => x.name === 'metrics')?.containerPort ?? 9100;
      const res = await fetch(`http://${p.status!.podIP}:${port}/metrics`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`ingress metrics answered ${res.status}`);
      for (const [id, n] of parseVisits(await res.text(), t.namespacePrefix)) total.set(id, (total.get(id) ?? 0) + n);
    }
    return total;
  };
}

/** Remembers when each app was last visited. In memory on purpose: after a restart every app simply counts as just visited. */
export class Idle {
  private seen = new Map<string, { visits: number; mark: string; at: number }>();

  /** Rentals without a visit for `idleMs`. Starting or changing an app counts as a visit. */
  idle(all: RentalRecord[], visits: Map<string, number>, idleMs: number, now: number): RentalRecord[] {
    const awake = all.filter((r) => r.desired === 'running' && !r.idle);
    const ids = new Set(awake.map((r) => r.rental_id));
    for (const id of this.seen.keys()) if (!ids.has(id)) this.seen.delete(id);
    return awake.filter((r) => {
      const n = visits.get(r.rental_id) ?? 0;
      const mark = `${r.updated_at} ${r.started_at ?? ''}`;
      const last = this.seen.get(r.rental_id);
      if (!last || last.visits !== n || last.mark !== mark) {
        this.seen.set(r.rental_id, { visits: n, mark, at: now });
        return false;
      }
      return now - last.at >= idleMs;
    });
  }
}
