/*
 * Respond's service worker: the app opens with no network. The build (vite.config.ts's
 * `serviceWorker` plugin) writes it to /sw.js with BUILD filled in: a version, and every file the
 * build made. They're kept (precached) when it installs, and the app is served from them first, so it
 * opens at once on a poor connection too. API calls go to the network as ever, except the site's
 * icons and manifest, which are kept as last seen. The app keeps its own data: the session and site
 * config in localStorage, activities in IndexedDB.
 *
 * A new version installs beside the old and waits: the app offers to reload into it (it posts
 * `skip-waiting`), and it takes over by itself once no page of the old one is open. It never swaps
 * files under a running page.
 *
 * Plain JavaScript with no imports, so every browser can run it as a classic worker.
 */
const BUILD = { version: 'dev', assets: [] };

const SHELL = '/index.html';
const SHELL_CACHE = `shell-${BUILD.version}`;
// The site's icons and install manifest: per hostname, as is this worker.
const SITE_CACHE = 'site';

/** How a request is answered: from the shell, as a built file, as a site file, or not by this worker (null). */
function route(url, mode) {
  if (url.origin !== self.location.origin) return null;
  if (url.pathname.startsWith('/api/')) return url.pathname === '/api/manifest.webmanifest' || url.pathname.startsWith('/api/icon/') ? 'site' : null;
  if (mode === 'navigate') return url.pathname === '/health' ? null : 'shell';
  return BUILD.assets.includes(url.pathname) ? 'asset' : null;
}

self.addEventListener('install', (event) => {
  // Fresh copies, not the HTTP cache's: index.html must be this build's.
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll([SHELL, ...BUILD.assets].map((path) => new Request(path, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name.startsWith('shell-') && name !== SHELL_CACHE) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'skip-waiting') self.skipWaiting();
});

/** From the cache, else the network. */
async function cacheFirst(cacheName, key, request) {
  return (await (await caches.open(cacheName)).match(key)) ?? fetch(request);
}

/** The kept copy at once, if there is one, while a fresh one is fetched for next time. */
async function staleWhileRevalidate(request) {
  const cache = await caches.open(SITE_CACHE);
  const kept = await cache.match(request);
  const fresh = fetch(request).then((res) => {
    if (res.ok) void cache.put(request, res.clone());
    return res;
  });
  if (!kept) return fresh;
  fresh.catch(() => {});
  return kept;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const how = route(new URL(request.url), request.mode);
  if (how === 'shell') event.respondWith(cacheFirst(SHELL_CACHE, SHELL, request));
  else if (how === 'asset') event.respondWith(cacheFirst(SHELL_CACHE, request, request));
  else if (how === 'site') event.respondWith(staleWhileRevalidate(request));
});
