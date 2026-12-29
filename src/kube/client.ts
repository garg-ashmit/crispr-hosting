import { readFileSync } from 'node:fs';
import { Agent, fetch } from 'undici';
import type { KubeSettings } from '../config.js';

export interface KubeObject {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string>; [k: string]: unknown };
  [k: string]: unknown;
}

/**
 * The few Kubernetes calls this backend makes. Writes are server-side apply, so every call is safe to repeat.
 * Tests use an in-memory fake (test/unit/fake-kube.ts).
 */
export interface Kube {
  /** undefined when the object does not exist. */
  get<T = KubeObject>(path: string): Promise<T | undefined>;
  list<T = KubeObject>(path: string, labelSelector?: string): Promise<T[]>;
  /** Server-side apply: create or update the fields this backend owns. */
  apply(obj: KubeObject): Promise<void>;
  /** Plain create. false when the object already exists (used for atomic claims). */
  create(obj: KubeObject): Promise<boolean>;
  /** Overwrites the whole object (keys that are no longer there disappear), creating it when missing. Needs no read permission. */
  replace(obj: KubeObject): Promise<void>;
  /** JSON merge patch: null removes a field. dryRun returns the result without storing it. */
  patch<T = KubeObject>(path: string, body: unknown, dryRun?: boolean): Promise<T>;
  /** Plain text (pod logs). undefined when there is nothing to read. */
  text(path: string): Promise<string | undefined>;
  /** No error when the object is already gone. */
  delete(path: string): Promise<void>;
  /** Cheap call for /readyz. */
  ping(): Promise<void>;
}

export class KubeError extends Error {
  constructor(public status: number, public reason: string, message: string) {
    super(message);
  }
}

const FIELD_MANAGER = 'hosting-backend';

const CORE = new Set(['Namespace', 'ResourceQuota', 'LimitRange', 'ServiceAccount', 'Secret', 'Service', 'PersistentVolumeClaim', 'ConfigMap', 'Pod', 'Node']);
const PLURAL: Record<string, string> = {
  Namespace: 'namespaces', ResourceQuota: 'resourcequotas', LimitRange: 'limitranges', ServiceAccount: 'serviceaccounts', Secret: 'secrets',
  Service: 'services', PersistentVolumeClaim: 'persistentvolumeclaims', ConfigMap: 'configmaps', Pod: 'pods',
  Node: 'nodes', Job: 'jobs', Deployment: 'deployments', NetworkPolicy: 'networkpolicies', Ingress: 'ingresses',
};

/** REST path of a kind, optionally of one object. */
export function pathFor(apiVersion: string, kind: string, namespace?: string, name?: string): string {
  const plural = PLURAL[kind];
  if (!plural) throw new Error(`unsupported kind ${kind}`);
  const base = CORE.has(kind) ? `/api/${apiVersion}` : `/apis/${apiVersion}`;
  const ns = namespace ? `/namespaces/${encodeURIComponent(namespace)}` : '';
  return `${base}${ns}/${plural}${name ? `/${encodeURIComponent(name)}` : ''}`;
}

export const objectPath = (o: KubeObject): string => pathFor(o.apiVersion, o.kind, o.metadata.namespace, o.metadata.name);

export class HttpKube implements Kube {
  private dispatcher: Agent;
  private cachedToken?: { value: string; at: number };

  constructor(private s: KubeSettings) {
    this.dispatcher = new Agent({ connect: s.caFile ? { ca: readFileSync(s.caFile) } : {}, connections: 16 });
  }

  /** Projected service account tokens rotate: re-read the file every minute. */
  token(): string | undefined {
    if (this.s.token) return this.s.token;
    if (!this.s.tokenFile) return undefined;
    if (!this.cachedToken || Date.now() - this.cachedToken.at > 60_000) {
      this.cachedToken = { value: readFileSync(this.s.tokenFile, 'utf8').trim(), at: Date.now() };
    }
    return this.cachedToken.value;
  }

  private async raw(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<{ status: number; text: string }> {
    const token = this.token();
    const res = await fetch(this.s.apiUrl + path, {
      method,
      dispatcher: this.dispatcher,
      headers: { accept: 'application/json', ...(body ? { 'content-type': contentType } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status, text: await res.text() };
  }

  private async call(method: string, path: string, body?: unknown, contentType?: string): Promise<{ status: number; json: unknown }> {
    const { status, text } = await this.raw(method, path, body, contentType);
    try {
      return { status, json: text ? (JSON.parse(text) as unknown) : undefined };
    } catch {
      return { status: status < 300 ? 502 : status, json: { message: 'the API server did not answer with JSON' } };
    }
  }

  private fail(status: number, json: unknown, what: string): never {
    const s = json as { reason?: string; message?: string } | undefined;
    throw new KubeError(status, s?.reason ?? 'Unknown', `${what}: ${status} ${s?.message ?? ''}`.trim());
  }

  async get<T>(path: string): Promise<T | undefined> {
    const r = await this.call('GET', path);
    if (r.status === 404) return undefined;
    if (r.status >= 300) this.fail(r.status, r.json, `GET ${path}`);
    return r.json as T;
  }

  async list<T>(path: string, labelSelector?: string): Promise<T[]> {
    const q = labelSelector ? `?labelSelector=${encodeURIComponent(labelSelector)}` : '';
    const r = await this.call('GET', path + q);
    if (r.status >= 300) this.fail(r.status, r.json, `LIST ${path}`);
    return (r.json as { items: T[] }).items;
  }

  async apply(obj: KubeObject): Promise<void> {
    // JSON is valid YAML, so the apply-patch content type takes it as is. force: this backend owns these fields.
    const r = await this.call('PATCH', `${objectPath(obj)}?fieldManager=${FIELD_MANAGER}&force=true`, obj, 'application/apply-patch+yaml');
    if (r.status >= 300) this.fail(r.status, r.json, `APPLY ${obj.kind} ${obj.metadata.namespace ?? ''}/${obj.metadata.name}`);
  }

  async create(obj: KubeObject): Promise<boolean> {
    const path = pathFor(obj.apiVersion, obj.kind, obj.metadata.namespace);
    const r = await this.call('POST', `${path}?fieldManager=${FIELD_MANAGER}`, obj);
    if (r.status === 409) return false;
    if (r.status >= 300) this.fail(r.status, r.json, `CREATE ${obj.kind} ${obj.metadata.name}`);
    return true;
  }

  async replace(obj: KubeObject): Promise<void> {
    const r = await this.call('PUT', `${objectPath(obj)}?fieldManager=${FIELD_MANAGER}`, obj);
    if (r.status === 404 && (await this.create(obj))) return;
    if (r.status >= 300) this.fail(r.status, r.json, `REPLACE ${obj.kind} ${obj.metadata.namespace ?? ''}/${obj.metadata.name}`);
  }

  async patch<T>(path: string, body: unknown, dryRun = false): Promise<T> {
    const r = await this.call('PATCH', `${path}?fieldManager=${FIELD_MANAGER}${dryRun ? '&dryRun=All' : ''}`, body, 'application/merge-patch+json');
    if (r.status >= 300) this.fail(r.status, r.json, `PATCH ${path}`);
    return r.json as T;
  }

  async text(path: string): Promise<string | undefined> {
    const r = await this.raw('GET', path);
    // 400: the container has not started yet, so there is no log.
    if (r.status === 404 || r.status === 400) return undefined;
    if (r.status >= 300) this.fail(r.status, undefined, `GET ${path}`);
    return r.text;
  }

  async delete(path: string): Promise<void> {
    const r = await this.call('DELETE', path, { kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: 'Background' });
    if (r.status === 404) return;
    if (r.status >= 300) this.fail(r.status, r.json, `DELETE ${path}`);
  }

  async ping(): Promise<void> {
    const r = await this.call('GET', '/version');
    if (r.status >= 300) this.fail(r.status, r.json, 'GET /version');
  }
}
