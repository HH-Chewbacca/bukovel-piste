// Run with: node test/router.test.js
const assert = require('assert');
const R = require('../public/router.js');

let nid = 100;
function way(id, tags, pts, ids) {
  return { type: 'way', id, tags, nodes: ids || pts.map(() => nid++), geometry: pts.map(([lat, lon]) => ({ lat, lon })) };
}
// Valley at 48.3600, summit at 48.3700 (about 1.1 km north). 0.0004 deg lat is about 45 m.
const osm = { elements: [
  way(1, { aerialway: 'chair_lift', ref: 'R1' }, [[48.3600, 24.4000], [48.3650, 24.4000], [48.3700, 24.4000]]),
  // blue piste, long way round, ends 45 m from the lift's bottom station
  way(2, { 'piste:type': 'downhill', 'piste:difficulty': 'easy', ref: '1A' },
    [[48.3704, 24.4003], [48.3680, 24.4060], [48.3640, 24.4060], [48.3604, 24.4003]]),
  // black piste, straight down, shares its first node with the blue
  way(3, { 'piste:type': 'downhill', 'piste:difficulty': 'advanced', ref: '1B' },
    [[48.3704, 24.4003], [48.3650, 24.4010], [48.3603, 24.4005]], [nid - 4, nid++, nid++]),
  way(4, { 'piste:type': 'downhill', 'piste:difficulty': 'easy', area: 'yes' },
    [[48.36, 24.41], [48.361, 24.41], [48.361, 24.411], [48.36, 24.41]]),
  way(5, { 'piste:type': 'nordic', name: 'XC loop' }, [[48.36, 24.42], [48.361, 24.42]]),
  way(6, { aerialway: 'gondola', name: 'Far', 'aerialway:duration': '10' }, [[48.3300, 24.4500], [48.3400, 24.4500]])
] };

const net = R.buildNetwork(osm);
assert.strictEqual(net.ways.length, 5, 'nordic way is ignored');
assert.deepStrictEqual(net.places.map(p => p.name), ['Chairlift R1', 'Gondola Far', '1A', '1B']);

const valley = [48.3601, 24.4001], summit = [48.3703, 24.4002];

// Up: must take the lift, never ski uphill
let r = R.route(net, valley, summit);
assert.ok(r.ok);
assert.deepStrictEqual(r.steps.filter(s => s.kind !== 'walk').map(s => s.name), ['Chairlift R1']);
assert.strictEqual(r.lifts, 1);

// Down, any difficulty: the black is quicker
r = R.route(net, summit, valley);
assert.deepStrictEqual(r.steps.filter(s => s.kind === 'piste').map(s => s.name), ['1B']);

// Down, blue only: must use the blue
r = R.route(net, summit, valley, { maxRank: 1 });
assert.deepStrictEqual(r.steps.filter(s => s.kind === 'piste').map(s => s.name), ['1A']);
assert.ok(r.length > 1200 && r.time > 200, 'sensible length and time');
assert.ok(r.coords.length > 4);

// Chairlifts are one-way; with no lift you cannot get up
const noLift = R.buildNetwork({ elements: osm.elements.slice(1) });
assert.strictEqual(R.route(noLift, valley, summit).ok, false);

// Gondola runs both ways and honours its tagged duration (10 min + wait)
r = R.route(net, [48.3400, 24.4500], [48.3300, 24.4500]);
assert.ok(r.ok && Math.abs(r.time - (600 + 240)) < 5, 'gondola down: ' + r.time);

// Far from anything
assert.strictEqual(R.route(net, [48.5, 24.9], summit).reason, 'start');

// "You are on"
assert.strictEqual(R.locate(net, [48.3660, 24.4060]).way.label, '1A');
assert.strictEqual(R.locate(net, [48.3900, 24.4060]), null);

// Closures: with the black shut the blue is used; with the lift shut there is no way up
r = R.route(net, summit, valley, { closed: new Set([3]) });
assert.deepStrictEqual(r.steps.filter(s => s.kind === 'piste').map(s => s.name), ['1A']);
assert.strictEqual(R.route(net, valley, summit, { closed: new Set([1]) }).ok, false);

console.log('router tests passed');
