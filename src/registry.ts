import type { RegistrySettings } from './config.js';

const MANIFESTS = 'application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json';

/** Removes images of deleted rentals and of old builds. The registry's own garbage collection frees the disk. */
export class Registry {
  constructor(private s: RegistrySettings, private f: typeof fetch = fetch) {}

  private call(method: string, path: string): Promise<Response> {
    return this.f(`${this.s.insecure ? 'http' : 'https'}://${this.s.pushHost}/v2/${path}`, {
      method,
      headers: { accept: `application/json, ${MANIFESTS}`, authorization: `Basic ${Buffer.from(`${this.s.username}:${this.s.password}`).toString('base64')}` },
      signal: AbortSignal.timeout(10_000),
    });
  }

  /** Deletes every tag of the repository except `keep`. */
  async prune(repository: string, keep: string[] = []): Promise<void> {
    const res = await this.call('GET', `${repository}/tags/list`);
    if (res.status === 404) return;
    if (!res.ok) throw new Error(`registry: tag list answered ${res.status}`);
    const tags = ((await res.json()) as { tags?: string[] | null }).tags ?? [];
    const digest = async (tag: string): Promise<string | null> => (await this.call('HEAD', `${repository}/manifests/${tag}`)).headers.get('docker-content-digest');
    // Two builds of the same source share a digest: never delete one that a kept tag still points to.
    const kept = new Set(await Promise.all(tags.filter((t) => keep.includes(t)).map(digest)));
    for (const tag of tags.filter((t) => !keep.includes(t))) {
      const d = await digest(tag);
      const r = await this.call('DELETE', `${repository}/manifests/${d && !kept.has(d) ? d : tag}`);
      if (!r.ok && r.status !== 404) throw new Error(`registry: delete answered ${r.status}`);
    }
  }
}
