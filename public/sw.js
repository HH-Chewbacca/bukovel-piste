// Offline support: the app itself is cached on install; map tiles are cached as you look at them.
const VERSION = 'v12';
const SHELL = 'shell-' + VERSION, TILES = 'tiles-v1';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'router.js', 'vendor/leaflet.js', 'vendor/leaflet.css',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-180.png'];
const TILE_LIMIT = 3000;

self.addEventListener('install', function (e) {
  // cache: 'reload' so the saved copy is never a stale one from the browser's own HTTP cache
  e.waitUntil(caches.open(SHELL).then(function (c) { return c.addAll(FILES.map(function (f) { return new Request(f, { cache: 'reload' }); })); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== SHELL && k !== TILES; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

async function trim(cache) {
  const keys = await cache.keys();
  if (keys.length > TILE_LIMIT) await Promise.all(keys.slice(0, keys.length - TILE_LIMIT + 300).map(function (k) { return cache.delete(k); }));
}
async function tile(request) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok || res.type === 'opaque') { cache.put(request, res.clone()); if (Math.random() < 0.02) trim(cache); }
  return res;
}
// app files: always try the network first so every file comes from the same release
// (mixing an old page with a new script breaks the app); fall back to the saved copy when offline or slow
async function shell(request) {
  const cache = await caches.open(SHELL);
  try {
    // fetch by URL: re-using a page-navigation request with options throws, which silently sent every page load to the saved copy
    const res = await fetch(request.url, { cache: 'no-cache', signal: AbortSignal.timeout(4000) });
    if (res.ok) cache.put(request, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', function (e) {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (/tile\.openstreetmap\.org$|tile\.opentopomap\.org$/.test(url.hostname)) { e.respondWith(tile(e.request)); return; }
  if (url.origin === location.origin && !url.pathname.startsWith('/api/')) e.respondWith(shell(e.request));
});
