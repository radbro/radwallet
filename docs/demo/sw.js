// RADWALLET service worker — offline shell cache only.
// It caches the app's own files and NOTHING else; RPC requests are never
// intercepted, logged, or cached. (grep this file: there is no fetch to any
// third party. that is the telemetry policy, enforced by absence.)
//
// Update policy. The page and the shell files are NETWORK-FIRST, so a fix
// published to the host reaches an installed app on its next load; the cached
// copy is only the offline fallback. Files under ./assets/ are content-hashed
// by the build, so they are CACHE-FIRST. Only a plain 200 from our own origin
// is ever stored: never an error page, a redirect or an opaque response.
// The cache name is stamped at build time from the version and the emitted
// file names, so every new build installs a new worker and drops the old cache.
const CACHE = 'radwallet-0.10.1-9bf4884b82a5';
const PREFIX = 'radwallet-';
const SHELL = ['./', './index.html', './manifest.webmanifest'];
const ASSETS = new URL('./assets/', location.href).pathname;
const INDEX = new URL('./index.html', location.href).href;

// same-origin, status 200, not redirected, type 'basic' — nothing else is stored
const cacheable = (res) =>
  !!res && res.status === 200 && res.type === 'basic' && !res.redirected;

async function remember(request, res) {
  try {
    const cache = await caches.open(CACHE);
    await cache.put(request, res);
  } catch (err) {
    // a full disk or a Vary: * header must never break the page
  }
}

async function precache() {
  const cache = await caches.open(CACHE);
  for (const path of SHELL) {
    const href = new URL(path, location.href).href;
    const res = await fetch(new Request(href, { cache: 'reload' }));
    if (!cacheable(res)) throw new Error('shell file not cacheable: ' + path);
    await cache.put(href, res);
  }
}

async function networkFirst(e) {
  const request = e.request;
  try {
    const res = await fetch(request, { cache: 'no-cache' });
    if (cacheable(res)) e.waitUntil(remember(request, res.clone()));
    return res;
  } catch (err) {
    const cache = await caches.open(CACHE);
    const hit = (await cache.match(request)) ||
      (request.mode === 'navigate' ? await cache.match(INDEX) : undefined);
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(e) {
  const request = e.request;
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (cacheable(res)) e.waitUntil(remember(request, res.clone()));
  return res;
}

self.addEventListener('install', (e) => {
  e.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      // only our own older caches: the origin may be shared with other apps
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE && k.startsWith(PREFIX)).map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const request = e.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return; // never touch cross-origin (RPC etc.)
  const hashedAsset = request.mode !== 'navigate' && url.pathname.startsWith(ASSETS);
  e.respondWith(hashedAsset ? cacheFirst(e) : networkFirst(e));
});
