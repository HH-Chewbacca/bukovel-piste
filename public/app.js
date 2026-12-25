/* Bukovel piste map: map drawing, GPS and the route planner UI. Routing logic lives in router.js. */
(function () {
  'use strict';
  const PR = window.PisteRouter;
  const $ = function (id) { return document.getElementById(id); };

  const CENTER = [48.358, 24.415];
  const BBOX = '48.30,24.30,48.42,24.50';
  const QUERY = '[out:json][timeout:60];(way["piste:type"~"^(downhill|connection)$"](' + BBOX + ');way["aerialway"](' + BBOX + '););out body geom;';
  const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
  const DATA_MAX_AGE = 24 * 3600 * 1000;
  const COLORS = { novice: '#2a9d4b', easy: '#1e6fd9', intermediate: '#d92b2b', advanced: '#16181d', expert: '#16181d', freeride: '#16181d', extreme: '#16181d' };
  const DIFF_NAMES = { novice: 'Green', easy: 'Blue', intermediate: 'Red', advanced: 'Black', expert: 'Black', freeride: 'Freeride', extreme: 'Extreme' };
  const LIFT_COLOR = '#6d28d9', LINK_COLOR = '#6b7f96';

  const store = {
    get: function (k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } }
  };
  const esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  const fmtDist = function (m) { return m >= 1000 ? (m / 1000).toFixed(1) + ' km' : Math.round(m / 10) * 10 + ' m'; };
  const fmtTime = function (s) { const m = Math.max(1, Math.round(s / 60)); return m >= 60 ? Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') : m + ' min'; };

  // ---------- state ----------
  let net = null;
  let from = { type: 'gps' };
  let to = null;
  let maxRank = store.get('maxRank', 4);
  let gps = { on: false, follow: false, watchId: null, pos: null, lastRouted: null, lastRouteAt: 0 };
  let picking = null; // 'from' | 'to'
  let currentRoute = null;

  // ---------- map ----------
  const map = L.map('map', { zoomControl: false, preferCanvas: true, minZoom: 10, maxZoom: 18 }).setView(CENTER, 13);
  map.attributionControl.setPrefix(false);
  const bases = [
    { name: 'Standard map', layer: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }) },
    { name: 'Terrain map', layer: L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxNativeZoom: 17, maxZoom: 18, attribution: '© OpenStreetMap, SRTM | OpenTopoMap (CC-BY-SA)' }) },
    { name: 'Pistes only (no background)', layer: null }
  ];
  let baseIndex = Math.min(store.get('base', 0), bases.length - 1);
  function setBase(i) {
    bases.forEach(function (b) { if (b.layer) map.removeLayer(b.layer); });
    baseIndex = i; store.set('base', i);
    if (bases[i].layer) bases[i].layer.addTo(map);
  }
  setBase(baseIndex);

  ['areas', 'route', 'pistes', 'lifts', 'labels', 'me', 'pins'].forEach(function (name, i) {
    map.createPane(name).style.zIndex = 410 + i * 10;
  });
  ['areas', 'route', 'labels', 'me'].forEach(function (n) { map.getPane(n).classList.add('no-touch'); });
  const hit = L.canvas({ pane: 'pistes', tolerance: 10 });
  const liftCanvas = hit; // one canvas for everything tappable: stacked canvases would block each other's taps
  const areaCanvas = L.canvas({ pane: 'areas' }), routeCanvas = L.canvas({ pane: 'route' });
  const areaLayer = L.layerGroup().addTo(map), wayLayer = L.layerGroup().addTo(map);
  const pisteLabels = L.layerGroup(), liftLabels = L.layerGroup();
  const routeLayer = L.layerGroup().addTo(map), pinLayer = L.layerGroup().addTo(map);

  function wayColor(w) { return w.kind === 'lift' ? LIFT_COLOR : w.kind === 'connection' ? LINK_COLOR : (COLORS[w.diff] || LINK_COLOR); }
  function wayDescription(w) {
    const bits = [];
    if (w.kind === 'lift') { bits.push((PR.LIFT_TYPES[w.liftType] || {}).label || 'Lift'); bits.push(fmtDist(w.length)); bits.push('about ' + fmtTime(w.rideTime) + ' ride'); }
    else if (w.kind === 'connection') { bits.push('Link track'); bits.push(fmtDist(w.length)); }
    else { bits.push((DIFF_NAMES[w.diff] || 'Ungraded') + ' piste'); bits.push(fmtDist(w.length)); }
    return bits.join(' · ');
  }

  function draw() {
    areaLayer.clearLayers(); wayLayer.clearLayers(); pisteLabels.clearLayers(); liftLabels.clearLayers();
    const labelled = new Set();
    for (const w of net.ways) {
      const color = wayColor(w);
      if (w.kind === 'area') {
        L.polygon(w.coords, { pane: 'areas', renderer: areaCanvas, stroke: false, fillColor: COLORS[w.diff] || LINK_COLOR, fillOpacity: 0.16, interactive: false }).addTo(areaLayer);
        continue;
      }
      let line;
      if (w.kind === 'lift') {
        line = L.polyline(w.coords, { pane: 'pistes', renderer: liftCanvas, color: color, weight: 3, opacity: 0.95 });
        [w.coords[0], w.coords[w.coords.length - 1]].forEach(function (c, i) {
          L.circleMarker(c, { pane: 'pistes', renderer: liftCanvas, radius: i ? 4 : 5, color: color, weight: 2, fillColor: i ? color : '#fff', fillOpacity: 1, interactive: false }).addTo(wayLayer);
        });
      } else {
        L.polyline(w.coords, { pane: 'pistes', renderer: hit, color: '#fff', weight: 7, opacity: 0.85, interactive: false }).addTo(wayLayer);
        line = L.polyline(w.coords, { pane: 'pistes', renderer: hit, color: color, weight: w.kind === 'connection' ? 3 : 4.5, dashArray: w.kind === 'connection' ? '2 7' : null });
      }
      line.on('click', function (ev) { L.DomEvent.stop(ev); openPopup(ev.latlng, w); });
      line.addTo(wayLayer);

      if (w.label && w.label.length <= 14) {
        // one label per piste name per ~400 m so split ways don't stack labels
        const mid = w.coords[Math.floor(w.coords.length / 2)];
        const key = w.kind + w.label + Math.round(mid[0] * 250) + ':' + Math.round(mid[1] * 170);
        if (!labelled.has(key)) {
          labelled.add(key);
          L.tooltip({ permanent: true, direction: 'center', className: 'lbl', pane: 'labels', interactive: false })
            .setLatLng(mid).setContent('<span style="background:' + color + '">' + esc(w.label) + '</span>')
            .addTo(w.kind === 'lift' ? liftLabels : pisteLabels);
        }
      }
    }
    updateLabels();
  }
  function updateLabels() {
    const z = map.getZoom();
    [[liftLabels, 14], [pisteLabels, 15]].forEach(function (p) {
      if (z >= p[1]) { if (!map.hasLayer(p[0])) map.addLayer(p[0]); } else if (map.hasLayer(p[0])) map.removeLayer(p[0]);
    });
  }
  map.on('zoomend', updateLabels);

  // ---------- popups: pick start / destination on the map ----------
  let popupPoint = null;
  function openPopup(latlng, w) {
    popupPoint = { latlng: [latlng.lat, latlng.lng], name: w ? w.name : 'Point on map' };
    const html = '<div class="pop">' + (w ? '<h3>' + esc(w.name) + '</h3><p>' + esc(wayDescription(w)) + '</p>' : '<h3>Point on map</h3><p>Route from or to this spot</p>') +
      '<div class="btns"><button type="button" class="alt" data-act="from">From here</button><button type="button" data-act="to">To here</button></div></div>';
    L.popup({ closeButton: false, autoPanPaddingTopLeft: [10, 170] }).setLatLng(latlng).setContent(html).openOn(map);
  }
  map.on('click', function (ev) { if (net) openPopup(ev.latlng, null); });
  map.on('popupopen', function (ev) {
    ev.popup.getElement().querySelectorAll('.pop button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!popupPoint) return;
        const pt = { type: 'pt', latlng: popupPoint.latlng, name: popupPoint.name };
        if (b.dataset.act === 'from') from = pt; else to = pt;
        map.closePopup();
        planChanged(true);
      });
    });
  });

  // ---------- planner ----------
  function renderPlanner() {
    $('fromVal').textContent = from.type === 'gps' ? 'My location' : from.name;
    $('toVal').textContent = to ? (to.type === 'gps' ? 'My location' : to.name) : 'Where to? Lift or piste';
    $('toVal').classList.toggle('placeholder', !to);
    document.querySelectorAll('.chip').forEach(function (c) { c.setAttribute('aria-checked', String(+c.dataset.rank === maxRank)); });
  }
  function pointOf(p) { return !p ? null : p.type === 'gps' ? (gps.pos ? [gps.pos.lat, gps.pos.lng] : null) : p.latlng; }

  function planChanged(fit) {
    renderPlanner();
    pinLayer.clearLayers();
    [[from, 'a', 'A'], [to, 'b', 'B']].forEach(function (x) {
      if (x[0] && x[0].type === 'pt') L.marker(x[0].latlng, { pane: 'pins', interactive: false, icon: L.divIcon({ className: '', html: '<div class="endpin ' + x[1] + '">' + x[2] + '</div>', iconSize: [28, 28], iconAnchor: [14, 14] }) }).addTo(pinLayer);
    });
    if (!to || !net) { clearRoute(); return; }
    if ((from.type === 'gps' || to.type === 'gps') && !gps.pos) {
      clearRoute();
      startGps(false);
      toast('Waiting for your GPS position…');
      return;
    }
    computeRoute(fit);
  }

  function computeRoute(fit) {
    const a = pointOf(from), b = pointOf(to);
    if (!a || !b || !net) return;
    const r = PR.route(net, a, b, { maxRank: maxRank });
    gps.lastRouted = gps.pos; gps.lastRouteAt = Date.now();
    if (!r.ok) {
      clearRoute();
      const who = r.reason === 'start' ? (from.type === 'gps' ? 'You are' : 'The start is') : 'The destination is';
      toast(r.reason === 'none'
        ? (maxRank < 4 ? 'No route without harder pistes. Try allowing ' + (maxRank < 2 ? 'red' : 'black') + '.' : 'No lift and piste route found between those points.')
        : who + ' more than ' + PR.SNAP_RADIUS + ' m from any mapped piste or lift.');
      return;
    }
    currentRoute = r;
    routeLayer.clearLayers();
    L.polyline(r.coords, { pane: 'route', renderer: routeCanvas, color: '#0f2a4a', weight: 17, opacity: 0.9, interactive: false }).addTo(routeLayer);
    L.polyline(r.coords, { pane: 'route', renderer: routeCanvas, color: '#ffd21f', weight: 13, opacity: 1, interactive: false }).addTo(routeLayer);
    const pistes = r.steps.filter(function (s) { return s.kind === 'piste'; });
    const hardest = pistes.reduce(function (m, s) { return Math.max(m, s.rank); }, 0);
    $('sheetSummary').innerHTML = '<b>' + fmtTime(r.time) + '</b> · ' + fmtDist(r.length) +
      '<small>' + r.lifts + (r.lifts === 1 ? ' lift' : ' lifts') + (pistes.length ? ' · hardest piste ' + (hardest <= 0 ? 'green' : hardest === 1 ? 'blue' : hardest === 2 ? 'red' : 'black') : '') + '</small>';
    $('steps').innerHTML = r.steps.filter(function (s) { return s.kind !== 'walk' || s.len >= 60; }).map(function (s) {
      const cls = s.kind === 'lift' ? 'lift' : s.kind === 'piste' ? (s.diff || 'none') : s.kind;
      const meta = s.kind === 'lift' ? fmtTime(s.time) + ' incl. queue' : fmtDist(s.len) + ' · ' + fmtTime(s.time);
      const verb = s.kind === 'lift' ? 'Take ' : s.kind === 'piste' ? 'Ski ' : s.kind === 'connection' ? 'Follow ' : '';
      return '<li><i class="sw ' + esc(cls) + '"></i><span class="nm">' + verb + esc(s.name) + '</span><span class="meta">' + meta + '</span></li>';
    }).join('') || '<li><i class="sw none"></i><span class="nm">You are already there</span><span class="meta"></span></li>';
    $('sheet').hidden = false;
    document.body.classList.add('has-sheet');
    if (fit) map.fitBounds(L.latLngBounds(r.coords), { paddingTopLeft: [30, 180], paddingBottomRight: [30, 130], maxZoom: 16 });
  }
  function clearRoute() {
    currentRoute = null;
    routeLayer.clearLayers();
    $('sheet').hidden = true;
    document.body.classList.remove('has-sheet', 'sheet-open');
    $('steps').hidden = true; $('sheetHead').setAttribute('aria-expanded', 'false');
  }

  $('sheetHead').addEventListener('click', function () {
    const open = $('steps').hidden;
    $('steps').hidden = !open;
    $('sheetHead').setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('sheet-open', open);
  });
  $('clearBtn').addEventListener('click', function () { to = null; from = { type: 'gps' }; planChanged(false); });
  $('swapBtn').addEventListener('click', function () {
    if (!to) return;
    const t = from; from = to; to = t;
    planChanged(true);
  });
  document.querySelectorAll('.chip').forEach(function (c) {
    c.addEventListener('click', function () { maxRank = +c.dataset.rank; store.set('maxRank', maxRank); planChanged(false); });
  });

  // ---------- place picker ----------
  function openPicker(which) {
    picking = which;
    $('picker').hidden = false;
    $('pickerInput').value = '';
    $('pickerInput').placeholder = which === 'from' ? 'Start: search lifts and pistes' : 'Destination: search lifts and pistes';
    renderPicker('');
    setTimeout(function () { $('pickerInput').focus(); }, 50);
  }
  function closePicker() { $('picker').hidden = true; picking = null; $('pickerInput').blur(); }
  function renderPicker(q) {
    q = q.trim().toLowerCase();
    let html = '';
    if (!q) {
      html += '<li><button type="button" data-i="gps"><i class="sw easy" style="border-radius:50%"></i><span class="nm">My location</span><span class="meta">GPS</span></button></li>' +
              '<li><button type="button" data-i="map"><i class="sw none"></i><span class="nm">Choose on the map</span><span class="meta">tap a spot</span></button></li>';
    }
    const places = net ? net.places : [];
    let shown = 0;
    places.forEach(function (p, i) {
      if (q && p.name.toLowerCase().indexOf(q) < 0 && p.label.toLowerCase().indexOf(q) < 0) return;
      shown++;
      const cls = p.kind === 'lift' ? 'lift' : (p.diff || 'none');
      const meta = p.kind === 'lift' ? 'lift · ' + fmtDist(p.length) : (DIFF_NAMES[p.diff] || 'piste').toLowerCase() + ' · ' + fmtDist(p.length);
      html += '<li><button type="button" data-i="' + i + '"><i class="sw ' + esc(cls) + '"></i><span class="nm">' + esc(p.name) + '</span><span class="meta">' + meta + '</span></button></li>';
    });
    if (!shown && (q || !net)) html += '<li class="empty">' + (net ? 'No lift or piste matches “' + esc(q) + '”.' : 'Piste data has not loaded yet.') + '</li>';
    $('pickerList').innerHTML = html;
  }
  $('pickerInput').addEventListener('input', function () { renderPicker(this.value); });
  $('pickerClose').addEventListener('click', closePicker);
  $('pickerList').addEventListener('click', function (ev) {
    const b = ev.target.closest('button'); if (!b) return;
    const which = picking, i = b.dataset.i;
    closePicker();
    if (i === 'map') { toast('Tap the map, then choose “' + (which === 'from' ? 'From here' : 'To here') + '”.'); return; }
    let pt;
    if (i === 'gps') pt = { type: 'gps' };
    else {
      const p = net.places[+i];
      // a lift means its bottom station; a piste means its top as a destination, or wherever you join it as a start
      pt = { type: 'pt', latlng: p.start, name: (p.kind === 'lift' ? '' : which === 'to' ? 'Top of ' : '') + p.name };
    }
    if (which === 'from') from = pt; else to = pt;
    if (from.type === 'gps' && to && to.type === 'gps') { if (which === 'from') to = null; else from = { type: 'pt', latlng: CENTER, name: 'Resort centre' }; }
    planChanged(true);
  });
  $('fromBtn').addEventListener('click', function () { openPicker('from'); });
  $('toBtn').addEventListener('click', function () { openPicker('to'); });

  // ---------- GPS ----------
  let meDot = null, meAcc = null, wakeLock = null;
  function startGps(follow) {
    if (!('geolocation' in navigator)) { toast('This device does not offer location.'); return; }
    gps.follow = follow || gps.follow;
    if (gps.on) { if (follow && gps.pos) map.setView([gps.pos.lat, gps.pos.lng], Math.max(map.getZoom(), 15)); updateGpsButton(); return; }
    gps.on = true;
    updateGpsButton();
    gps.watchId = navigator.geolocation.watchPosition(onPosition, onGpsError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
    if (navigator.wakeLock) navigator.wakeLock.request('screen').then(function (l) { wakeLock = l; }).catch(function () {});
  }
  function stopGps() {
    if (gps.watchId !== null) navigator.geolocation.clearWatch(gps.watchId);
    gps = { on: false, follow: false, watchId: null, pos: null, lastRouted: null, lastRouteAt: 0 };
    if (meDot) { map.removeLayer(meDot); map.removeLayer(meAcc); meDot = meAcc = null; }
    if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
    $('status').hidden = true;
    updateGpsButton();
  }
  function updateGpsButton() {
    const b = $('gpsBtn');
    b.setAttribute('aria-pressed', String(gps.on && gps.follow));
    b.classList.toggle('waiting', gps.on && !gps.pos);
    b.setAttribute('aria-label', gps.on ? (gps.follow ? 'Stop showing my location' : 'Centre on my location') : 'Show my location');
  }
  function onPosition(p) {
    const first = !gps.pos;
    if (first) $('toast').hidden = true;
    gps.pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, alt: p.coords.altitude, speed: p.coords.speed };
    const ll = [gps.pos.lat, gps.pos.lng];
    if (!meDot) {
      meAcc = L.circle(ll, { pane: 'me', radius: gps.pos.acc, stroke: false, fillColor: '#1e6fd9', fillOpacity: 0.15, interactive: false }).addTo(map);
      meDot = L.circleMarker(ll, { pane: 'me', radius: 9, color: '#fff', weight: 3, fillColor: '#1e6fd9', fillOpacity: 1, interactive: false }).addTo(map);
    } else { meDot.setLatLng(ll); meAcc.setLatLng(ll).setRadius(gps.pos.acc); }
    if (gps.follow) map.setView(ll, first ? Math.max(map.getZoom(), 15) : map.getZoom(), { animate: !first });
    updateGpsButton();
    updateStatus();
    // re-plan as you move when the route starts or ends at "my location"
    if (to && (from.type === 'gps' || to.type === 'gps')) {
      const moved = gps.lastRouted ? PR.dist([gps.lastRouted.lat, gps.lastRouted.lng], ll) : Infinity;
      if (first || !currentRoute || (moved > 40 && Date.now() - gps.lastRouteAt > 5000)) computeRoute(first);
    }
  }
  function onGpsError(err) {
    if (err.code === 1) { stopGps(); toast('Location is blocked. Allow location for this site in your phone settings.'); }
    else if (!gps.pos) toast('Still looking for a GPS fix…');
  }
  function updateStatus() {
    if (!gps.pos) return;
    const bits = [];
    if (net) {
      const here = PR.locate(net, [gps.pos.lat, gps.pos.lng], Math.max(60, Math.min(gps.pos.acc, 150)));
      if (here) bits.push('On ' + here.way.name);
      else if (PR.dist(CENTER, [gps.pos.lat, gps.pos.lng]) > 15000) bits.push('You are ' + Math.round(PR.dist(CENTER, [gps.pos.lat, gps.pos.lng]) / 1000) + ' km from Bukovel');
      else bits.push('Off piste');
    }
    if (gps.pos.alt !== null && gps.pos.alt !== undefined) bits.push(Math.round(gps.pos.alt).toLocaleString() + ' m');
    if (gps.pos.speed !== null && gps.pos.speed > 1) bits.push(Math.round(gps.pos.speed * 3.6) + ' km/h');
    $('status').textContent = bits.join(' · ');
    $('status').hidden = !bits.length;
  }
  $('gpsBtn').addEventListener('click', function () {
    if (gps.on && gps.follow) { if (to && (from.type === 'gps' || to.type === 'gps')) { gps.follow = false; updateGpsButton(); } else stopGps(); }
    else startGps(true);
  });
  map.on('dragstart', function () { if (gps.follow) { gps.follow = false; updateGpsButton(); } });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && gps.on && navigator.wakeLock) navigator.wakeLock.request('screen').then(function (l) { wakeLock = l; }).catch(function () {});
  });

  $('layerBtn').addEventListener('click', function () { setBase((baseIndex + 1) % bases.length); toast(bases[baseIndex].name); });

  // ---------- toast ----------
  let toastTimer = null;
  function toast(msg, action, fn) {
    const t = $('toast');
    t.textContent = msg;
    if (action) { const b = document.createElement('button'); b.type = 'button'; b.textContent = action; b.onclick = function () { t.hidden = true; fn(); }; t.appendChild(b); }
    t.hidden = false;
    clearTimeout(toastTimer);
    if (!action) toastTimer = setTimeout(function () { t.hidden = true; }, 4500);
  }

  // ---------- data: saved copy first, then refresh ----------
  function idb(mode, fn) {
    return new Promise(function (resolve, reject) {
      const open = indexedDB.open('bukovel', 1);
      open.onupgradeneeded = function () { open.result.createObjectStore('kv'); };
      open.onerror = function () { reject(open.error); };
      open.onsuccess = function () {
        const tx = open.result.transaction('kv', mode), req = fn(tx.objectStore('kv'));
        tx.oncomplete = function () { resolve(req && req.result); };
        tx.onerror = function () { reject(tx.error); };
      };
    });
  }
  function useData(osm) {
    const built = PR.buildNetwork(osm);
    if (!built.ways.length) throw new Error('No pistes in the data');
    const firstDraw = !net;
    net = built;
    draw();
    if (firstDraw && !gps.follow && !currentRoute) {
      const b = L.latLngBounds([]);
      net.ways.forEach(function (w) { if (w.kind !== 'area') b.extend(w.coords); });
      if (b.isValid()) map.fitBounds(b, { paddingTopLeft: [10, 170], paddingBottomRight: [10, 40], animate: false });
    }
    updateStatus();
    if (to) planChanged(false);
  }
  async function fetchData() {
    const sources = [function () { return fetch('/api/osm'); }].concat(OVERPASS.map(function (u) {
      return function () { return fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(QUERY) }); };
    }));
    let lastErr;
    for (const get of sources) {
      try {
        const res = await get();
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (data && data.elements && data.elements.length) return data;
        throw new Error('empty');
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('no data');
  }
  async function loadData() {
    let saved = null;
    try { saved = await idb('readonly', function (s) { return s.get('osm'); }); } catch (e) { /* no storage */ }
    if (saved && saved.data) { try { useData(saved.data); } catch (e) { saved = null; } }
    if (saved && Date.now() - saved.at < DATA_MAX_AGE) return;
    if (!saved) toast('Loading Bukovel pistes and lifts…');
    try {
      const data = await fetchData();
      useData(data);
      if (!saved) toast(net.places.length + ' lifts and pistes loaded. Saved on this phone for offline use.');
      idb('readwrite', function (s) { return s.put({ at: Date.now(), data: data }, 'osm'); }).catch(function () {});
    } catch (e) {
      if (!saved) toast('Could not load the piste data. Check your connection.', 'Retry', loadData);
    }
  }

  renderPlanner();
  loadData();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(function () {});
  window.__app = { map: map, get net() { return net; }, get route() { return currentRoute; } }; // for debugging
})();
