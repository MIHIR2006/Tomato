import { createMap } from './map.js';
import { dot, house, kitchen as drawPot, label, route, scooter, tag, trail, LEAF, PAPER, PARKING, PLATE, TOMATO, VINE } from './glyphs.js';

const $ = (id) => document.getElementById(id);
const calmMotion = matchMedia('(prefers-reduced-motion: reduce)');

const STATES = [
  ['placed', 'Placed'],
  ['cooking', 'Cooking'],
  ['waiting', 'Needs a rider'],
  ['assigned', 'Rider assigned'],
  ['riding', 'On the way'],
  ['delivered', 'Delivered'],
  ['cancelled', 'Cancelled'],
];
const STATE_NAME = Object.fromEntries(STATES);
const SCENES = {
  calm: { riders: 40, orders: 80, seconds: 60 },
  rush: { riders: 20, orders: 56, seconds: 60 },
};

let run = null;
let stats = null;
let connected = false;
let everConnected = false;
let selected = null;
let returnFocus = null;
const kitchens = new Map();
const riders = new Map();
const orders = new Map();
const steps = new Map(); // order id -> events, oldest first
const ticketOf = new Map();
const rowOfOffer = new Map();
const flashes = [];

// ---------------------------------------------------------------- words

const short = (id) => id.slice(0, 4);
const distance = (km) => (km < 1 ? `${Math.max(10, Math.round(km * 100) * 10)}\u00a0m` : `${km.toFixed(1)}\u00a0km`);
const duration = (ms) => (ms === null ? '–' : ms < 1000 ? `${Math.round(ms)}\u00a0ms` : `${(ms / 1000).toFixed(1)}\u00a0s`);
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Every value from the server goes in as text, never as markup. */
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}
const plate = (id) => el('span', 'plate', short(id));
function orderChip(id) {
  const chip = el('button', 'chip', short(id));
  chip.type = 'button';
  chip.dataset.order = id;
  chip.setAttribute('aria-label', `Order ${short(id)}, open its ticket`);
  return chip;
}
/** Joins nodes as "a, b and c". */
function listed(nodes) {
  return nodes.flatMap((n, i) => (i === 0 ? [n] : [i === nodes.length - 1 ? ' and ' : ', ', n]));
}

function stateOf(o) {
  switch (o.status) {
    case 'PLACED': return 'placed';
    case 'ACCEPTED': return 'cooking';
    case 'READY': return o.rider_id ? 'assigned' : 'waiting';
    case 'PICKED_UP': return 'riding';
    case 'DELIVERED': return 'delivered';
    default: return 'cancelled';
  }
}

function describe(e, order) {
  const o = orderChip(e.order_id);
  const r = e.rider_id && plate(e.rider_id);
  switch (e.kind) {
    case 'placed': return ['Order ', o, ' placed'];
    case 'paid': return ['Order ', o, ` paid, ₹${e.total}`];
    case 'ready': return ['Order ', o, ' is ready for a rider'];
    case 'offer_sent': {
      const surge = e.surge > 1 ? `, surge ${e.surge.toFixed(1)}` : '';
      const batch = e.batched_with ? [', same route as ', orderChip(e.batched_with)] : [];
      return ['Order ', o, ' offered to rider ', r, `, ${distance(e.distance_km)} away${surge}`, ...batch, '.'];
    }
    case 'offer_accepted': return ['Rider ', r, ' accepted order ', o];
    case 'offer_rejected': return ['Rider ', r, ' declined order ', o, '. Next rider.'];
    case 'offer_expired': return ['Rider ', r, ' did not answer in time. Order ', o, ' goes to the next rider.'];
    case 'no_rider': return ['No free rider within ', distance(Number(e.radius_km)), ' for order ', o, '. Trying again.'];
    case 'refused':
      return e.attempt === 'too_late'
        ? ['Rider ', r, ' accepted order ', o, ` after the timeout. Refused: ${e.code}`]
        : ['Rider ', r, ' tapped accept twice on order ', o, `. Second tap refused: ${e.code}`];
    case 'picked_up': return [r ? 'Rider ' : 'Order ', ...(r ? [r, ' picked up order '] : []), o, ...(r ? [] : [' picked up'])];
    case 'delivered': return ['Order ', o, ' delivered', ...(r ? [' by rider ', r] : [])];
    case 'cancelled': return ['Order ', o, ' cancelled'];
    default: return [String(e.kind), ' ', o];
  }
}

// ---------------------------------------------------------------- map

let dirty = true;
const map = createMap($('map'), {
  area: { south: 23.0175, north: 23.0349, west: 72.5511, east: 72.5707 },
  onPick: pickOrder,
  onHover: hoverAt,
  onNotice: (text) => {
    $('notice').textContent = text;
    $('notice').hidden = !text;
  },
});
const ctx = map.canvas.getContext('2d');

function positionOf(r, now) {
  if (!r.to) return null;
  const f = r.ms > 0 ? Math.min(1, (now - r.t0) / r.ms) : 1;
  return { lat: r.from.lat + (r.to.lat - r.from.lat) * f, lng: r.from.lng + (r.to.lng - r.from.lng) * f };
}

/** Until a rider moves nobody knows which way they face; each keeps an angle of their own. */
const restingAngle = (id) => (parseInt(id.slice(0, 4), 16) / 65536) * 2 * Math.PI;

/** Glides to the new point over the time between two pings, so the speed looks steady. */
function moveRider(next, now) {
  const r = riders.get(next.id) ?? { id: next.id, capacity: next.capacity, heading: restingAngle(next.id), angle: restingAngle(next.id), dx: 0, dy: 0, park: null, pop: 0 };
  r.next = next.next;
  r.way = next.way.map(([lat, lng]) => ({ lat, lng }));
  if (next.lat !== null && (!r.to || r.to.lat !== next.lat || r.to.lng !== next.lng)) {
    const target = { lat: next.lat, lng: next.lng };
    r.from = positionOf(r, now) ?? target;
    r.to = target;
    r.ms = calmMotion.matches || !r.last ? 0 : Math.min(2600, Math.max(400, now - r.last));
    r.t0 = r.last = now;
    const a = map.project(r.from);
    const b = map.project(r.to);
    if (Math.hypot(b.x - a.x, b.y - a.y) > 0.5) r.heading = Math.atan2(b.y - a.y, b.x - a.x);
  }
  riders.set(next.id, r);
}

function fitMap() {
  const points = [...kitchens.values(), ...[...riders.values()].flatMap((r) => (r.to ? [r.to] : []))];
  if (points.length < 2) return;
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const pad = 0.0021; // about 230 m: drop-offs lie a little outside the ring of kitchens
  map.fit({
    south: Math.min(...lats) - pad, north: Math.max(...lats) + pad,
    west: Math.min(...lngs) - pad, east: Math.max(...lngs) + pad,
  });
}

// Scooters that stop at a kitchen park around it, so that neither its name nor the
// number of waiting orders is covered. The way there is eased, in pixels on top of
// the real position, which stays exact.
const taken = new Map(); // kitchen id -> rider per parking place

function leavePlace(r) {
  if (r.park) taken.get(r.park.kitchen)?.splice(r.park.place, 1, undefined);
  r.park = null;
}

/** Whether this ping ends at the kitchen, rather than passing by it. */
function stopsAt(r, k) {
  const end = map.project(r.to);
  return Math.hypot(end.x - k.x, end.y - k.y) < 16;
}

function findPlace(r, p, spots) {
  for (const [id, k] of spots) {
    if (Math.hypot(p.x - k.x, p.y - k.y) > 48 || !stopsAt(r, k)) continue;
    const places = taken.get(id) ?? Array(PARKING.length).fill(undefined);
    taken.set(id, places);
    let best = -1;
    let bestCost = Infinity;
    PARKING.forEach((place, i) => {
      if (places[i]) return;
      const cost = place.ring * 200 + Math.hypot(k.x + place.x * unit - p.x - r.dx, k.y + place.y * unit - p.y - r.dy);
      if (cost < bestCost) [best, bestCost] = [i, cost];
    });
    if (best < 0) return;
    places[best] = r.id;
    r.park = { kitchen: id, place: best };
    return;
  }
}

/** Where the scooter is drawn. Returns null until its first ping. */
function placeRider(r, now, elapsed, spots) {
  const real = positionOf(r, now);
  if (!real) return null;
  const p = map.project(real);
  const k = r.park && spots.get(r.park.kitchen);
  if (r.park && (!k || (!stopsAt(r, k) && Math.hypot(p.x - k.x, p.y - k.y) > 32))) leavePlace(r);
  if (!r.park) findPlace(r, p, spots);
  const place = r.park && PARKING[r.park.place];
  const at = r.park && spots.get(r.park.kitchen);
  const goal = place ? { x: at.x + place.x * unit - p.x, y: at.y + place.y * unit - p.y, angle: place.angle } : { x: 0, y: 0, angle: r.heading };
  const ease = calmMotion.matches ? 1 : 1 - Math.exp(-elapsed / 170);
  const turn = Math.atan2(Math.sin(goal.angle - r.angle), Math.cos(goal.angle - r.angle));
  if (Math.hypot(goal.x - r.dx, goal.y - r.dy) > 0.3 || Math.abs(turn) > 0.02) dirty = true;
  r.dx += (goal.x - r.dx) * ease;
  r.dy += (goal.y - r.dy) * ease;
  r.angle += turn * ease;
  return { x: p.x + r.dx, y: p.y + r.dy };
}

/** From where the scooter is drawn, along the streets to its next stop. */
const wayAhead = (r) => [at.get(r.id), ...[r.to, ...r.way].map(map.project)];

let lastDraw = 0;
let unit = 1; // size of everything drawn: smaller on a phone, where the city is smaller too
let hover = null; // { x, y } of the pointer on the map
let at = new Map(); // rider id -> where it was last drawn

function drawRider(r, load, now) {
  const p = at.get(r.id);
  const t = r.pop ? (now - r.pop) / 420 : 1; // a short bounce when an order is taken
  if (t >= 1) r.pop = 0;
  else dirty = true;
  const bounce = t < 1 && !calmMotion.matches ? 1 + 0.4 * Math.sin(Math.PI * t) * (1 - t) * 1.6 : 1;
  scooter(ctx, p.x, p.y, r.angle, load, unit * bounce);
}

function draw(now) {
  const { width, height } = map.size();
  // Smaller again when seen from far away, where everything stands closer together.
  unit = Math.min(1.1, Math.max(0.62, Math.min(width, height * 1.3) / 850)) * Math.min(1, Math.max(0.6, map.scale() / 0.3));
  const elapsed = Math.min(100, now - lastDraw);
  lastDraw = now;
  ctx.clearRect(0, 0, width, height);

  const focus = selected && orders.get(selected);
  const load = new Map();
  const waiting = new Map();
  const spots = new Map([...kitchens.values()].map((k) => [k.id, map.project(k)]));
  at = new Map();
  for (const r of riders.values()) {
    const p = placeRider(r, now, elapsed, spots);
    if (p) at.set(r.id, p);
  }
  for (const o of orders.values()) {
    const state = stateOf(o);
    if (o.rider_id && (state === 'assigned' || state === 'riding')) load.set(o.rider_id, (load.get(o.rider_id) ?? 0) + 1);
    if (state === 'waiting') waiting.set(o.restaurant_id, (waiting.get(o.restaurant_id) ?? 0) + 1);
  }

  ctx.globalAlpha = focus ? 0.25 : 1;
  for (const o of orders.values()) {
    if (o.status !== 'DELIVERED') continue;
    const p = map.project(o.dropoff);
    dot(ctx, p.x, p.y, 3.2 * unit, LEAF, PAPER, 1.2);
  }
  for (const r of riders.values()) {
    const o = r.next && orders.get(r.next.order_id);
    const p = at.get(r.id);
    if (!o || !p || (r.next.to === 'pickup' && r.park)) continue;
    trail(ctx, wayAhead(r), { width: 1.8, dash: r.next.to === 'pickup' ? [0.5, 5.5] : [] });
    if (r.next.to === 'pickup') continue;
    const home = map.project(o.dropoff);
    house(ctx, home.x, home.y, PLATE, unit);
  }
  // Open offers run from the kitchen towards the rider who has to answer.
  for (const o of orders.values()) {
    const offer = o.offers.at(-1);
    const p = offer?.outcome === 'pending' && at.get(offer.rider_id);
    if (!p) continue;
    route(ctx, map.project(o.pickup), p, { color: TOMATO, width: 2.4, dash: [6, 6], offset: calmMotion.matches ? 0 : -now / 45 });
    if (!calmMotion.matches) dirty = true;
  }

  const showNames = width > 560 && map.scale() > 0.24;
  drawFlashes(now, true);
  for (const r of riders.values()) if (at.has(r.id)) drawRider(r, load.get(r.id) ?? 0, now);
  // Kitchens lie on top: who rides past goes underneath, and the count stays readable.
  for (const [id, p] of spots) drawPot(ctx, p.x, p.y, waiting.get(id) ?? 0, '', unit);
  if (showNames) for (const [id, p] of spots) label(ctx, p.x, p.y + 25, kitchens.get(id).name);
  drawFlashes(now, false);

  if (focus) drawFocus(focus, load, now);
  ctx.globalAlpha = 1;
  drawHover(load);
}

function drawFocus(o, load, now) {
  ctx.globalAlpha = 1;
  const from = map.project(o.pickup);
  const to = map.project(o.dropoff);
  const done = o.status === 'DELIVERED';
  const offer = o.offers.at(-1);
  const riderId = o.rider_id ?? (offer?.outcome === 'pending' ? offer.rider_id : null);
  const p = !done && riderId && at.get(riderId);
  const r = p && riders.get(riderId);
  const coming = r?.next?.order_id === o.id && !r.park;
  if (coming && o.status === 'PICKED_UP') trail(ctx, wayAhead(r), { width: 2.6 });
  else route(ctx, from, to, { color: done ? LEAF : VINE, width: 2.6, dash: done || o.status === 'PICKED_UP' ? [] : [0.5, 6] });
  if (coming && o.status === 'READY') trail(ctx, wayAhead(r), { width: 2.6, dash: [6, 6] });
  else if (p && o.status === 'READY') route(ctx, from, p, { color: o.rider_id ? VINE : TOMATO, width: 2.6, dash: [6, 6] });
  house(ctx, to.x, to.y, done ? LEAF : PLATE, 1.3 * unit);
  drawPot(ctx, from.x, from.y, 0, kitchens.get(o.restaurant_id)?.name);
  if (!p) return;
  drawRider(riders.get(riderId), load.get(riderId) ?? 0, now);
  label(ctx, p.x, p.y - 23, short(riderId), { size: 17, display: true });
}

/** Under the scooters: the line of a fresh assignment. Over them: a ring where an offer ran out. */
function drawFlashes(now, under) {
  const base = ctx.globalAlpha;
  for (let i = flashes.length - 1; i >= 0; i--) {
    const f = flashes[i];
    const t = (now - f.start) / (f.from ? 900 : 700);
    const p = at.get(f.rider);
    if (t >= 1 || !p) {
      flashes.splice(i, 1);
      continue;
    }
    dirty = true;
    if (Boolean(f.from) !== under) continue;
    ctx.globalAlpha = base * (calmMotion.matches ? 1 : 1 - t ** 3);
    if (f.from) {
      const from = map.project(f.from);
      const reach = calmMotion.matches ? 1 : Math.min(1, t * 4);
      const end = { x: p.x + (from.x - p.x) * reach, y: p.y + (from.y - p.y) * reach };
      route(ctx, p, end, { color: VINE, width: 6, halo: false });
      route(ctx, p, end, { color: PLATE, width: 3, halo: false });
    } else dot(ctx, p.x, p.y, calmMotion.matches ? 20 : 15 + 12 * Math.sqrt(t), null, TOMATO, 2.5);
  }
  ctx.globalAlpha = base;
}

function drawHover(load) {
  const hit = hover && nearest(hover);
  if (!hit) return;
  if (hit.rider) {
    const p = at.get(hit.rider);
    const held = load.get(hit.rider) ?? 0;
    return tag(ctx, p.x, p.y - 28, `Rider ${short(hit.rider)}, ${held ? `${count(held, 'order')} in hand` : 'free'}`);
  }
  const o = orders.get(hit.order);
  const p = map.project(o.dropoff);
  tag(ctx, p.x, p.y - 22, `Order ${short(o.id)}, ${STATE_NAME[stateOf(o)].toLowerCase()}`);
}

function frame(now) {
  if (map.tick(now)) dirty = true;
  const moving = [...riders.values()].some((r) => r.to && now - r.t0 < r.ms + 50);
  if (dirty || moving) {
    dirty = false;
    draw(now);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

/** The scooter or drop-off at this point, and the order it stands for. */
function nearest(point) {
  let best = null;
  let bestGap = 20;
  const consider = (p, hit) => {
    const gap = Math.hypot(p.x - point.x, p.y - point.y);
    if (gap < bestGap) [best, bestGap] = [hit, gap];
  };
  for (const o of orders.values()) if (o.status === 'PICKED_UP' || o.status === 'DELIVERED') consider(map.project(o.dropoff), { order: o.id });
  for (const [id, p] of at) consider(p, { rider: id, order: riders.get(id)?.next?.order_id });
  return best;
}

/** Returns whether a click here would open a ticket. */
function hoverAt(point) {
  hover = point;
  dirty = true;
  return Boolean(point && nearest(point)?.order);
}

function pickOrder(point) {
  const hit = nearest(point);
  if (hit?.order) openTicket(hit.order);
  else closeTicket();
}

// ---------------------------------------------------------------- panel

function showRun() {
  const live = run && !run.ended_at;
  $('go').textContent = live ? (run.state === 'stopping' ? 'Stopping' : 'Stop run') : 'Start run';
  $('go').disabled = !connected || run?.state === 'stopping';
  for (const id of ['orders', 'riders', 'seconds', 'calm', 'rush']) $(id).disabled = Boolean(live);
  if (live) {
    for (const id of ['orders', 'riders', 'seconds']) $(id).value = run[id];
    markScene();
  }
  showState();
  showInvite();
  showReceipt();
}

function showInvite() {
  $('invite').hidden = !connected || Boolean(run);
  const [o, r] = ['orders', 'riders'].map((id) => $(id).value || '0');
  $('invite-words').textContent = `${o} orders, ${r} riders. Watch each order find its rider, and check that none ever gets two.`;
}

/** A finished run is settled with a bill. Closing it is remembered until the next run. */
let settled = null;
function showReceipt() {
  const show = Boolean(run?.ended_at && stats && run.state !== 'failed' && !selected && settled !== run.id);
  const appears = show && $('receipt').hidden;
  $('receipt').hidden = !show;
  if (!show) return;
  if (appears) map.reveal([...kitchens.values()], 360);
  const all = [...orders.values()];
  const delivered = all.filter((o) => o.status === 'DELIVERED');
  const took = Math.round((Date.parse(run.ended_at) - Date.parse(run.started_at)) / 1000);
  const refused = stats.refused.double_tap + stats.refused.too_late;
  const failed = Object.values(stats.failed_requests).reduce((a, b) => a + b, 0);
  const when = new Date(run.ended_at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  const complete = delivered.length === run.orders;
  $('receipt-title').textContent = { finished: complete ? 'All delivered' : 'Run finished', stopped: 'Stopped early', timed_out: 'Out of time' }[run.state];
  $('receipt-when').textContent = `${count(run.riders, 'rider')}, ${took} seconds, ended at ${when}`;
  const rows = [
    ['Orders delivered', `${delivered.length} of ${run.orders}`, run.state === 'finished' && !complete],
    ['Orders with two riders', stats.double_assigned, stats.double_assigned > 0],
    ['Riders over capacity', stats.over_capacity, stats.over_capacity > 0],
    ['Food ready to first offer', duration(stats.ready_to_offer_ms.p50)],
    ["Food ready to rider's yes", duration(stats.ready_to_assigned_ms.p50)],
    ['Offers that ran out', stats.expired],
    ['Extra accepts refused', refused],
    ...(failed ? [['Requests that failed', failed, true]] : []),
  ];
  $('receipt-rows').replaceChildren(
    ...rows.map(([name, value, bad]) => el('div', '', el('dt', '', name), el('dd', bad ? 'bad' : '', String(value)))),
  );
  const rupees = delivered.reduce((sum, o) => sum + o.total, 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
  $('receipt-total').replaceChildren(el('span', '', 'Food delivered'), el('span', '', `₹${rupees}`));
}

function showState(problem) {
  const node = $('run-state');
  node.classList.toggle('problem', Boolean(problem) || run?.state === 'failed' || (!connected && everConnected));
  const delivered = [...orders.values()].filter((o) => o.status === 'DELIVERED').length;
  let words;
  if (problem) words = problem;
  else if (!connected) words = everConnected ? 'Connection lost. Reconnecting.' : 'Connecting to the server.';
  else if (!run) words = 'The demo city uses the same HTTP API that you can call.';
  else if (run.state === 'failed') words = `The run could not go on: ${run.error}`;
  else if (run.state === 'stopping') words = 'Stopping, and cancelling the orders that still wait.';
  else if (!run.ended_at) words = `Running. ${delivered} of ${run.orders} delivered.`;
  else {
    const took = Math.round((Date.parse(run.ended_at) - Date.parse(run.started_at)) / 1000);
    const how = { finished: 'Finished', stopped: 'Stopped', timed_out: 'Out of time' }[run.state];
    words = `${how} after ${took} s. ${delivered} of ${orders.size} delivered.`;
  }
  if (node.textContent !== words) node.textContent = words;
}

function showStats() {
  if (!stats) {
    for (const id of ['g-double', 'g-capacity']) {
      $(id).classList.remove('broken');
      $(id).classList.add('idle');
      $(id).querySelector('b').textContent = '–';
      $(id).querySelector('small').textContent = '';
    }
    for (const id of ['offer', 'assign']) showLatency(id, { p50: null, p95: null });
    $('refused').textContent = '';
    return;
  }
  if (!calmMotion.matches) $('beat').animate([{ opacity: 1 }, { opacity: 0.25 }], { duration: 700, easing: 'ease-out' });
  const guarantee = (id, value, evidence) => {
    $(id).classList.remove('idle');
    $(id).classList.toggle('broken', value > 0);
    $(id).querySelector('b').textContent = value;
    $(id).querySelector('small').textContent = evidence;
  };
  guarantee('g-double', stats.double_assigned, `in ${count(stats.assigned, 'assigned order')}`);
  guarantee('g-capacity', stats.over_capacity, `the busiest holds ${stats.highest_load} of 2`);
  showLatency('offer', stats.ready_to_offer_ms);
  showLatency('assign', stats.ready_to_assigned_ms);

  const { double_tap: taps, too_late: late } = stats.refused;
  const bits = [];
  if (taps) bits.push(count(taps, 'double tap'));
  if (late) bits.push(`${late} after the timeout`);
  const failed = Object.values(stats.failed_requests).reduce((a, b) => a + b, 0);
  $('refused').textContent =
    (bits.length ? `Extra accepts refused: ${bits.join(', ')}.` : 'Some riders tap accept twice or too late, on purpose.') +
    (failed ? ` ${count(failed, 'request')} failed.` : '');
  $('refused').title = Object.entries(stats.failed_requests).map(([k, n]) => `${n} x ${k}`).join('\n');
}

function showLatency(id, { p50, p95 }) {
  const lane = lanes[id];
  lane.median = p50;
  lane.words = { small: p95 === null ? '' : `95% within ${duration(p95)}`, value: duration(p50) };
  lane.root.classList.toggle('idle', p50 === null);
  if (!lane.on) writeLane(lane);
  lane.medianMark.toggleAttribute('hidden', p50 === null);
  if (p50 !== null) placeMark(lane.medianMark, p50, 1.5, 18.5);
}

// Each order leaves one mark per lane. Log scale, because offers take milliseconds,
// people take a second, and an ignored offer takes thirty.
const AXIS = { from: 5, to: 60_000, ticks: [[10, '10 ms'], [100, '100 ms'], [1000, '1 s'], [10_000, '10 s']] };
const share = (ms) => Math.log(Math.min(AXIS.to, Math.max(AXIS.from, ms)) / AXIS.from) / Math.log(AXIS.to / AXIS.from);

function placeMark(node, ms, top, bottom) {
  const x = `${(share(ms) * 100).toFixed(2)}%`;
  for (const [key, value] of Object.entries({ x1: x, x2: x, y1: top, y2: bottom })) node.setAttribute(key, value);
}
function svgLine(className) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  node.setAttribute('class', className);
  return node;
}

function makeLane(id) {
  const root = $(id);
  const svg = root.querySelector('svg');
  for (const [ms] of AXIS.ticks) {
    const tick = svgLine('grid');
    placeMark(tick, ms, 0, 20);
    svg.append(tick);
  }
  const lane = { root, svg, marks: new Map(), on: null, words: { small: '', value: '–' }, medianMark: svgLine('median') };
  svg.append(lane.medianMark);
  svg.addEventListener('pointermove', (e) => {
    const box = svg.getBoundingClientRect();
    let best = null;
    let gap = 14;
    for (const [order, { ms }] of lane.marks) {
      const d = Math.abs(share(ms) * box.width - (e.clientX - box.left));
      if (d < gap) [best, gap] = [order, d];
    }
    pointAt(lane, best);
  });
  svg.addEventListener('pointerleave', () => pointAt(lane, null));
  svg.addEventListener('click', () => lane.on && openTicket(lane.on, null));
  return lane;
}
function pointAt(lane, order) {
  if (lane.on) lane.marks.get(lane.on)?.node.classList.remove('on');
  lane.on = order;
  if (order) lane.marks.get(order).node.classList.add('on');
  lane.root.classList.toggle('live', Boolean(order));
  writeLane(lane);
}
function writeLane(lane) {
  const hit = lane.on && lane.marks.get(lane.on);
  lane.root.querySelector('small').textContent = hit ? `Order ${short(lane.on)}` : lane.words.small;
  lane.root.querySelector('b').textContent = hit ? duration(hit.ms) : lane.words.value;
}
const lanes = { offer: makeLane('lane-offer'), assign: makeLane('lane-assign') };
$('axis').append(
  ...AXIS.ticks.map(([ms, name]) => {
    const item = el('li', '', name);
    item.style.left = `${share(ms) * 100}%`;
    return item;
  }),
);

function addMarks(items) {
  for (const e of items) {
    const lane = e.kind === 'offer_sent' ? lanes.offer : e.kind === 'offer_accepted' ? lanes.assign : null;
    if (!lane || lane.marks.has(e.order_id)) continue;
    const ready = steps.get(e.order_id)?.find((x) => x.kind === 'ready');
    if (!ready) continue;
    const ms = Math.max(0, Date.parse(e.at) - Date.parse(ready.at));
    const node = svgLine('mark');
    placeMark(node, ms, 4, 16);
    lane.medianMark.before(node);
    lane.marks.set(e.order_id, { ms, node });
  }
}
function clearMarks() {
  for (const lane of Object.values(lanes)) {
    pointAt(lane, null);
    for (const { node } of lane.marks.values()) node.remove();
    lane.marks.clear();
  }
}

/** The rail has its full length from the start, so that nothing moves when orders arrive. */
function hangSlot() {
  const slot = el('button', 'stub', el('i'));
  slot.type = 'button';
  slot.disabled = true;
  slot.setAttribute('aria-label', 'No order yet');
  $('tickets').append(slot);
  return slot;
}

function showTickets(changed, quiet = false) {
  for (const o of changed) {
    let ticket = ticketOf.get(o.id);
    if (!ticket) {
      ticket = $('tickets').children[ticketOf.size] ?? hangSlot();
      ticket.disabled = false;
      ticket.dataset.order = o.id;
      ticketOf.set(o.id, ticket);
    }
    const state = stateOf(o);
    // It swings on the rail when something happened to it.
    if (ticket.dataset.state !== state && !quiet && !calmMotion.matches) {
      ticket.firstChild.animate([{ transform: 'rotate(9deg)' }, { transform: 'rotate(-6deg)' }, { transform: 'none' }], { duration: 380, easing: 'ease-out' });
    }
    ticket.dataset.state = state;
    const label = `Order ${short(o.id)}: ${STATE_NAME[state].toLowerCase()}`;
    ticket.title = label;
    ticket.setAttribute('aria-label', label);
  }
  const tally = Object.fromEntries(STATES.map(([key]) => [key, 0]));
  for (const o of orders.values()) tally[stateOf(o)]++;
  $('legend').replaceChildren(
    ...STATES.filter(([key]) => key !== 'cancelled' || tally[key]).map(([key, name]) => {
      const swatch = el('i');
      swatch.dataset.state = key;
      return el('li', '', swatch, name, el('b', '', String(tally[key])));
    }),
  );
  $('tickets-empty').hidden = $('tickets').childElementCount > 0;
  $('legend').hidden = !$('tickets-empty').hidden;
}

const DISPATCH_KINDS = new Set(['offer_sent', 'offer_accepted', 'offer_rejected', 'offer_expired', 'no_rider', 'refused']);
const TROUBLE = new Set(['offer_expired', 'offer_rejected', 'no_rider', 'refused']);
const MAX_ROWS = 200;

function sinceStart(at) {
  const s = Math.max(0, Math.round((Date.parse(at) - Date.parse(run.started_at)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// The list moves several times a second. While somebody points at it or has scrolled
// down, new rows wait above it.
const held = document.createDocumentFragment();
let reading = false;
function setReading() {
  const feed = $('feed');
  const now = feed.matches(':hover') || feed.scrollTop > 8;
  if (now === reading) return;
  reading = now;
  if (!reading) releaseRows();
}
function showHeld() {
  const n = [...held.children].filter((row) => $('all-events').checked || !row.classList.contains('step')).length;
  $('feed-more').hidden = n === 0;
  $('feed-more').textContent = `${n} newer`;
}
function releaseRows() {
  const feed = $('feed');
  feed.prepend(held);
  while (feed.childElementCount > MAX_ROWS) feed.lastElementChild.remove();
  $('feed-more').hidden = true;
}
$('feed').addEventListener('pointerenter', setReading);
$('feed').addEventListener('pointerleave', () => setTimeout(setReading, 0));
$('feed').addEventListener('scroll', setReading, { passive: true });
$('feed-more').addEventListener('click', () => {
  releaseRows();
  $('feed').scrollTop = 0;
});

function addRows(items) {
  const fresh = document.createDocumentFragment();
  for (const e of items) {
    if (e.kind === 'offer_accepted') {
      const sent = rowOfOffer.get(e.offer_id);
      if (sent) {
        const took = Date.parse(e.at) - Date.parse(sent.at);
        sent.row.lastChild.append(el('span', 'answer', ` Accepted after ${duration(Math.max(0, took))}.`));
        rowOfOffer.delete(e.offer_id);
        continue;
      }
    }
    const row = el('li', '', el('time', '', sinceStart(e.at)), el('p', '', ...describe(e)));
    if (TROUBLE.has(e.kind)) row.classList.add('trouble');
    if (!DISPATCH_KINDS.has(e.kind)) row.classList.add('step');
    if (e.kind === 'offer_sent') rowOfOffer.set(e.offer_id, { row, at: e.at });
    fresh.prepend(row);
  }
  const feed = $('feed');
  if (reading) {
    held.prepend(fresh);
    return showHeld();
  }
  feed.prepend(fresh);
  while (feed.childElementCount > MAX_ROWS) feed.lastElementChild.remove();
  $('feed-empty').hidden = feed.childElementCount > 0;
}

// ---------------------------------------------------------------- one order

function whyThisRider(o) {
  const offer = o.offers.findLast((x) => x.outcome === 'accepted') ?? o.offers.at(-1);
  if (!offer) return [el('p', '', o.status === 'READY' ? 'No offer has gone out yet.' : 'Dispatch starts when the food is ready.')];
  const kitchen = kitchens.get(o.restaurant_id)?.name ?? 'the kitchen';
  const why = [
    offer.batched_with
      ? el('p', '', `Already collecting order `, orderChip(offer.batched_with), ` at ${kitchen}. Both drop-offs fit one route, so this rider counts as closer.`)
      : el('p', '', offer.passed.length ? `The nearest rider to ${kitchen} who was available.` : `The nearest rider to ${kitchen}.`),
  ];
  const reasons = { full: 'already full', asked: 'already asked' };
  const chosen = { accepted: 'took it', pending: 'has the offer', rejected: 'declined', expired: 'did not answer', cancelled: 'was asked' };
  const ranks = [...offer.passed, { rider_id: offer.rider_id, distance_km: offer.distance_km }]
    .toSorted((x, y) => x.distance_km - y.distance_km)
    .map((r) => el('li', r.why ? '' : 'chosen', el('span', '', plate(r.rider_id)), el('span', 'distance', distance(r.distance_km)), el('span', '', reasons[r.why] ?? chosen[offer.outcome])));
  why.push(el('ol', 'ranks', ...ranks));
  if (offer.surge > 1) why.push(el('p', '', `Surge ${offer.surge.toFixed(1)}: more orders waiting here than free riders, so dispatch searched a wider area.`));
  return why;
}

function showTicket() {
  const o = selected && orders.get(selected);
  $('ticket').hidden = !o;
  for (const [id, stub] of ticketOf) stub.classList.toggle('open', id === selected);
  dirty = true;
  if (!o) return;
  $('ticket-title').textContent = `Order ${short(o.id)}`;
  $('ticket-what').textContent = `${o.item} from ${kitchens.get(o.restaurant_id)?.name ?? 'the kitchen'}, ₹${o.total}`;
  $('ticket-state').replaceChildren(STATE_NAME[stateOf(o)], ...(o.rider_id ? [', rider ', plate(o.rider_id)] : []));
  $('ticket-why').replaceChildren(...whyThisRider(o));
  const events = (steps.get(o.id) ?? []).toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq);
  const first = events.length ? Date.parse(events[0].at) : 0;
  $('ticket-steps').replaceChildren(
    ...events.map((e) => {
      const row = el('li', TROUBLE.has(e.kind) ? 'trouble' : '', el('time', '', `+${((Date.parse(e.at) - first) / 1000).toFixed(1)} s`), el('p', '', ...describeStep(e)));
      return row;
    }),
  );
}

/** Inside a ticket the order is known, so its id is left out. */
function describeStep(e) {
  const r = e.rider_id && plate(e.rider_id);
  switch (e.kind) {
    case 'placed': return ['Placed'];
    case 'paid': return ['Paid, signature checked'];
    case 'ready': return ['Food ready'];
    case 'offer_sent': return ['Offered to ', r, `, ${distance(e.distance_km)} away`];
    case 'offer_accepted': return ['Accepted by ', r];
    case 'offer_expired': return [r, ' did not answer in time'];
    case 'offer_rejected': return ['Declined by ', r];
    case 'no_rider': return ['No free rider, trying again'];
    case 'refused': return [r, e.attempt === 'too_late' ? ` accepted too late: ${e.code}` : ` tapped twice: ${e.code}`];
    case 'picked_up': return ['Picked up'];
    case 'delivered': return ['Delivered'];
    case 'cancelled': return ['Cancelled'];
    default: return [String(e.kind)];
  }
}

function openTicket(id, opener = null) {
  if (!orders.has(id)) return;
  selected = id;
  if (opener && !$('ticket').contains(opener)) returnFocus = opener;
  showTicket();
  showReceipt();
  const o = orders.get(id);
  const r = o.status !== 'DELIVERED' && o.rider_id && riders.get(o.rider_id)?.to;
  map.reveal([o.pickup, o.dropoff, ...(r ? [r] : [])], 360);
  if (opener) $('ticket-title').focus({ preventScroll: true });
}

function closeTicket() {
  if (!selected) return;
  const hadFocus = $('ticket').contains(document.activeElement);
  selected = null;
  showTicket();
  showReceipt();
  if (hadFocus && returnFocus?.isConnected) returnFocus.focus();
  returnFocus = null;
}

// ---------------------------------------------------------------- stream

function record(items) {
  for (const e of items) {
    const list = steps.get(e.order_id) ?? [];
    list.push(e);
    steps.set(e.order_id, list);
  }
}

function flash(items) {
  for (const e of items) {
    if (e.kind === 'offer_accepted') {
      flashes.push({ rider: e.rider_id, from: orders.get(e.order_id)?.pickup, start: performance.now() });
      const r = riders.get(e.rider_id);
      if (r) r.pop = performance.now();
    }
    if (e.kind === 'offer_expired') flashes.push({ rider: e.rider_id, from: null, start: performance.now() });
  }
}

const handlers = {
  snapshot(m) {
    const now = performance.now();
    const another = m.run?.id !== run?.id;
    run = m.run;
    stats = m.stats;
    for (const list of [kitchens, riders, orders, steps, ticketOf, rowOfOffer]) list.clear();
    flashes.length = 0;
    $('tickets').replaceChildren();
    for (let i = 0; i < (run?.orders ?? 0); i++) hangSlot();
    $('feed').replaceChildren();
    held.replaceChildren();
    $('feed-more').hidden = true;
    reading = false;
    taken.clear();
    clearMarks();
    for (const k of m.restaurants) kitchens.set(k.id, k);
    for (const r of m.riders) moveRider(r, now);
    for (const o of m.orders) orders.set(o.id, o);
    record(m.items);
    addMarks(m.items);
    addRows(m.items);
    $('feed-empty').hidden = m.items.length > 0;
    showTickets(m.orders, true);
    showStats();
    if (another) selected = null;
    showTicket();
    $('receipt').hidden = true;
    fitMap();
    showRun();
  },
  riders(m) {
    const now = performance.now();
    for (const r of m.riders) moveRider(r, now);
  },
  events(m) {
    for (const o of m.orders) orders.set(o.id, o);
    record(m.items);
    addMarks(m.items);
    addRows(m.items);
    flash(m.items);
    showTickets(m.orders);
    showState();
    if (selected && m.orders.some((o) => o.id === selected)) showTicket();
  },
  stats(m) {
    stats = m.stats;
    showStats();
    if (run?.ended_at) showReceipt();
  },
  run(m) {
    run = m.run;
    showRun();
  },
};

const source = new EventSource('/api/demo/stream');
source.onerror = () => {
  connected = false;
  showRun();
  // The browser retries a lost connection by itself, but not one that was refused.
  if (source.readyState === EventSource.CLOSED) showState('The server refused the live stream. Close other windows with this page, then reload.');
};
source.onmessage = (event) => {
  connected = everConnected = true;
  const message = JSON.parse(event.data);
  handlers[message.type]?.(message);
  dirty = true;
};

// ---------------------------------------------------------------- controls

function useScene(name) {
  for (const [key, value] of Object.entries(SCENES[name])) $(key).value = value;
  markScene();
  showInvite();
}
function markScene() {
  for (const [name, scene] of Object.entries(SCENES)) {
    $(name).setAttribute('aria-pressed', String(Object.entries(scene).every(([key, value]) => Number($(key).value) === value)));
  }
}
$('calm').addEventListener('click', () => useScene('calm'));
$('rush').addEventListener('click', () => useScene('rush'));
$('controls').addEventListener('input', () => {
  markScene();
  showInvite();
});

$('controls').addEventListener('submit', async (event) => {
  event.preventDefault();
  const stopping = run && !run.ended_at;
  $('go').disabled = true;
  try {
    const res = await fetch(stopping ? '/api/demo/stop' : '/api/demo/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(stopping ? {} : Object.fromEntries(['riders', 'orders', 'seconds'].map((id) => [id, $(id).valueAsNumber]))),
    });
    if (!res.ok) {
      const { error } = await res.json();
      showRun();
      return showState(res.status === 409 ? 'A run is already going, started by someone else. You are watching it.' : error.message);
    }
    showRun();
  } catch {
    showRun();
    showState('The server did not answer. Check that it is running, then try again.');
  }
});

document.addEventListener('click', (event) => {
  const opener = event.target.closest('[data-order]');
  if (opener) openTicket(opener.dataset.order, opener);
});
$('ticket-close').addEventListener('click', closeTicket);
$('receipt-close').addEventListener('click', () => {
  settled = run?.id;
  showReceipt();
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (selected) return closeTicket();
  settled = run?.id;
  showReceipt();
});
$('all-events').addEventListener('change', (event) => {
  $('feed').dataset.show = event.target.checked ? 'all' : 'dispatch';
  showHeld();
});

/** The key uses the very shapes of the map. */
function drawKey() {
  const shapes = {
    loaded: (c) => scooter(c, 19, 12, 0, 2, 0.95),
    free: (c) => scooter(c, 17, 12, 0, 0, 0.95),
    kitchen: (c) => c.scale(0.8, 0.8) ?? drawPot(c, 21, 15, 0),
    waiting: (c) => c.scale(0.8, 0.8) ?? drawPot(c, 21, 15, 3),
    offer: (c) => route(c, { x: 5, y: 12 }, { x: 29, y: 12 }, { color: TOMATO, width: 2.4, dash: [6, 6] }),
    house: (c) => house(c, 17, 12.5),
  };
  const ratio = Math.max(2, window.devicePixelRatio || 1);
  for (const node of document.querySelectorAll('canvas[data-glyph]')) {
    node.width = 34 * ratio;
    node.height = 24 * ratio;
    const c = node.getContext('2d');
    c.scale(ratio, ratio);
    shapes[node.dataset.glyph](c);
  }
}
drawKey();
document.fonts.addEventListener('loadingdone', () => {
  drawKey();
  dirty = true;
});

showTickets([]);
showRun();
