// Serves the static app from ./public and one endpoint, /api/osm, which fetches
// Bukovel's pistes and lifts from OpenStreetMap (Overpass) and caches the answer
// so phones on the mountain are not each hammering the public Overpass servers.
const BBOX = '48.30,24.30,48.42,24.50';
const QUERY = `[out:json][timeout:60];(way["piste:type"~"^(downhill|connection)$"](${BBOX});way["aerialway"](${BBOX}););out body geom;`;
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];
const MAX_AGE = 12 * 3600;

async function osm(request, ctx) {
  const cacheKey = new Request(new URL('/api/osm', request.url).toString());
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  let lastError = 'no endpoint tried';
  for (const endpoint of ENDPOINTS) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'bukovel-piste-map (Cloudflare Worker)' },
        body: 'data=' + encodeURIComponent(QUERY),
        signal: AbortSignal.timeout(45000)
      });
      if (!res.ok) { lastError = endpoint + ' answered ' + res.status; continue; }
      const text = await res.text();
      const data = JSON.parse(text);
      if (!data.elements || !data.elements.length) { lastError = endpoint + ' returned no data'; continue; }
      const out = new Response(text, {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + MAX_AGE }
      });
      ctx.waitUntil(cache.put(cacheKey, out.clone()));
      return out;
    } catch (err) {
      lastError = endpoint + ': ' + (err && err.message || err);
    }
  }
  return new Response(JSON.stringify({ error: lastError }), { status: 502, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/osm') return osm(request, ctx);
    return env.ASSETS.fetch(request);
  }
};
