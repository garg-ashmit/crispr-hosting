import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';

export type WakeResult = 'waking' | 'starting' | 'building' | 'build_failed' | 'broken' | 'stopped' | 'unknown';

/** reload: seconds until the page asks again by itself. */
const TEXT: Record<WakeResult | 'busy', { status: number; reload?: number; title: string; text: string }> = {
  waking: { status: 503, reload: 2, title: 'This site is waking up', text: 'It was asleep because nobody visited it for a while. It opens by itself in a few seconds.' },
  starting: { status: 503, reload: 3, title: 'This site is starting', text: 'It opens by itself in a few seconds.' },
  building: { status: 503, reload: 5, title: 'This site is being built', text: 'It opens by itself in about a minute.' },
  build_failed: { status: 503, reload: 30, title: 'The last build failed', text: 'The owner of this site sees the reason.' },
  broken: { status: 503, reload: 30, title: 'This site does not start', text: 'The owner of this site sees the reason.' },
  stopped: { status: 503, reload: 30, title: 'This site is stopped', text: 'Its owner can start it again.' },
  busy: { status: 503, reload: 5, title: 'Please wait a moment', text: 'This page tries again by itself.' },
  unknown: { status: 404, title: 'There is no site here', text: 'Check the address.' },
};
const MOVING: ReadonlySet<string> = new Set(['waking', 'starting', 'building', 'busy']);
const CACHE_MS = 1500;
const CACHE_SIZE = 1000;
const MAX_LOOKUPS = 20;

const STYLE = `:root{color-scheme:light}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3faf8;color:#17322c;font:1.05rem/1.55 system-ui,sans-serif}
main{box-sizing:border-box;width:min(30rem,calc(100% - 2rem));padding:2.25rem 2rem;background:#fff;border:1px solid #d5ebe6;border-top:5px solid #1FAE98;border-radius:14px}
h1{margin:0 0 .5rem;font-size:1.45rem;line-height:1.25}p{margin:0;color:#46625b}
.bar{height:6px;margin-top:1.6rem;border-radius:3px;background:#d9f1ec;overflow:hidden}.bar i{display:block;width:35%;height:100%;border-radius:3px;background:#1FAE98;animation:go 1.6s ease-in-out infinite alternate}
@keyframes go{to{transform:translateX(186%)}}@media(prefers-reduced-motion:reduce){.bar i{animation:none;width:100%}}`;

const page = (r: keyof typeof TEXT): string => {
  const { title, text, reload } = TEXT[r];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">${reload ? `<meta http-equiv="refresh" content="${reload}">` : ''}<title>${title}</title><style>${STYLE}</style></head><body><main><h1>${title}</h1><p>${text}</p>${MOVING.has(r) ? '<div class="bar"><i></i></div>' : ''}</main></body></html>`;
};

/**
 * Answers for every student site that cannot answer itself: asleep, being built, starting, stopped, broken, or not existing. A visit to a sleeping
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

  function answer(req: IncomingMessage, res: ServerResponse, r: keyof typeof TEXT): void {
    const html = (req.headers.accept ?? '').includes('text/html');
    const { status, title, text, reload } = TEXT[r];
    res.writeHead(status, {
      'content-type': html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", connection: 'close', ...(reload ? { 'retry-after': String(reload) } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : html ? page(r) : `${title}. ${text}\n`);
  }

  const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 10_000, headersTimeout: 5000 }, (req, res) => {
    look(req.headers.host ?? '').then((r) => answer(req, res, r ?? 'busy'), (e: unknown) => { onError(e); answer(req, res, 'busy'); });
  });
  server.maxConnections = 500;
  return server;
}
