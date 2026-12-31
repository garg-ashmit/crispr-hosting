import { type Kube, type KubeObject, objectPath, pathFor } from '../../src/kube/client.js';

/** In-memory Kubernetes: objects by REST path. apply replaces spec-like fields and keeps status, like server-side apply. */
export class FakeKube implements Kube {
  objects = new Map<string, KubeObject>();
  calls: string[] = [];
  down = false;
  /** [part of the path, log text] */
  logs: [string, string][] = [];

  async get<T>(path: string): Promise<T | undefined> {
    return this.objects.get(path) as T | undefined;
  }

  async list<T>(path: string, labelSelector?: string): Promise<T[]> {
    const wanted = (labelSelector ?? '').split(',').filter(Boolean).map((p) => p.split('='));
    return [...this.objects.entries()]
      .filter(([k]) => k.startsWith(`${path}/`) && !k.slice(path.length + 1).includes('/'))
      .map(([, o]) => o)
      .filter((o) => wanted.every(([k, v]) => o.metadata.labels?.[k!] === v)) as T[];
  }

  async apply(obj: KubeObject): Promise<void> {
    const path = objectPath(obj);
    this.calls.push(`apply ${obj.kind}/${obj.metadata.name}`);
    if (obj.metadata.namespace && !this.objects.has(pathFor('v1', 'Namespace', undefined, obj.metadata.namespace))) throw new Error(`namespace ${obj.metadata.namespace} not found`);
    const prev = this.objects.get(path);
    const next = structuredClone({ ...obj, ...(prev?.status ? { status: prev.status } : {}) });
    // Kubernetes counts the changes, so that a status can say which one it is about (observedGeneration).
    if (obj.kind === 'Deployment') next.metadata.generation = Number(prev?.metadata.generation ?? 0) + (JSON.stringify(prev?.spec) === JSON.stringify(obj.spec) ? 0 : 1);
    this.objects.set(path, next);
  }

  async create(obj: KubeObject): Promise<boolean> {
    const path = objectPath(obj);
    this.calls.push(`create ${obj.kind}/${obj.metadata.name}`);
    if (this.objects.has(path)) return false;
    this.objects.set(path, structuredClone(obj));
    return true;
  }

  async replace(obj: KubeObject): Promise<void> {
    this.calls.push(`replace ${obj.kind}/${obj.metadata.name}`);
    this.objects.set(objectPath(obj), structuredClone(obj));
  }

  async patch<T>(path: string, body: unknown, dryRun = false): Promise<T> {
    const next = merge(this.objects.get(path)!, body) as KubeObject;
    if (!dryRun) this.objects.set(path, next);
    return next as T;
  }

  async text(path: string): Promise<string | undefined> {
    this.calls.push(`text ${path}`);
    return this.logs.find(([match]) => path.includes(match))?.[1];
  }

  async delete(path: string): Promise<void> {
    this.calls.push(`delete ${path}`);
    const obj = this.objects.get(path);
    this.objects.delete(path);
    if (obj?.kind === 'Namespace') {
      const prefix = `/namespaces/${obj.metadata.name}/`;
      for (const k of [...this.objects.keys()]) if (k.includes(prefix)) this.objects.delete(k);
    }
  }

  async ping(): Promise<void> {
    if (this.down) throw new Error('api server unreachable');
  }

  find(kind: string, namespace: string | undefined, name: string): KubeObject | undefined {
    for (const o of this.objects.values()) if (o.kind === kind && o.metadata.name === name && o.metadata.namespace === namespace) return o;
    return undefined;
  }
}

/** JSON merge patch (RFC 7386). */
function merge(target: unknown, patch: unknown): unknown {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> = { ...(target as object) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = merge(out[k], v);
  }
  return out;
}
