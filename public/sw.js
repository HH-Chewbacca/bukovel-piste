// Offline support: the app itself is cached on install; map tiles are cached as you look at them.
const VERSION = 'v2';
const SHELL = 'shell-' + VERSION, TILES = 'tiles-v1';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'router.js', 'vendor/leaflet.js', 'vendor/leaflet.css',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-180.png'];
const TILE_LIMIT = 3000;

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(SHELL).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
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
// app files: answer from cache straight away, refresh the cache in the background
async function shell(request) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(request, { ignoreSearch: true });
  const fresh = fetch(request).then(function (res) { if (res.ok) cache.put(request, res.clone()); return res; }).catch(function () { return hit; });
  return hit || fresh;
}

self.addEventListener('fetch', function (e) {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (/tile\.openstreetmap\.org$|tile\.opentopomap\.org$/.test(url.hostname)) { e.respondWith(tile(e.request)); return; }
  if (url.origin === location.origin && !url.pathname.startsWith('/api/')) e.respondWith(shell(e.request));
});
