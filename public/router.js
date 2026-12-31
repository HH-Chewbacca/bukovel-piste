/* Piste network + route planner. Pure logic, no DOM: used by the app and by the tests. */
(function (root) {
  'use strict';

  const DIFF_RANK = { novice: 0, easy: 1, intermediate: 2, advanced: 3, expert: 4, freeride: 4, extreme: 4 };
  const PISTE_SPEED = { novice: 3.5, easy: 5, intermediate: 6, advanced: 5, expert: 4, freeride: 4, extreme: 4 }; // m/s, cruising with pauses
  const LIFT_TYPES = {
    cable_car: { speed: 6, label: 'Cable car', twoWay: true },
    gondola: { speed: 5, label: 'Gondola', twoWay: true },
    mixed_lift: { speed: 5, label: 'Gondola / chair', twoWay: true },
    chair_lift: { speed: 2.5, label: 'Chairlift' },
    drag_lift: { speed: 2.5, label: 'Drag lift' },
    't-bar': { speed: 2.5, label: 'T-bar' },
    'j-bar': { speed: 2.5, label: 'J-bar' },
    platter: { speed: 2.5, label: 'Button lift' },
    rope_tow: { speed: 1.5, label: 'Rope tow' },
    magic_carpet: { speed: 0.7, label: 'Magic carpet' }
  };
  const LIFT_WAIT = 240;        // seconds: queue + boarding
  const LIFT_LINK_RADIUS = 130; // metres between a lift station and a piste that count as "connected"
  const PISTE_LINK_RADIUS = 35; // metres between a piste end and another piste
  const SNAP_RADIUS = 250;      // metres from a tapped / GPS point to the network

  const R = 6371000, RAD = Math.PI / 180;
  function dist(a, b) {
    const dLat = (b[0] - a[0]) * RAD, dLon = (b[1] - a[1]) * RAD;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  // distance from point p to segment ab, metres (flat approximation, fine at resort scale)
  function distToSegment(p, a, b) {
    const kx = Math.cos(p[0] * RAD) * R * RAD, ky = R * RAD;
    const px = (p[1] - a[1]) * kx, py = (p[0] - a[0]) * ky;
    const bx = (b[1] - a[1]) * kx, by = (b[0] - a[0]) * ky;
    const l2 = bx * bx + by * by;
    let t = l2 ? (px * bx + py * by) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - t * bx, py - t * by);
  }

  function parseDuration(v) {
    if (!v) return 0;
    const s = String(v).trim().replace(',', '.'); // some lifts are tagged "5,5"
    if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s) * 60;
    const m = s.match(/^(\d+):(\d+)(?::(\d+))?$/);
    if (!m) return 0;
    return m[3] !== undefined ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (+m[1]) * 60 + (+m[2]);
  }

  function labelOf(tags, kind) {
    const ref = tags['piste:ref'] || tags.ref || '';
    const name = tags['piste:name'] || tags['name:en'] || tags.name || '';
    if (kind === 'lift') {
      const t = (LIFT_TYPES[tags.aerialway] || {}).label || 'Lift';
      if (ref && name && name.indexOf(ref) < 0) return { short: ref, full: t + ' ' + ref + ' ' + name };
      if (ref || name) return { short: ref || name, full: t + ' ' + (ref || name) };
      return { short: '', full: t };
    }
    if (ref && name && name.indexOf(ref) < 0) return { short: ref, full: ref + ' ' + name };
    return { short: ref || name, full: ref || name };
  }

  /** Turn an Overpass "out body geom" response into drawable ways and a routing graph. */
  function buildNetwork(osm) {
    const ways = [];
    const nodes = new Map(); // id -> [lat, lon]
    const adj = new Map();   // id -> [{to, cost, len, way, kind, rank}]

    function addEdge(from, to, e) {
      let list = adj.get(from);
      if (!list) adj.set(from, (list = []));
      list.push(Object.assign({ to: to }, e));
      if (!adj.has(to)) adj.set(to, []);
    }

    for (const el of (osm && osm.elements) || []) {
      if (el.type !== 'way' || !el.tags || !el.geometry || !el.nodes || el.nodes.length < 2) continue;
      const t = el.tags;
      if (t.access === 'no' || t.access === 'private') continue;
      const closed = el.nodes[0] === el.nodes[el.nodes.length - 1];
      let kind = null;
      if (t.aerialway && LIFT_TYPES[t.aerialway]) kind = 'lift';
      else if (t['piste:type'] === 'downhill') kind = (t.area === 'yes' || closed) ? 'area' : 'piste';
      else if (t['piste:type'] === 'connection') kind = closed ? null : 'connection';
      if (!kind) continue;

      const coords = el.geometry.map(function (g) { return [g.lat, g.lon]; });
      let length = 0;
      for (let i = 1; i < coords.length; i++) length += dist(coords[i - 1], coords[i]);
      const diff = t['piste:difficulty'] || '';
      const lab = labelOf(t, kind);
      const way = {
        id: el.id, kind: kind, tags: t, coords: coords, nodeIds: el.nodes, length: length,
        diff: diff, rank: diff in DIFF_RANK ? DIFF_RANK[diff] : 2,
        label: lab.short, name: lab.full || (kind === 'connection' ? 'Link' : kind === 'lift' ? 'Lift' : 'Piste'),
        liftType: kind === 'lift' ? t.aerialway : ''
      };
      ways.push(way);
      if (kind === 'area') continue;

      if (kind === 'lift') {
        const lt = LIFT_TYPES[t.aerialway];
        const a = el.nodes[0], b = el.nodes[el.nodes.length - 1];
        nodes.set(a, coords[0]); nodes.set(b, coords[coords.length - 1]);
        const speed = t['aerialway:detachable'] === 'yes' && lt.speed < 5 ? 5 : lt.speed;
        const ride = parseDuration(t['aerialway:duration'] || t.duration) || length / speed;
        way.rideTime = ride;
        const e = { cost: ride + LIFT_WAIT, len: length, way: way, kind: 'lift', rank: 0 };
        addEdge(a, b, Object.assign({ path: coords }, e));
        const twoWay = t.oneway === 'no' || (lt.twoWay && t.oneway !== 'yes');
        if (twoWay) addEdge(b, a, Object.assign({ path: coords.slice().reverse() }, e));
        continue;
      }

      const speed = kind === 'connection' ? 3 : (PISTE_SPEED[diff] || 5);
      const twoWay = kind === 'connection' ? t.oneway !== 'yes' : (t.oneway === 'no' || t['piste:oneway'] === 'no');
      for (let i = 0; i < coords.length; i++) {
        nodes.set(el.nodes[i], coords[i]);
        if (!i) continue;
        const d = dist(coords[i - 1], coords[i]);
        const e = { cost: d / speed, len: d, way: way, kind: kind, rank: kind === 'connection' ? 0 : way.rank };
        addEdge(el.nodes[i - 1], el.nodes[i], e);
        if (twoWay) addEdge(el.nodes[i], el.nodes[i - 1], e);
      }
    }

    // --- Join things that sit next to each other on the ground but share no OSM node ---
    const CELL = 0.0015; // ~165 m of latitude; grid for neighbour lookups
    const grid = new Map();
    const wayOfNode = new Map(); // node id -> Set of piste/connection way ids
    for (const w of ways) {
      if (w.kind !== 'piste' && w.kind !== 'connection') continue;
      for (let i = 0; i < w.nodeIds.length; i++) {
        const id = w.nodeIds[i];
        let s = wayOfNode.get(id);
        if (!s) {
          wayOfNode.set(id, (s = new Set()));
          const c = w.coords[i], key = Math.floor(c[0] / CELL) + ':' + Math.floor(c[1] / CELL);
          let cell = grid.get(key);
          if (!cell) grid.set(key, (cell = []));
          cell.push(id);
        }
        s.add(w.id);
      }
    }
    function near(p, radius) { // piste nodes within radius, nearest first
      const out = [], gx = Math.floor(p[0] / CELL), gy = Math.floor(p[1] / CELL);
      for (let x = gx - 1; x <= gx + 1; x++) for (let y = gy - 2; y <= gy + 2; y++) {
        const cell = grid.get(x + ':' + y);
        if (!cell) continue;
        for (const id of cell) { const d = dist(p, nodes.get(id)); if (d <= radius) out.push({ id: id, d: d }); }
      }
      return out.sort(function (a, b) { return a.d - b.d; });
    }
    function link(a, b, d, pace, fixed) {
      if (a === b) return;
      const e = { cost: d / pace + fixed, len: d, way: null, kind: 'walk', rank: 0 };
      addEdge(a, b, e); addEdge(b, a, e);
    }
    function linkToNearestPerWay(id, radius, pace, fixed, skipWays) {
      const seen = new Set();
      for (const n of near(nodes.get(id), radius)) {
        if (n.id === id) continue;
        let fresh = false;
        for (const wid of wayOfNode.get(n.id)) {
          if (skipWays && skipWays.has(wid)) { fresh = false; break; }
          if (!seen.has(wid)) fresh = true;
        }
        if (!fresh) continue;
        for (const wid of wayOfNode.get(n.id)) seen.add(wid);
        link(id, n.id, n.d, pace, fixed);
      }
    }
    const liftEnds = [];
    for (const w of ways) {
      if (w.kind === 'lift') {
        liftEnds.push(w.nodeIds[0], w.nodeIds[w.nodeIds.length - 1]);
      } else if (w.kind === 'piste' || w.kind === 'connection') {
        for (const id of [w.nodeIds[0], w.nodeIds[w.nodeIds.length - 1]]) {
          linkToNearestPerWay(id, PISTE_LINK_RADIUS, 1.5, 5, wayOfNode.get(id));
        }
      }
    }
    for (let i = 0; i < liftEnds.length; i++) {
      linkToNearestPerWay(liftEnds[i], LIFT_LINK_RADIUS, 1, 20, null);
      for (let j = i + 1; j < liftEnds.length; j++) { // lift-to-lift transfers
        const d = dist(nodes.get(liftEnds[i]), nodes.get(liftEnds[j]));
        if (d <= LIFT_LINK_RADIUS) link(liftEnds[i], liftEnds[j], d, 1, 20);
      }
    }

    // --- Named places for the search list ---
    const groups = new Map();
    for (const w of ways) {
      if ((w.kind !== 'piste' && w.kind !== 'lift') || !w.label) continue;
      const key = w.kind + '|' + w.name;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { kind: w.kind, name: w.name, label: w.label, ways: [], length: 0, rank: 0, liftType: w.liftType }));
      g.ways.push(w); g.length += w.length; g.rank = Math.max(g.rank, w.rank);
    }
    const places = [];
    for (const g of groups.values()) {
      const ends = new Set(g.ways.map(function (w) { return w.nodeIds[w.nodeIds.length - 1]; }));
      const starts = new Set(g.ways.map(function (w) { return w.nodeIds[0]; }));
      const top = g.ways.find(function (w) { return !ends.has(w.nodeIds[0]); }) || g.ways[0];
      const bottom = g.ways.find(function (w) { return !starts.has(w.nodeIds[w.nodeIds.length - 1]); }) || g.ways[g.ways.length - 1];
      places.push({
        kind: g.kind, name: g.name, label: g.label, rank: g.rank, length: g.length, liftType: g.liftType,
        diff: g.ways[0].diff,
        // "go to this piste" means its top; "go to this lift" means where you get on
        start: top.coords[0],
        end: bottom.coords[bottom.coords.length - 1]
      });
    }
    places.sort(function (a, b) {
      return a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.kind === 'lift' ? -1 : 1;
    });

    return { ways: ways, nodes: nodes, adj: adj, places: places };
  }

  /** Network nodes near a point: [{id, d}] nearest first. */
  function snap(net, p, radius, limit) {
    const out = [];
    for (const [id, c] of net.nodes) {
      if (Math.abs(c[0] - p[0]) > 0.01 || Math.abs(c[1] - p[1]) > 0.015) continue;
      const d = dist(p, c);
      if (d <= (radius || SNAP_RADIUS)) out.push({ id: id, d: d });
    }
    out.sort(function (a, b) { return a.d - b.d; });
    return out.slice(0, limit || 4);
  }

  /** Nearest piste / lift to a point, for "you are on ...". */
  function locate(net, p, maxDist, kind) {
    let best = null, bestD = maxDist || 60;
    for (const w of net.ways) {
      if (w.kind === 'area' || (kind && w.kind !== kind)) continue;
      for (let i = 1; i < w.coords.length; i++) {
        const a = w.coords[i - 1];
        if (Math.abs(a[0] - p[0]) > 0.02 || Math.abs(a[1] - p[1]) > 0.03) continue;
        const d = distToSegment(p, a, w.coords[i]);
        if (d < bestD) { bestD = d; best = w; }
      }
    }
    return best ? { way: best, d: bestD } : null;
  }

  function Heap() { this.a = []; }
  Heap.prototype.push = function (k, v) {
    const a = this.a; a.push([k, v]);
    let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; const t = a[p]; a[p] = a[i]; a[i] = t; i = p; }
  };
  Heap.prototype.pop = function () {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        const t = a[m]; a[m] = a[i]; a[i] = t; i = m;
      }
    }
    return top;
  };

  /**
   * Fastest route between two [lat, lon] points.
   * opts.maxRank: hardest piste allowed (1 blue, 2 red, 4 black).
   * Returns {ok, time, length, steps, coords, lifts} or {ok:false, reason}.
   */
  function route(net, from, to, opts) {
    const maxRank = opts && opts.maxRank != null ? opts.maxRank : 4;
    const closed = opts && opts.closed && opts.closed.size ? opts.closed : null; // Set of way ids shut today
    const starts = snap(net, from), ends = snap(net, to);
    if (!starts.length) return { ok: false, reason: 'start' };
    if (!ends.length) return { ok: false, reason: 'end' };
    const endCost = new Map(ends.map(function (e) { return [e.id, e.d / 1.2]; }));

    const best = new Map(), prev = new Map(), heap = new Heap();
    for (const s of starts) { best.set(s.id, s.d / 1.2); heap.push(s.d / 1.2, s.id); }
    let goal = null, goalCost = Infinity;
    while (heap.a.length) {
      const top = heap.pop(), d = top[0], u = top[1];
      if (d > best.get(u)) continue;
      if (d >= goalCost) break;
      if (endCost.has(u) && d + endCost.get(u) < goalCost) { goalCost = d + endCost.get(u); goal = u; }
      for (const e of net.adj.get(u) || []) {
        if (e.rank > maxRank) continue;
        if (closed && e.way && closed.has(e.way.id)) continue;
        const nd = d + e.cost;
        if (nd < (best.has(e.to) ? best.get(e.to) : Infinity)) { best.set(e.to, nd); prev.set(e.to, { from: u, e: e }); heap.push(nd, e.to); }
      }
    }
    if (goal === null) return { ok: false, reason: 'none' };

    const edges = [];
    for (let n = goal; prev.has(n); n = prev.get(n).from) edges.push(prev.get(n));
    edges.reverse();

    const steps = [], coords = [];
    function pushCoord(c) { const l = coords[coords.length - 1]; if (!l || l[0] !== c[0] || l[1] !== c[1]) coords.push(c); }
    let startNode = edges.length ? edges[0].from : goal;
    pushCoord(from); pushCoord(net.nodes.get(startNode));
    for (const p of edges) {
      const e = p.e;
      const pts = e.path || [net.nodes.get(p.from), net.nodes.get(e.to)];
      const key = e.kind + '|' + (e.way ? e.way.name : '');
      let s = steps[steps.length - 1];
      if (!s || s.key !== key) {
        s = { key: key, kind: e.kind, name: e.way ? e.way.name : 'Walk / skate', label: e.way ? e.way.label : '',
              diff: e.way ? e.way.diff : '', rank: e.rank, liftType: e.way ? e.way.liftType : '', len: 0, time: 0, coords: [] };
        steps.push(s);
      }
      s.len += e.len; s.time += e.cost; s.rank = Math.max(s.rank, e.rank);
      for (const c of pts) { s.coords.push(c); pushCoord(c); }
    }
    pushCoord(to);
    let length = 0, lifts = 0;
    for (const s of steps) { length += s.len; if (s.kind === 'lift') lifts++; }
    return { ok: true, time: goalCost, length: length, lifts: lifts, steps: steps, coords: coords };
  }

  const api = {
    buildNetwork: buildNetwork, route: route, snap: snap, locate: locate, dist: dist,
    DIFF_RANK: DIFF_RANK, LIFT_TYPES: LIFT_TYPES, SNAP_RADIUS: SNAP_RADIUS
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PisteRouter = api;
})(typeof self !== 'undefined' ? self : this);
