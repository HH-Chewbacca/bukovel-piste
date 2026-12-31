/* Bukovel piste map: map drawing, GPS and the route planner UI. Routing logic lives in router.js. */
(function () {
  'use strict';
  // The page and this script must come from the same release. If an old saved page loaded a newer script,
  // drop the offline copy and reload once from the network instead of running half-broken.
  const APP_VERSION = '12';
  const pageVersion = (document.querySelector('meta[name="app-version"]') || {}).content;
  if (pageVersion !== APP_VERSION) {
    let tried = null;
    try { tried = sessionStorage.getItem('healed'); sessionStorage.setItem('healed', '1'); } catch (e) { tried = '1'; }
    if (!tried && 'serviceWorker' in navigator && window.caches) {
      Promise.all([
        navigator.serviceWorker.getRegistrations().then(function (rs) { return Promise.all(rs.map(function (r) { return r.unregister(); })); }),
        caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k.indexOf('shell-') === 0; }).map(function (k) { return caches.delete(k); })); })
      ]).catch(function () {}).then(function () { location.reload(); });
      return;
    }
  } else { try { sessionStorage.removeItem('healed'); } catch (e) { /* ignore */ } }
  const PR = window.PisteRouter;
  const $ = function (id) { return document.getElementById(id); };

  const CENTER = [48.362, 24.400];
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
  let resort = null;            // today's lift and piste status from the resort, when we have it
  let wayState = new Map();     // way id -> 'open' | 'closed' | 'suspended'
  let closedWays = new Set();   // way ids the route planner must avoid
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

  ['areas', 'route', 'pistes', 'track', 'labels', 'savedpins', 'me', 'pins'].forEach(function (name, i) {
    map.createPane(name).style.zIndex = 410 + i * 10;
  });
  ['areas', 'route', 'track', 'labels', 'me'].forEach(function (n) { map.getPane(n).classList.add('no-touch'); });
  const hit = L.canvas({ pane: 'pistes', tolerance: 10 });
  const liftCanvas = hit; // one canvas for everything tappable: stacked canvases would block each other's taps
  const areaCanvas = L.canvas({ pane: 'areas' }), routeCanvas = L.canvas({ pane: 'route' });
  const areaLayer = L.layerGroup().addTo(map), wayLayer = L.layerGroup().addTo(map);
  const pisteLabels = L.layerGroup(), liftLabels = L.layerGroup();
  const routeLayer = L.layerGroup().addTo(map), pinLayer = L.layerGroup().addTo(map);

  const CLOSED_COLOR = '#aab3c0', SUSPENDED_COLOR = '#f59e0b';
  function wayColor(w) {
    const st = wayState.get(w.id);
    if (st === 'closed') return CLOSED_COLOR;
    if (st === 'suspended') return SUSPENDED_COLOR;
    return baseColor(w);
  }
  function baseColor(w) { return w.kind === 'lift' ? LIFT_COLOR : w.kind === 'connection' ? LINK_COLOR : (COLORS[w.diff] || LINK_COLOR); }
  function wayDescription(w) {
    const bits = [];
    if (w.kind === 'lift') { bits.push((PR.LIFT_TYPES[w.liftType] || {}).label || 'Lift'); bits.push(fmtDist(w.length)); bits.push('about ' + fmtTime(w.rideTime) + ' ride'); }
    else if (w.kind === 'connection') { bits.push('Link track'); bits.push(fmtDist(w.length)); }
    else { bits.push((DIFF_NAMES[w.diff] || 'Ungraded') + ' piste'); bits.push(fmtDist(w.length)); }
    const st = wayState.get(w.id);
    if (st === 'closed') bits.push('CLOSED today');
    else if (st === 'suspended') bits.push('SUSPENDED for now');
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
        line = L.polyline(w.coords, { pane: 'pistes', renderer: liftCanvas, color: color, weight: 3, opacity: 0.95, dashArray: wayState.get(w.id) && wayState.get(w.id) !== 'open' ? '6 7' : null });
        [w.coords[0], w.coords[w.coords.length - 1]].forEach(function (c, i) {
          L.circleMarker(c, { pane: 'pistes', renderer: liftCanvas, radius: i ? 4 : 5, color: color, weight: 2, fillColor: i ? color : '#fff', fillOpacity: 1, interactive: false }).addTo(wayLayer);
        });
      } else {
        L.polyline(w.coords, { pane: 'pistes', renderer: hit, color: '#fff', weight: 7, opacity: 0.85, interactive: false }).addTo(wayLayer);
        line = L.polyline(w.coords, { pane: 'pistes', renderer: hit, color: color, weight: w.kind === 'connection' ? 3 : 4.5, dashArray: w.kind === 'connection' ? '2 7' : (wayState.get(w.id) && wayState.get(w.id) !== 'open') ? '7 8' : null });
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
  const NAV_BTNS = '<div class="btns"><button type="button" class="alt" data-act="from">From here</button><button type="button" data-act="to">To here</button></div>';
  let lastCancel = 0;
  function openPopup(latlng, w) {
    if (Date.now() - lastCancel < 500) return; // that tap was only dismissing an unsaved pin
    popupPoint = { latlng: [latlng.lat, latlng.lng], name: w.name };
    const html = '<div class="pop"><h3>' + esc(w.name) + '</h3><p>' + esc(wayDescription(w)) + '</p>' + NAV_BTNS +
      '<div class="btns"><button type="button" class="ghost" data-act="cancel">Cancel</button></div></div>';
    L.popup({ closeButton: false, autoPanPaddingTopLeft: [10, 170] }).setLatLng(latlng).setContent(html).openOn(map);
  }
  let lastHold = 0;
  // a plain tap on the map does nothing except close whatever is open; press and hold to act on a spot

  // ---------- saved pins ----------
  let pins = store.get('pins', []);
  const savedPinLayer = L.layerGroup().addTo(map);
  function savePins() { store.set('pins', pins); drawPins(); }
  function drawPins() {
    savedPinLayer.clearLayers();
    pins.forEach(function (p) {
      L.marker(p.latlng, { pane: 'savedpins', title: p.name, icon: L.divIcon({ className: '', html: '<div class="savedpin"></div>', iconSize: [26, 34], iconAnchor: [13, 33] }) })
        .on('click', function () { openPinPopup(p); }).addTo(savedPinLayer);
    });
  }
  function openPinPopup(p) {
    popupPoint = { latlng: p.latlng, name: p.name, pinId: p.id };
    const html = '<div class="pop"><input class="pin-name" type="text" maxlength="40" aria-label="Pin name" value="' + esc(p.name) + '">' +
      NAV_BTNS + '<button type="button" class="link" data-act="del">Delete pin</button></div>';
    L.popup({ closeButton: false, offset: [0, -24], autoPanPaddingTopLeft: [10, 170] }).setLatLng(p.latlng).setContent(html).openOn(map);
  }
  drawPins();

  // press and hold the map: a marker and a dialog appear (route from / to, drop a pin, cancel); tapping anywhere else cancels
  let pendingPin = null, pendingMarker = null;
  map.on('contextmenu', function (ev) {
    if (ev.originalEvent) ev.originalEvent.preventDefault();
    lastHold = Date.now();
    map.closePopup();
    let n = pins.length + 1;
    while (pins.some(function (x) { return x.name === 'Pin ' + n; })) n++;
    const ll = [ev.latlng.lat, ev.latlng.lng];
    pendingPin = { id: Date.now(), name: 'Pin ' + n, latlng: ll };
    pendingMarker = L.marker(ll, { pane: 'savedpins', interactive: false, opacity: 0.7, icon: L.divIcon({ className: '', html: '<div class="savedpin"></div>', iconSize: [26, 34], iconAnchor: [13, 33] }) }).addTo(map);
    popupPoint = { latlng: ll, name: 'Point on map' };
    const html = '<div class="pop"><h3>Point on map</h3><p>Route from or to this spot, or keep it as a pin</p>' + NAV_BTNS +
      '<div class="btns"><button type="button" class="ghost" data-act="pin">Drop a pin</button><button type="button" class="ghost" data-act="cancel">Cancel</button></div></div>';
    L.popup({ closeButton: false, offset: [0, -24], autoPanPaddingTopLeft: [10, 170] }).setLatLng(ll).setContent(html).openOn(map);
  });
  map.on('popupclose', function () {
    if (pendingMarker) { map.removeLayer(pendingMarker); pendingMarker = null; lastCancel = Date.now(); }
    pendingPin = null;
  });

  map.on('popupopen', function (ev) {
    const el = ev.popup.getElement();
    const nameInput = el.querySelector('.pin-name');
    if (nameInput) nameInput.addEventListener('input', function () {
      if (pendingPin) { pendingPin.name = nameInput.value.trim() || 'Pin'; return; }
      const pin = pins.find(function (x) { return x.id === popupPoint.pinId; });
      if (!pin) return;
      pin.name = nameInput.value.trim() || 'Pin';
      popupPoint.name = pin.name;
      store.set('pins', pins);
      [from, to].forEach(function (e) { if (e && e.pinId === pin.id) e.name = pin.name; });
      renderPlanner();
    });
    el.querySelectorAll('.pop button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!popupPoint) return;
        const act = b.dataset.act;
        if (act === 'cancel') { map.closePopup(); return; }
        if (act === 'pin') {
          const pin = pendingPin;
          map.closePopup();
          if (pin) { pins.push(pin); savePins(); openPinPopup(pin); }
          return;
        }
        if (act === 'del') {
          pins = pins.filter(function (x) { return x.id !== popupPoint.pinId; });
          savePins(); map.closePopup();
          return;
        }
        const pt = { type: 'pt', latlng: popupPoint.latlng, name: popupPoint.name, pinId: popupPoint.pinId };
        if (act === 'from') from = pt; else to = pt;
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
    if (!to) { clearRoute(); return; }
    if (!net) { clearRoute(); toast('Piste data has not loaded yet.'); return; }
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
    const r = PR.route(net, a, b, { maxRank: maxRank, closed: closedWays });
    gps.lastRouted = gps.pos; gps.lastRouteAt = Date.now();
    if (!r.ok) {
      clearRoute();
      const who = r.reason === 'start' ? (from.type === 'gps' ? 'You are' : 'The start is') : 'The destination is';
      if (r.reason === 'none' && closedWays.size && PR.route(net, a, b, { maxRank: maxRank }).ok) {
        toast('No open route: a lift or piste you would need is closed today.');
        return;
      }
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
    pins.forEach(function (p) {
      if (q && p.name.toLowerCase().indexOf(q) < 0) return;
      shown++;
      html += '<li><button type="button" data-i="pin:' + p.id + '"><i class="sw" style="background:#f08c00;border-radius:50%"></i><span class="nm">' + esc(p.name) + '</span><span class="meta">pin</span></button></li>';
    });
    places.forEach(function (p, i) {
      if (q && p.name.toLowerCase().indexOf(q) < 0 && p.label.toLowerCase().indexOf(q) < 0) return;
      shown++;
      const cls = p.kind === 'lift' ? 'lift' : (p.diff || 'none');
      const meta = p.kind === 'lift' ? 'lift · ' + fmtDist(p.length) : (DIFF_NAMES[p.diff] || 'piste').toLowerCase() + ' · ' + fmtDist(p.length);
      html += '<li><button type="button" data-i="' + i + '"><i class="sw ' + esc(cls) + '"></i><span class="nm">' + esc(p.name) + '</span><span class="meta">' + meta + '</span></button></li>';
    });
    if (!shown && (q || !net)) html += '<li class="empty">' + (net ? 'No lift, piste or pin matches “' + esc(q) + '”.' : 'Piste data has not loaded yet.') + '</li>';
    $('pickerList').innerHTML = html;
  }
  $('pickerInput').addEventListener('input', function () { renderPicker(this.value); });
  $('pickerClose').addEventListener('click', closePicker);
  $('pickerList').addEventListener('click', function (ev) {
    const b = ev.target.closest('button'); if (!b) return;
    const which = picking, i = b.dataset.i;
    closePicker();
    if (i === 'map') { toast('Press and hold the map, then choose “' + (which === 'from' ? 'From here' : 'To here') + '”.'); return; }
    let pt;
    if (i === 'gps') pt = { type: 'gps' };
    else if (i.indexOf('pin:') === 0) {
      const pin = pins.find(function (x) { return String(x.id) === i.slice(4); });
      if (!pin) return;
      pt = { type: 'pt', latlng: pin.latlng, name: pin.name, pinId: pin.id };
    } else {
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
    trackPoint(gps.pos, p.timestamp || Date.now());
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
    if (gps.on && gps.follow) { if (track.on || (to && (from.type === 'gps' || to.type === 'gps'))) { gps.follow = false; updateGpsButton(); } else stopGps(); }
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
    applyResortStatus();
    draw();
    if (firstDraw && !gps.follow && !currentRoute) {
      const b = L.latLngBounds([]);
      net.ways.forEach(function (w) { if (w.kind !== 'area' && PR.dist(CENTER, w.coords[0]) < 5500) b.extend(w.coords); });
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


  // ---------- day tracking ----------
  // One record per calendar day: points are [lat, lon, altitude or null, unix seconds, 1 if a new stretch starts here].
  const track = { on: false, ready: false, day: null, pts: [], stats: null, last: null, refAlt: null, onLift: false, dirty: 0, viewDay: null, lines: [] };
  const trackCanvas = L.canvas({ pane: 'track' });
  const trackLayer = L.layerGroup().addTo(map);
  const pad2 = function (n) { return String(n).padStart(2, '0'); };
  function dayKey(t) { const d = new Date(t); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function emptyStats() { return { dist: 0, ski: 0, lift: 0, lifts: 0, up: 0, down: 0, maxAlt: null, minAlt: null, maxSpeed: 0, moving: 0, start: null, end: null }; }
  function saveTrack() {
    if (!track.day || !track.dirty) return;
    track.dirty = 0;
    idb('readwrite', function (s) { return s.put({ day: track.day, pts: track.pts, stats: track.stats }, 'track:' + track.day); }).catch(function () {});
  }
  async function loadDay(day) {
    try { return (await idb('readonly', function (s) { return s.get('track:' + day); })) || null; } catch (e) { return null; }
  }
  async function listDays() {
    let keys = [];
    try { keys = await idb('readonly', function (s) { return s.getAllKeys(); }); } catch (e) { /* none */ }
    const days = keys.filter(function (k) { return String(k).indexOf('track:') === 0; }).map(function (k) { return k.slice(6); });
    const today = dayKey(Date.now());
    if (days.indexOf(today) < 0) days.push(today);
    return days.sort().reverse();
  }
  async function openDay(day) { // make `day` the one being recorded into
    saveTrack();
    track.ready = false;
    const saved = await loadDay(day);
    track.day = day; track.pts = saved ? saved.pts : []; track.stats = saved ? saved.stats : emptyStats();
    track.last = null; track.refAlt = null; track.onLift = false; track.dirty = 0;
    track.ready = true;
    if (!track.viewDay || track.viewDay === day) { track.viewDay = day; drawTrack(track.pts); }
  }
  function drawTrack(pts) {
    trackLayer.clearLayers(); track.lines = [];
    pts.forEach(function (p) { extendTrackLine(p); });
  }
  function extendTrackLine(p) {
    if (p[4] || !track.lines.length) {
      track.lines.push(L.polyline([[p[0], p[1]]], { pane: 'track', renderer: trackCanvas, color: '#e0245e', weight: 3.5, opacity: 0.95, interactive: false }).addTo(trackLayer));
    } else track.lines[track.lines.length - 1].addLatLng([p[0], p[1]]);
  }
  function trackPoint(pos, t) {
    if (!track.on || !track.ready || pos.acc > 50) return;
    if (dayKey(t) !== track.day) { openDay(dayKey(t)); return; }
    const ll = [pos.lat, pos.lng], s = track.stats, last = track.last;
    const alt = pos.alt === null || pos.alt === undefined ? null : pos.alt;
    let newStretch = 0;
    if (!last || t - last.t > 120000) newStretch = 1; // first fix, or the app was closed / in a pocket for a while
    else {
      const d = PR.dist(last.ll, ll), dt = Math.max((t - last.t) / 1000, 0.2);
      if (d < 8) return;        // standing still or GPS jitter
      if (d / dt > 45) return;  // impossible jump
      // on a lift = beside a lift line and getting closer to its top station
      const near = net ? PR.locate(net, ll, 40, 'lift') : null;
      let onLift = false;
      if (near) { const top = near.way.coords[near.way.coords.length - 1]; onLift = PR.dist(ll, top) < PR.dist(last.ll, top) - 3; }
      s.dist += d;
      if (onLift) { s.lift += d; if (!track.onLift) s.lifts++; } else s.ski += d;
      track.onLift = onLift;
      if (d / dt > 0.5) s.moving += dt;
      const speed = pos.speed !== null && pos.speed !== undefined ? pos.speed : d / dt;
      if (!onLift && speed < 45 && speed > s.maxSpeed) s.maxSpeed = speed;
    }
    if (alt !== null) {
      if (s.maxAlt === null || alt > s.maxAlt) s.maxAlt = alt;
      if (s.minAlt === null || alt < s.minAlt) s.minAlt = alt;
      if (track.refAlt === null || newStretch) track.refAlt = alt;
      else { // only count climbs and drops of 6 m or more, so GPS wobble does not add up
        const da = alt - track.refAlt;
        if (da >= 6) { s.up += da; track.refAlt = alt; } else if (da <= -6) { s.down -= da; track.refAlt = alt; }
      }
    }
    if (!s.start) s.start = t;
    s.end = t;
    const p = [+ll[0].toFixed(6), +ll[1].toFixed(6), alt === null ? null : Math.round(alt), Math.round(t / 1000), newStretch];
    track.pts.push(p);
    track.last = { ll: ll, t: t };
    if (track.viewDay === track.day) extendTrackLine(p);
    if (++track.dirty >= 10) saveTrack();
    if (!$('trackPanel').hidden && $('daySelect').value === track.day) renderStats(track.stats, track.pts.length);
  }
  async function setTracking(on) {
    track.on = on; store.set('tracking', on);
    $('trackToggle').checked = on;
    $('trackBtn').querySelector('.rec-dot').hidden = !on;
    if (on) { track.viewDay = dayKey(Date.now()); await openDay(track.viewDay); startGps(false); }
    else { track.dirty = track.dirty || (track.pts.length ? 1 : 0); saveTrack(); }
  }

  const km = function (m) { return (m / 1000).toFixed(1) + ' <small>km</small>'; };
  const metres = function (m) { return m === null ? '–' : Math.round(m).toLocaleString() + ' <small>m</small>'; };
  function renderStats(s, count) {
    s = s || emptyStats();
    const h = Math.floor(s.moving / 3600), m = Math.round((s.moving % 3600) / 60);
    const cells = [
      ['Distance', km(s.dist)], ['Skied', km(s.ski)],
      ['On lifts', km(s.lift)], ['Lifts ridden', String(s.lifts)],
      ['Descent', metres(s.maxAlt === null ? null : s.down)], ['Climb', metres(s.maxAlt === null ? null : s.up)],
      ['Highest point', metres(s.maxAlt)], ['Top speed', Math.round(s.maxSpeed * 3.6) + ' <small>km/h</small>'],
      ['Time moving', (h ? h + ' <small>h</small> ' : '') + m + ' <small>min</small>'],
      ['First to last', s.start ? new Date(s.start).toTimeString().slice(0, 5) + '–' + new Date(s.end).toTimeString().slice(0, 5) : '–']
    ];
    $('statGrid').innerHTML = cells.map(function (c) { return '<div><dt>' + c[0] + '</dt><dd>' + c[1] + '</dd></div>'; }).join('');
    $('statNote').textContent = !count ? 'Nothing recorded for this day yet.'
      : s.maxAlt === null ? 'This phone is not reporting altitude, so descent, climb and highest point are blank.'
      : 'Descent and climb come from the phone\'s GPS altitude, so treat them as approximate.';
  }
  async function showDay(day) {
    if (day === track.day && track.ready) { renderStats(track.stats, track.pts.length); return track.pts; }
    const saved = await loadDay(day);
    renderStats(saved && saved.stats, saved ? saved.pts.length : 0);
    return saved ? saved.pts : [];
  }
  async function openTrackPanel() {
    saveTrack();
    const days = await listDays(), today = dayKey(Date.now());
    const want = track.viewDay && days.indexOf(track.viewDay) >= 0 ? track.viewDay : today;
    $('daySelect').innerHTML = days.map(function (d) {
      const label = d === today ? 'Today' : new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      return '<option value="' + d + '"' + (d === want ? ' selected' : '') + '>' + label + '</option>';
    }).join('');
    $('trackToggle').checked = track.on;
    $('trackPanel').hidden = false;
    showDay(want);
  }
  $('trackBtn').addEventListener('click', openTrackPanel);
  $('trackClose').addEventListener('click', function () { $('trackPanel').hidden = true; });
  $('trackToggle').addEventListener('change', async function () {
    await setTracking(this.checked);
    if (this.checked) { toast('Recording. Keep the app open on screen while you ski.'); openTrackPanel(); }
  });
  $('daySelect').addEventListener('change', function () { showDay(this.value); });
  $('trackShow').addEventListener('click', async function () {
    const day = $('daySelect').value, pts = await showDay(day);
    track.viewDay = day;
    drawTrack(pts);
    $('trackPanel').hidden = true;
    if (pts.length > 1) map.fitBounds(L.latLngBounds(pts.map(function (p) { return [p[0], p[1]]; })), { paddingTopLeft: [30, 180], paddingBottomRight: [30, 60], maxZoom: 16 });
    else toast('Nothing recorded for that day yet.');
  });
  let deleteArmed = null;
  $('trackDelete').addEventListener('click', async function () {
    const day = $('daySelect').value;
    if (deleteArmed !== day) { deleteArmed = day; this.textContent = 'Tap again to delete this day for good'; setTimeout(function () { deleteArmed = null; $('trackDelete').textContent = 'Delete this day'; }, 4000); return; }
    deleteArmed = null; this.textContent = 'Delete this day';
    try { await idb('readwrite', function (s) { return s.delete('track:' + day); }); } catch (e) { /* ignore */ }
    if (day === track.day) { track.pts = []; track.stats = emptyStats(); track.last = null; track.refAlt = null; track.dirty = 0; }
    if (track.viewDay === day) drawTrack([]);
    openTrackPanel();
  });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') saveTrack(); });
  window.addEventListener('pagehide', saveTrack);


  // ---------- resort status: which lifts and pistes are open today ----------
  const LOOKALIKE = { 'А': 'A', 'В': 'B', 'С': 'C', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'Т': 'T', 'Х': 'X' };
  function normRef(v) { // "2С" typed with a Cyrillic letter must match "2C"
    return String(v).toUpperCase().replace(/[АВСЕКМНОРТХ]/g, function (c) { return LOOKALIKE[c]; }).replace(/[^A-Z0-9]/g, '');
  }
  const STATUS_MAX_AGE = 18 * 3600 * 1000; // older than this and yesterday's closures are ignored
  function applyResortStatus() {
    wayState = new Map(); closedWays = new Set();
    if (!net || !resort || Date.now() - resort.at > STATUS_MAX_AGE) return;
    for (const w of net.ways) {
      if (w.kind !== 'lift' && w.kind !== 'piste') continue;
      const table = (w.kind === 'lift' ? resort.lifts : resort.pistes) || {};
      const raw = w.tags['piste:ref'] || w.tags.ref || w.tags.name || '';
      const states = raw.split(/[\/\s,;]+/).map(normRef).filter(Boolean).map(function (k) { return table[k]; }).filter(Boolean);
      if (!states.length) continue; // not in the resort's list: leave as normal
      const st = states.every(function (x) { return x === 'closed'; }) ? 'closed' : states.some(function (x) { return x === 'open'; }) ? 'open' : 'suspended';
      wayState.set(w.id, st);
      if (st !== 'open') closedWays.add(w.id);
    }
  }
  function useResortStatus(data) {
    if (!data || !data.at || (!data.lifts && !data.pistes)) return;
    resort = data;
    store.set('resort', data);
    applyResortStatus();
    if (net) { draw(); if (to) planChanged(false); }
    renderResortStatus();
  }
  async function loadResortStatus() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (res.ok) useResortStatus(await res.json());
    } catch (e) { /* offline: keep what we have */ }
  }
  function renderResortStatus() {
    const el = $('resortStatus');
    if (!resort || Date.now() - resort.at > STATUS_MAX_AGE) { el.hidden = true; return; }
    const count = function (t) { const v = Object.values(t || {}); return [v.filter(function (x) { return x === 'open'; }).length, v.length]; };
    const p = count(resort.pistes), l = count(resort.lifts);
    el.innerHTML = '<b>' + p[0] + ' of ' + p[1] + '</b> pistes and <b>' + l[0] + ' of ' + l[1] + '</b> lifts open' +
      '<small>From the resort at ' + new Date(resort.at).toTimeString().slice(0, 5) + '. <span class="key"></span>closed <span class="key susp"></span>suspended. Routes avoid both.</small>';
    el.hidden = false;
  }

  // ---------- weather (Open-Meteo) ----------
  const WX_URL = 'https://api.open-meteo.com/v1/forecast?latitude=48.3570,48.3712&longitude=24.4090,24.3794&elevation=900,1370' +
    '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m,snowfall' +
    '&hourly=temperature_2m,weather_code,snowfall,wind_speed_10m,visibility&forecast_hours=12&timezone=Europe%2FKyiv';
  const WX_PLACES = [['Base', 'village, about 900 m'], ['Top', 'summit lifts, about 1,370 m']];
  let wx = store.get('wx', null);
  function wxLook(code) {
    if (code === 0) return ['☀️', 'Clear'];
    if (code <= 2) return ['⛅', code === 1 ? 'Mostly clear' : 'Partly cloudy'];
    if (code === 3) return ['☁️', 'Overcast'];
    if (code === 45 || code === 48) return ['🌫️', 'Fog'];
    if (code >= 51 && code <= 57) return ['🌦️', 'Drizzle'];
    if (code >= 61 && code <= 67) return ['🌧️', code >= 66 ? 'Freezing rain' : 'Rain'];
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return ['🌨️', code === 75 || code === 86 ? 'Heavy snow' : 'Snow'];
    if (code >= 80 && code <= 82) return ['🌧️', 'Showers'];
    if (code >= 95) return ['⛈️', 'Thunderstorm'];
    return ['☁️', 'Cloudy'];
  }
  const deg = function (v) { return (v < 0 ? '−' : '') + Math.abs(Math.round(v)) + '°'; };
  const compass = function (d) { return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(d / 45) % 8]; };
  function renderWeather() {
    const chip = $('wxChip');
    if (!wx || !wx.data || !wx.data.length) { chip.hidden = true; return; }
    const age = Date.now() - wx.at, top = wx.data[wx.data.length - 1].current;
    chip.innerHTML = '<span>' + wxLook(top.weather_code)[0] + '</span>' + deg(top.temperature_2m) + ' <small>' + Math.round(top.wind_speed_10m) + ' km/h</small>';
    chip.classList.toggle('old', age > 2 * 3600 * 1000);
    chip.hidden = false;
    $('wxBody').innerHTML = wx.data.map(function (loc, i) {
      const c = loc.current, look = wxLook(c.weather_code), h = loc.hourly || { time: [] };
      const vis = h.visibility && h.visibility[0] != null ? (h.visibility[0] >= 10000 ? '10+ km' : h.visibility[0] >= 1000 ? (h.visibility[0] / 1000).toFixed(1) + ' km' : Math.round(h.visibility[0] / 10) * 10 + ' m') : '–';
      const snowNext = (h.snowfall || []).reduce(function (a, b) { return a + (b || 0); }, 0);
      const hours = h.time.map(function (t, k) {
        return '<div>' + t.slice(11, 13) + ':00<i>' + wxLook(h.weather_code[k])[0] + '</i><b>' + deg(h.temperature_2m[k]) + '</b>' +
          (h.snowfall[k] > 0 ? '<em>' + h.snowfall[k].toFixed(1) + ' cm</em>' : Math.round(h.wind_speed_10m[k]) + ' km/h') + '</div>';
      }).join('');
      return '<section class="wx-card"><h3>' + WX_PLACES[i][0] + ' <small>' + WX_PLACES[i][1] + '</small></h3>' +
        '<div class="wx-now"><span class="ic">' + look[0] + '</span><span class="t">' + deg(c.temperature_2m) + '</span><span class="d"><b>' + look[1] + '</b>Feels like ' + deg(c.apparent_temperature) + '</span></div>' +
        '<dl class="stat-grid"><div><dt>Wind</dt><dd>' + Math.round(c.wind_speed_10m) + ' <small>km/h ' + compass(c.wind_direction_10m) + '</small></dd></div>' +
        '<div><dt>Gusts</dt><dd>' + Math.round(c.wind_gusts_10m) + ' <small>km/h</small></dd></div>' +
        '<div><dt>Visibility</dt><dd>' + vis + '</dd></div>' +
        '<div><dt>Snow, next 12 h</dt><dd>' + snowNext.toFixed(snowNext >= 10 ? 0 : 1) + ' <small>cm</small></dd></div></dl>' +
        '<div class="hours">' + hours + '</div></section>';
    }).join('');
    $('wxNote').textContent = 'Updated ' + new Date(wx.at).toTimeString().slice(0, 5) + (age > 2 * 3600 * 1000 ? ' (out of date: no signal since then)' : '') + '. Forecast model data, not a reading from the mountain. Weather data by Open-Meteo.com.';
  }
  async function loadWeather(force) {
    if (!force && wx && Date.now() - wx.at < 15 * 60 * 1000) return;
    try {
      const res = await fetch(WX_URL);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const list = Array.isArray(data) ? data : [data];
      if (!list[0] || !list[0].current) throw new Error('unexpected reply');
      wx = { at: Date.now(), data: list };
      store.set('wx', wx);
    } catch (e) { if (force) toast('Could not update the weather. Check your connection.'); }
    renderWeather();
  }
  $('wxChip').addEventListener('click', function () { renderWeather(); renderResortStatus(); $('wxPanel').hidden = false; });
  $('wxClose').addEventListener('click', function () { $('wxPanel').hidden = true; });
  $('wxRefresh').addEventListener('click', function () { loadWeather(true); loadResortStatus(); });
  function refreshLive() { if (document.visibilityState === 'visible') { loadWeather(false); loadResortStatus(); } }
  document.addEventListener('visibilitychange', refreshLive);
  setInterval(refreshLive, 10 * 60 * 1000);

  resort = store.get('resort', null);
  renderWeather();
  renderPlanner();
  loadData();
  loadWeather(false);
  loadResortStatus();
  if (store.get('tracking', false)) setTracking(true);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(function () {});
  window.__app = { map: map, get net() { return net; }, get route() { return currentRoute; }, track: track, setResort: useResortStatus }; // for debugging
})();
