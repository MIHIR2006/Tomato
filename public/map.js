// The base map: real streets of Ahmedabad from one small file (scripts/build-map.ts),
// drawn here. Moving and zooming only redraws them, so nothing is ever loaded again.
// Everything that moves is drawn by demo.js on a second canvas on top, through project().

const CENTRE = { lat: 23.0262, lng: 72.5609 };
const KM_PER_DEGREE = 111.32;
const UNITS_PER_KM = 2000; // the file counts in half metres
const LNG = KM_PER_DEGREE * UNITS_PER_KM * Math.cos((CENTRE.lat * Math.PI) / 180);
const LAT = KM_PER_DEGREE * UNITS_PER_KM;
const EDGE = { west: -5922, north: -4854, east: 6372, south: 4497 };
const CLOSEST = 1.6; // pixels per unit: one centimetre on screen is about 12 m
const FARTHEST = 0.055;

const LAND = '#e6eee8';
const GREEN = '#cfe3d0';
const WATER = '#b5d6d8';
const BUILDING = '#d6e1d9';
const KERB = '#c6d5cb';
const RAIL = '#a9bbb0';
const STREET = '#ffffff';
const INK = '#5a7768';
const WATER_INK = '#4f8388';

// Real width in metres, and the pixels it may not go under or over.
const ROADS = {
  small: { metres: 7, min: 0.9, max: 30 },
  mid: { metres: 11, min: 1.9, max: 44 },
  major: { metres: 17, min: 3, max: 64 },
};

const calm = matchMedia('(prefers-reduced-motion: reduce)');
const clamp = (v, low, high) => Math.min(high, Math.max(low, v));
const world = (p) => ({ x: (p.lng - CENTRE.lng) * LNG, y: (CENTRE.lat - p.lat) * LAT });

/** Groups the lines of one kind by neighbourhood, so that only what is in view gets drawn. */
function blocks(lines, closed) {
  const cells = new Map();
  for (const line of lines) {
    let [x, y] = line;
    const path = new Path2D();
    path.moveTo(x, y);
    const box = { west: x, east: x, north: y, south: y };
    for (let i = 2; i < line.length; i += 2) {
      x += line[i];
      y += line[i + 1];
      path.lineTo(x, y);
      box.west = Math.min(box.west, x);
      box.east = Math.max(box.east, x);
      box.north = Math.min(box.north, y);
      box.south = Math.max(box.south, y);
    }
    if (closed) path.closePath();
    const key = `${Math.floor((box.west + box.east) / 3200)},${Math.floor((box.north + box.south) / 3200)}`;
    const cell = cells.get(key);
    if (!cell) {
      cells.set(key, { path, ...box });
      continue;
    }
    cell.path.addPath(path);
    cell.west = Math.min(cell.west, box.west);
    cell.east = Math.max(cell.east, box.east);
    cell.north = Math.min(cell.north, box.north);
    cell.south = Math.max(cell.south, box.south);
  }
  return [...cells.values()];
}

/** area: {south, north, west, east} */
export function createMap(root, { area: firstArea, onPick, onHover, onNotice }) {
  const base = document.createElement('div');
  base.className = 'map-base';
  base.tabIndex = 0;
  base.setAttribute('role', 'group');
  base.setAttribute('aria-label', 'Map of Ahmedabad. Arrow keys move it, plus and minus zoom.');
  const streets = document.createElement('canvas');
  const canvas = document.createElement('canvas');
  for (const c of [streets, canvas]) {
    c.className = 'map-canvas';
    c.setAttribute('aria-hidden', 'true');
  }
  base.append(streets);
  const zoomer = document.createElement('div');
  zoomer.className = 'zoomer';
  const button = (text, name, factor) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text });
    b.setAttribute('aria-label', name);
    b.addEventListener('click', () => zoomBy(factor));
    zoomer.append(b);
    return b;
  };
  const closer = button('+', 'Zoom in', 1.7);
  const wider = button('−', 'Zoom out', 1 / 1.7);
  const credit = document.createElement('p');
  credit.className = 'credit';
  const link = Object.assign(document.createElement('a'), { href: 'https://www.openstreetmap.org/copyright', textContent: 'OpenStreetMap' });
  credit.append('© ', link, ' contributors');
  root.append(base, canvas, zoomer, credit);
  const pen = streets.getContext('2d', { alpha: false });

  let city = null;
  let area = firstArea;
  let size = { width: 0, height: 0 };
  let view = { x: 0, y: 0, s: 0.2 }; // the middle of the screen, and pixels per unit
  let moved = false; // once the viewer has moved the map, it stays where they put it
  let resized = true;
  let stale = true;
  let lastTick = 0;
  // At most one of these moves the view: a flight to a place, a zoom under the pointer, a glide after a drag.
  let flight = null;
  let zoom = null;
  let glide = null;

  // -------------------------------------------------------------- view

  function limited({ x, y, s }) {
    const scale = clamp(s, Math.max(FARTHEST, size.width / (EDGE.east - EDGE.west), size.height / (EDGE.south - EDGE.north)), CLOSEST);
    const halfWidth = size.width / 2 / scale;
    const halfHeight = size.height / 2 / scale;
    return { x: clamp(x, EDGE.west + halfWidth, EDGE.east - halfWidth), y: clamp(y, EDGE.north + halfHeight, EDGE.south - halfHeight), s: scale };
  }

  function look(next) {
    view = limited(next);
    stale = true;
  }

  const project = (p) => {
    const { x, y } = world(p);
    return { x: size.width / 2 + (x - view.x) * view.s, y: size.height / 2 + (y - view.y) * view.s };
  };

  /** The view in which the area fills the screen, clear of the key at the bottom. */
  function viewOf({ north, south, west, east }) {
    const a = world({ lat: north, lng: west });
    const b = world({ lat: south, lng: east });
    const side = 28;
    const bottom = size.width > 560 ? 52 : side;
    const s = Math.min((size.width - 2 * side) / (b.x - a.x), (size.height - side - bottom) / (b.y - a.y));
    return limited({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 + (bottom - side) / 2 / s, s });
  }

  function flyTo(to, ms) {
    zoom = glide = null;
    if (calm.matches || !city || !ms) {
      flight = null;
      look(to);
    } else flight = { from: view, to, ms, start: null };
  }

  function fit(next) {
    area = next;
    moved = false;
    if (size.width) flyTo(viewOf(area), 650);
  }

  /** Moves the map sideways just enough that these places are not under the ticket. */
  function reveal(places, left) {
    if (size.width < left + 200) return;
    const goal = flight?.to ?? view;
    const xs = places.map((p) => size.width / 2 + (world(p).x - goal.x) * goal.s);
    const hidden = left + 50 - Math.min(...xs);
    const room = size.width - 40 - Math.max(...xs);
    const shift = Math.min(hidden, Math.max(0, room));
    if (shift > 0) flyTo(limited({ ...goal, x: goal.x - shift / goal.s }), 350);
  }

  /** Zooms while the place under `at` stays under it. */
  function zoomAt(at, s) {
    const next = limited({ ...view, s }).s;
    const dx = at.x - size.width / 2;
    const dy = at.y - size.height / 2;
    look({ x: view.x + dx / view.s - dx / next, y: view.y + dy / view.s - dy / next, s: next });
  }

  function zoomBy(factor, at = { x: size.width / 2, y: size.height / 2 }) {
    moved = true;
    flight = glide = null;
    const goal = limited({ ...view, s: (zoom?.goal ?? view.s) * factor }).s;
    if (calm.matches) zoomAt(at, goal);
    else zoom = { goal, at };
  }

  function step(now) {
    const elapsed = Math.min(50, now - lastTick);
    lastTick = now;
    if (flight) {
      flight.start ??= now;
      const { from, to } = flight;
      const t = Math.min(1, (now - flight.start) / flight.ms);
      const eased = 1 - (1 - t) ** 3;
      const s = from.s * (to.s / from.s) ** eased;
      // Tied to the scale, so that the way there is one straight zoom rather than a swing.
      const f = Math.abs(to.s / from.s - 1) < 0.01 ? eased : (1 / s - 1 / from.s) / (1 / to.s - 1 / from.s);
      look({ x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f, s });
      if (t === 1) flight = null;
    } else if (zoom) {
      const left = Math.log(zoom.goal / view.s);
      const done = Math.abs(left) < 0.002;
      zoomAt(zoom.at, done ? zoom.goal : view.s * Math.exp(left * (1 - Math.exp(-elapsed / 75))));
      if (done) zoom = null;
    } else if (glide) {
      look({ ...view, x: view.x - (glide.x * elapsed) / view.s, y: view.y - (glide.y * elapsed) / view.s });
      const slower = Math.exp(-elapsed / 180);
      glide.x *= slower;
      glide.y *= slower;
      if (Math.hypot(glide.x, glide.y) < 0.02) glide = null;
    }
  }

  /** Call once per frame, before drawing on top. True when the view has changed. */
  function tick(now) {
    if (resized) {
      resized = false;
      size = { width: root.clientWidth, height: root.clientHeight };
      const ratio = window.devicePixelRatio || 1;
      for (const [c, r] of [[streets, Math.min(2, ratio)], [canvas, ratio]]) {
        c.width = Math.round(size.width * r);
        c.height = Math.round(size.height * r);
      }
      canvas.getContext('2d').setTransform(ratio, 0, 0, ratio, 0, 0);
      flight = zoom = glide = null;
      look(moved ? view : viewOf(area));
    }
    step(now);
    if (!stale) return false;
    stale = false;
    if (size.width) drawStreets();
    const { s: widest } = limited({ ...view, s: 0 });
    closer.disabled = view.s >= CLOSEST * 0.999;
    wider.disabled = view.s <= widest * 1.001;
    return true;
  }
  new ResizeObserver(() => { resized = true; }).observe(root);

  // -------------------------------------------------------------- drawing

  function drawStreets() {
    const ratio = streets.width / size.width;
    const { x, y, s } = view;
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.globalAlpha = 1;
    pen.fillStyle = LAND;
    pen.fillRect(0, 0, streets.width, streets.height);
    if (!city) return;

    const reach = { x: size.width / 2 / s + 40, y: size.height / 2 / s + 40 };
    const inView = (b) => b.east > x - reach.x && b.west < x + reach.x && b.south > y - reach.y && b.north < y + reach.y;
    const fill = (shapes, color, alpha = 1) => {
      pen.fillStyle = color;
      pen.globalAlpha = alpha;
      for (const b of shapes) if (inView(b)) pen.fill(b.path);
      pen.globalAlpha = 1;
    };
    const stroke = (shapes, color, pixels) => {
      pen.strokeStyle = color;
      pen.lineWidth = pixels / s;
      // Round ends cost a lot of drawing time, and nobody sees them on a thin line.
      pen.lineCap = pixels > 2.5 ? 'round' : 'butt';
      pen.lineJoin = pixels > 2.5 ? 'round' : 'bevel';
      for (const b of shapes) if (inView(b)) pen.stroke(b.path);
    };

    pen.setTransform(s * ratio, 0, 0, s * ratio, (size.width / 2 - x * s) * ratio, (size.height / 2 - y * s) * ratio);
    fill(city.green, GREEN);
    fill(city.water, WATER);
    const near = clamp((s - 0.16) / 0.14, 0, 1); // houses and kerbs come in as you get closer
    if (near > 0) fill(city.building, BUILDING, near);

    const widths = Object.fromEntries(Object.entries(ROADS).map(([k, r]) => [k, clamp(r.metres * 2 * s, r.min, r.max)]));
    if (near > 0) {
      pen.globalAlpha = near;
      for (const kind of ['small', 'mid', 'major']) stroke(city[kind], KERB, widths[kind] + 1.6);
      pen.globalAlpha = 1;
    }
    stroke(city.rail, RAIL, clamp(5 * s, 1.2, 5));
    for (const kind of ['small', 'mid', 'major']) stroke(city[kind], STREET, widths[kind]);

    pen.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawNames();
  }

  const FONTS = { place: '600 17px Khand, "Arial Narrow", sans-serif', water: '500 17px Khand, "Arial Narrow", sans-serif', street: '500 12px Mukta, system-ui, sans-serif' };
  const textWidths = new Map();
  function widthOf(text, kind) {
    const key = `${kind} ${text}`;
    if (!textWidths.has(key)) {
      pen.font = FONTS[kind];
      textWidths.set(key, pen.measureText(text).width);
    }
    return textWidths.get(key);
  }

  /** Chosen by scale alone, not by what is in view, so that names stay put while the map moves. */
  function drawNames() {
    const { x, y, s } = view;
    const boxes = [];
    pen.textAlign = 'center';
    pen.textBaseline = 'middle';
    pen.lineJoin = 'round';
    pen.lineWidth = 3.5;
    for (const { text, kind, at, angle, room } of city.names) {
      const width = widthOf(text, kind);
      const alpha = room ? clamp((room * s - width - 6) / 24, 0, 1) : 1; // written only where the street is long enough
      if (alpha === 0) continue;
      const halfWidth = (Math.abs(Math.cos(angle)) * width) / 2 + 9;
      const halfHeight = (Math.abs(Math.sin(angle)) * width) / 2 + 11;
      const box = { west: at.x * s - halfWidth, east: at.x * s + halfWidth, north: at.y * s - halfHeight, south: at.y * s + halfHeight };
      if (boxes.some((b) => b.west < box.east && b.east > box.west && b.north < box.south && b.south > box.north)) continue;
      boxes.push(box);
      const px = size.width / 2 + (at.x - x) * s;
      const py = size.height / 2 + (at.y - y) * s;
      if (px < -halfWidth || px > size.width + halfWidth || py < -halfHeight || py > size.height + halfHeight) continue;
      pen.save();
      pen.translate(px, py);
      pen.rotate(angle);
      pen.globalAlpha = alpha;
      pen.font = FONTS[kind];
      pen.fillStyle = kind === 'water' ? WATER_INK : INK;
      pen.strokeStyle = kind === 'water' ? WATER : kind === 'street' ? STREET : LAND;
      pen.strokeText(text, 0, 0.5);
      pen.fillText(text, 0, 0.5);
      pen.restore();
    }
  }
  document.fonts.addEventListener('loadingdone', () => {
    textWidths.clear();
    stale = true;
  });

  // -------------------------------------------------------------- hands

  const fingers = new Map();
  let press = null;
  const pointIn = (e) => {
    const box = base.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  /** The middle of all fingers, and how far apart they are. */
  function grip() {
    const list = [...fingers.values()];
    const x = list.reduce((sum, p) => sum + p.x, 0) / list.length;
    const y = list.reduce((sum, p) => sum + p.y, 0) / list.length;
    return { x, y, spread: list.length > 1 ? Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y) : 0 };
  }

  base.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    base.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, pointIn(e));
    press = fingers.size === 1 ? { ...pointIn(e), dragged: false, speed: { x: 0, y: 0 }, last: e.timeStamp } : { ...press, dragged: true };
    flight = zoom = glide = null;
  });
  base.addEventListener('pointermove', (e) => {
    const p = pointIn(e);
    if (!fingers.has(e.pointerId)) {
      base.classList.toggle('over', onHover(p));
      return;
    }
    if (!press.dragged && Math.hypot(p.x - press.x, p.y - press.y) < 4) return; // still a click
    if (!press.dragged) {
      press.dragged = true;
      base.classList.add('held');
      onHover(null);
    }
    moved = true;
    const before = grip();
    fingers.set(e.pointerId, p);
    const after = grip();
    const elapsed = Math.max(1, e.timeStamp - press.last);
    press.last = e.timeStamp;
    for (const axis of ['x', 'y']) press.speed[axis] = 0.6 * press.speed[axis] + (0.4 * (after[axis] - before[axis])) / elapsed;
    look({ ...view, x: view.x - (after.x - before.x) / view.s, y: view.y - (after.y - before.y) / view.s });
    if (before.spread > 0 && after.spread > 0) zoomAt(after, (view.s * after.spread) / before.spread);
  });
  const release = (e) => {
    if (!fingers.delete(e.pointerId) || fingers.size > 0) return;
    base.classList.remove('held');
    if (e.type === 'pointerup' && !press.dragged) onPick(pointIn(e));
    else if (!calm.matches && e.timeStamp - press.last < 60 && Math.hypot(press.speed.x, press.speed.y) > 0.15) glide = press.speed;
  };
  base.addEventListener('pointerup', release);
  base.addEventListener('pointercancel', release);
  base.addEventListener('pointerleave', () => onHover(null));
  base.addEventListener('dblclick', (e) => zoomBy(2, pointIn(e)));
  base.addEventListener('wheel', (e) => {
    e.preventDefault();
    const pixels = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
    // Pinching on a touchpad arrives as a wheel with Ctrl, in much smaller steps.
    zoomBy(2 ** (-clamp(pixels, -240, 240) / (e.ctrlKey ? 70 : 260)), pointIn(e));
  }, { passive: false });
  base.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const pan = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (pan) {
      moved = true;
      const goal = flight?.to ?? view;
      flyTo(limited({ ...goal, x: goal.x + (pan[0] * 120) / goal.s, y: goal.y + (pan[1] * 120) / goal.s }), 180);
    } else if (e.key === '+' || e.key === '=') zoomBy(1.7);
    else if (e.key === '-') zoomBy(1 / 1.7);
    else return;
    e.preventDefault();
  });

  // -------------------------------------------------------------- the file

  async function load() {
    try {
      const res = await fetch('/demo/ahmedabad.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const file = await res.json();
      city = {
        names: [
          ...file.places.map(([text, x, y]) => ({ text, kind: 'place', at: { x, y }, angle: 0, room: 0 })),
          ...file.rivers.map(([text, x, y, degrees]) => ({ text, kind: 'water', at: { x, y }, angle: (degrees * Math.PI) / 180, room: 0 })),
          ...file.names.map(([text, x, y, degrees, metres]) => ({ text, kind: 'street', at: { x, y }, angle: (degrees * Math.PI) / 180, room: metres * 2 })),
        ],
      };
      for (const kind of ['water', 'green', 'building']) city[kind] = blocks(file[kind], true);
      for (const kind of ['rail', 'small', 'mid', 'major']) city[kind] = blocks(file[kind], false);
      stale = true;
    } catch {
      onNotice('The streets could not be loaded. Positions are still live; reload the page to try again.');
    }
  }
  void load();

  return { canvas, tick, project, fit, reveal, size: () => size, scale: () => view.s };
}
