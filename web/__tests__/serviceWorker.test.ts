/** The service worker (src/sw.js), run in a sandbox with fake caches and network, and its build step. */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { builtServiceWorker, SW_BUILD_LINE } from '../vite.config';

const ORIGIN = 'https://crt.example.org';
const SOURCE = readFileSync(new URL('../src/sw.js', import.meta.url), 'utf8');
const ASSETS = ['index-abc.js', 'index-abc.js.br', 'index-abc.js.gz', 'ops-def.js', 'index-ghi.css'];

/** The worker as built with ASSETS, its caches, what it fetched, and a way to send it events. */
function worker(online = true) {
  const caches = new Map<string, Map<string, Response>>();
  const fetched: string[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const keyOf = (r: Request | string) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).pathname;
  const cacheStorage = {
    async open(name: string) {
      const cache = caches.get(name) ?? new Map<string, Response>();
      caches.set(name, cache);
      return {
        async match(r: Request | string) {
          return cache.get(keyOf(r))?.clone();
        },
        async put(r: Request | string, res: Response) {
          cache.set(keyOf(r), res);
        },
        async addAll(rs: Request[]) {
          for (const r of rs) cache.set(keyOf(r), await fakeFetch(r));
        },
      };
    },
    async keys() {
      return [...caches.keys()];
    },
    async delete(name: string) {
      return caches.delete(name);
    },
  };
  const fakeFetch = async (r: Request | string) => {
    const path = keyOf(r);
    fetched.push(path);
    if (!online) throw new TypeError('Failed to fetch');
    return new Response(`network ${path}`);
  };
  let skipped = false;
  let claimed = false;
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    skipWaiting: () => (skipped = true),
    clients: { claim: async () => (claimed = true) },
  };
  // In a worker, a relative URL is the worker's origin's.
  class WorkerRequest extends Request {
    constructor(input: string, init?: RequestInit) {
      super(new URL(input, ORIGIN), init);
    }
  }
  runInNewContext(builtServiceWorker(SOURCE, '<html>v1</html>', ASSETS), { self, caches: cacheStorage, fetch: fakeFetch, Request: WorkerRequest, Response, URL, console });

  /** Waits for what an event handed to waitUntil or respondWith. */
  const dispatch = async (type: string, event: Record<string, unknown> = {}) => {
    let pending: Promise<unknown> | undefined;
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (pending = p), respondWith: (p: Promise<unknown>) => (pending = p) });
    return pending;
  };
  /** A GET as the browser makes it: undefined when the worker leaves it to the network. */
  const get = async (path: string, mode = 'cors') => {
    const res = (await dispatch('fetch', { request: { method: 'GET', url: new URL(path, ORIGIN).href, mode } })) as Response | undefined;
    return res && (await res.text());
  };
  return {
    caches,
    fetched,
    dispatch,
    get,
    goOffline: () => (online = false),
    skipped: () => skipped,
    claimed: () => claimed,
  };
}

describe('the service worker', () => {
  it("keeps the shell and every built file, not the compressed copies", async () => {
    const sw = worker();
    await sw.dispatch('install');
    const [name] = sw.caches.keys();
    expect(name).toMatch(/^shell-[0-9a-f]{16}$/);
    expect([...sw.caches.get(name!)!.keys()].sort()).toEqual(['/assets/index-abc.js', '/assets/index-ghi.css', '/assets/ops-def.js', '/index.html']);
  });

  it('opens the app offline: any page is the shell, and built files come from the cache', async () => {
    const sw = worker();
    await sw.dispatch('install');
    sw.goOffline();
    sw.fetched.length = 0;
    expect(await sw.get('/mission/a1', 'navigate')).toBe('network /index.html');
    expect(await sw.get('/assets/ops-def.js')).toBe('network /assets/ops-def.js');
    expect(sw.fetched).toEqual([]);
  });

  it('leaves the API, sign-in and the WebSocket to the network', async () => {
    const sw = worker();
    await sw.dispatch('install');
    for (const [path, mode] of [
      ['/api/auth/login?then=%2F', 'navigate'],
      ['/api/auth/callback?code=c', 'navigate'],
      ['/api/bootstrap', 'cors'],
      ['/api/activities', 'cors'],
      ['/api/sync', 'websocket'],
      ['/health', 'navigate'],
      ['/assets/unknown-zzz.js', 'cors'],
      ['https://accounts.google.com/x', 'navigate'],
    ])
      expect(await sw.get(path!, mode)).toBeUndefined();
  });

  it("keeps the site's icons and manifest as last seen, fetching fresh ones for next time", async () => {
    const sw = worker();
    expect(await sw.get('/api/icon/192.png')).toBe('network /api/icon/192.png');
    await Promise.resolve();
    sw.goOffline();
    expect(await sw.get('/api/icon/192.png')).toBe('network /api/icon/192.png');
    expect(await sw.get('/api/manifest.webmanifest').catch((e: Error) => e.message)).toBe('Failed to fetch');
  });

  it("drops an old version's files once it takes over, and waits to be told before then", async () => {
    const sw = worker();
    sw.caches.set('shell-0000000000000000', new Map());
    sw.caches.set('site', new Map());
    await sw.dispatch('install');
    await sw.dispatch('message', { data: { type: 'something-else' } });
    expect(sw.skipped()).toBe(false);
    await sw.dispatch('message', { data: { type: 'skip-waiting' } });
    expect(sw.skipped()).toBe(true);
    await sw.dispatch('activate');
    expect([...sw.caches.keys()].filter((n) => n.startsWith('shell-'))).toHaveLength(1);
    expect(sw.caches.has('site')).toBe(true);
    expect(sw.claimed()).toBe(true);
  });
});

describe('the service worker build', () => {
  it('versions it by the build, so a new build is a new worker', () => {
    const version = (html: string, assets: string[]) => /"version":"([0-9a-f]+)"/.exec(builtServiceWorker(SOURCE, html, assets))![1];
    expect(version('<html>v1</html>', ASSETS)).toBe(version('<html>v1</html>', [...ASSETS].reverse()));
    expect(version('<html>v1</html>', ASSETS)).not.toBe(version('<html>v2</html>', ASSETS));
    expect(SOURCE).toContain(SW_BUILD_LINE);
    expect(() => builtServiceWorker('const x = 1;', '', [])).toThrow(/sw.js has no line/);
  });
});
