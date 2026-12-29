import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';

export type WakeResult = 'starting' | 'building' | 'stopped' | 'failed' | 'unknown';

const TEXT: Record<WakeResult, { status: number; title: string; text: string }> = {
  starting: { status: 503, title: 'This site is waking up', text: 'It was asleep because nobody visited it for a while. It opens by itself in a few seconds.' },
  building: { status: 503, title: 'This site is being built', text: 'It opens by itself when it is ready.' },
  stopped: { status: 503, title: 'This site is stopped', text: 'Its owner can start it again.' },
  failed: { status: 503, title: 'This site does not start', text: 'Its owner can see the reason in the log.' },
  unknown: { status: 404, title: 'There is no site here', text: 'Check the address.' },
};
const RELOADS: ReadonlySet<WakeResult> = new Set<WakeResult>(['starting', 'building']);
const CACHE_MS = 1500;
const CACHE_SIZE = 1000;
const MAX_LOOKUPS = 20;

const page = (r: WakeResult): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">${RELOADS.has(r) ? '<meta http-equiv="refresh" content="2">' : ''}<title>${TEXT[r].title}</title><style>:root{color-scheme:light dark}body{font:1.1rem/1.5 system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1.5rem}h1{font-size:1.5rem}</style></head><body><h1>${TEXT[r].title}</h1><p>${TEXT[r].text}</p></body></html>`;

/**
 * Answers for every student site that has no route of its own: asleep, still being built, stopped, or not existing. A visit to a sleeping
 * app starts it. The ingress controller sends requests from the internet here, so this listener does nothing else, reads no body and
 * uses nothing of the request but the host name.
 */
export function buildWaker(appsDomain: string, wake: (app: string) => Promise<WakeResult>, onError: (e: unknown) => void): Server {
  const cache = new Map<string, { at: number; result: WakeResult }>();
  const running = new Map<string, Promise<WakeResult>>();
  const suffix = `.${appsDomain}`;

  async function look(host: string): Promise<WakeResult | undefined> {
    const name = host.toLowerCase().replace(/:\d+$/, '');
    const app = name.endsWith(suffix) ? name.slice(0, -suffix.length) : '';
    if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(app)) return 'unknown';
    const hit = cache.get(app);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.result;
    let p = running.get(app);
    if (!p) {
      if (running.size >= MAX_LOOKUPS) return undefined;
      p = wake(app).finally(() => running.delete(app));
      running.set(app, p);
    }
    const result = await p;
    if (cache.size >= CACHE_SIZE) cache.clear();
    cache.set(app, { at: Date.now(), result });
    return result;
  }

  function answer(req: IncomingMessage, res: ServerResponse, r: WakeResult): void {
    const html = (req.headers.accept ?? '').includes('text/html');
    res.writeHead(TEXT[r].status, {
      'content-type': html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", connection: 'close', ...(RELOADS.has(r) ? { 'retry-after': '3' } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : html ? page(r) : `${TEXT[r].title}. ${TEXT[r].text}\n`);
  }

  const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 10_000, headersTimeout: 5000 }, (req, res) => {
    look(req.headers.host ?? '').then(
      (r) => (r ? answer(req, res, r) : res.writeHead(503, { 'retry-after': '3', connection: 'close' }).end()),
      (e: unknown) => { onError(e); res.writeHead(503, { 'retry-after': '5', connection: 'close' }).end(); },
    );
  });
  server.maxConnections = 500;
  return server;
}
