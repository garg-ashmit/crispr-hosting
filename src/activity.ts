import { fetch } from 'undici';
import type { TemplateSettings } from './config.js';
import { type Kube, type KubeObject, pathFor } from './kube/client.js';
import { type RentalRecord, LABEL, MANAGER } from './template.js';

/**
 * requests: answered so far, by rental id. Only changes matter: the counters start again when the ingress controller restarts.
 * open: rentals with an open connection right now. The request counters say nothing about a WebSocket while it is open, so without this a long game looks like silence.
 */
export interface Activity { requests: Map<string, number>; open: Set<string> }
export type VisitSource = () => Promise<Activity>;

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

/**
 * Pod addresses with an open connection from the ingress controller, from the list of its helper "connections" (deploy/traefik.yaml): one line
 * "<address as in /proc/net/tcp>:<port> <number>" each, then "end". Throws when the list is cut off.
 */
export function parseConnections(text: string): Set<string> {
  const lines = text.trim().split('\n');
  if (lines.pop() !== 'end') throw new Error('the list of open connections is not complete');
  const out = new Set<string>();
  for (const line of lines) {
    // The kernel writes an IPv4 address as one number in the byte order of the machine, also inside an IPv6 one.
    const m = /^(?:0{16}F{4}0{4})?([0-9A-F]{8}):[0-9A-F]{4} \d+$/.exec(line);
    if (m) out.add(m[1]!.match(/../g)!.reverse().map((x) => parseInt(x, 16)).join('.'));
  }
  return out;
}

interface PodObj extends KubeObject {
  spec: { containers: { ports?: { name?: string; containerPort: number }[] }[] };
  status?: { phase?: string; podIP?: string };
}

/** Asks every ingress controller pod. Throws when there is none, or when one does not answer both questions: without numbers nothing may be put to sleep. */
export function traefikVisits(kube: Kube, t: TemplateSettings): VisitSource {
  const selector = Object.entries(t.ingressPodLabels).map(([k, v]) => `${k}=${v}`).join(',');
  const get = async (url: string): Promise<string> => {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`the ingress controller answered ${res.status} at ${new URL(url).pathname}`);
    return res.text();
  };
  return async () => {
    const pods = (await kube.list<PodObj>(pathFor('v1', 'Pod', t.ingressNamespace), selector)).filter((p) => p.status?.phase === 'Running' && p.status.podIP);
    if (!pods.length) throw new Error('no running ingress controller');
    const requests = new Map<string, number>();
    const addresses = new Set<string>();
    for (const p of pods) {
      const port = (name: string, fallback: number): number => p.spec.containers.flatMap((c) => c.ports ?? []).find((x) => x.name === name)?.containerPort ?? fallback;
      const base = `http://${p.status!.podIP}`;
      for (const [id, n] of parseVisits(await get(`${base}:${port('metrics', 9100)}/metrics`), t.namespacePrefix)) requests.set(id, (requests.get(id) ?? 0) + n);
      for (const a of parseConnections(await get(`${base}:${port('connections', 9102)}/cgi-bin/list`))) addresses.add(a);
    }
    const open = new Set<string>();
    if (addresses.size) {
      for (const p of await kube.list<PodObj>(pathFor('v1', 'Pod'), `${LABEL.managedBy}=${MANAGER},${LABEL.component}=app`)) {
        if (p.status?.podIP && addresses.has(p.status.podIP)) open.add(p.metadata.labels![LABEL.rental]!);
      }
    }
    return { requests, open };
  };
}

/** Remembers when each app was last visited. In memory on purpose: after a restart every app simply counts as just visited. */
export class Idle {
  private seen = new Map<string, { visits: number; open: boolean; mark: string; at: number }>();

  /** Rentals without a visit for `idleMs`. Starting or changing an app counts as a visit, and so does every moment with an open connection. */
  idle(all: RentalRecord[], { requests, open }: Activity, idleMs: number, now: number): RentalRecord[] {
    const awake = all.filter((r) => r.desired === 'running' && !r.idle);
    const ids = new Set(awake.map((r) => r.rental_id));
    for (const id of this.seen.keys()) if (!ids.has(id)) this.seen.delete(id);
    return awake.filter((r) => {
      const n = requests.get(r.rental_id) ?? 0;
      const mark = `${r.updated_at} ${r.started_at ?? ''}`;
      const last = this.seen.get(r.rental_id);
      const isOpen = open.has(r.rental_id);
      // last.open: it closed since the last look, and the time starts when the last connection closes.
      if (!last || isOpen || last.open || last.visits !== n || last.mark !== mark) {
        this.seen.set(r.rental_id, { visits: n, open: isOpen, mark, at: now });
        return false;
      }
      return now - last.at >= idleMs;
    });
  }
}
