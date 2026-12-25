# Bukovel Piste Map

Unofficial piste map for Bukovel (Ukraine) with live GPS and lift/piste route planning. Installable on a phone and usable offline once it has loaded.

- `public/` is the whole app: plain HTML, CSS and JavaScript, no build step. Leaflet is vendored in `public/vendor`.
- `public/router.js` builds the lift and piste network from OpenStreetMap data and finds routes. `npm test` runs its tests.
- `src/worker.js` is the Cloudflare Worker: it serves `public/` and `/api/osm`, which fetches pistes and lifts from OpenStreetMap (Overpass) and caches them for 12 hours.
- `wrangler.jsonc` is the Cloudflare config. Pushing to `main` deploys.

Piste and lift data © OpenStreetMap contributors (ODbL). Lift and piste open/closed status is not included.
