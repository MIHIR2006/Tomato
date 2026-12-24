// The base map. Starts with a plain projection that needs no network, and swaps
// to Leaflet once it has loaded. Everything that moves is drawn by demo.js on one
// canvas on top, through project(), so both look and behave the same.

const LEAFLET = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/';
const LEAFLET_JS = 'sha512-puJW3E/qXDqYp9IfhAI54BJEaWIfloJ7JWs7OeD5i6ruC9JZL1gERT1wjtwXFlh7CjE7ZJ+/vcRZRkIYIb6p4g==';
const LEAFLET_CSS = 'sha512-h9FcoyWjHcOcmEVkxOfTLnmZFWIH0iZhZT1H2TbOq55xssQGEJHEaIm+PgoUaZbRvQTNTluNOEfb1ZRy6D3BOw==';
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const KM_PER_DEGREE = 111.32;
const calm = matchMedia('(prefers-reduced-motion: reduce)');

function load(tag, attributes) {
  return new Promise((resolve, reject) => {
    const el = Object.assign(document.createElement(tag), attributes);
    el.onload = resolve;
    el.onerror = () => reject(new Error(`could not load ${attributes.src ?? attributes.href}`));
    document.head.append(el);
  });
}

export function loadFonts() {
  load('link', {
    rel: 'stylesheet',
    href: 'https://fonts.googleapis.com/css2?family=Khand:wght@500;600&family=Mukta:wght@400;500;600&display=swap',
  }).catch(() => {}); // the fallback fonts stay
}

/** bounds: {south, north, west, east} */
export function createMap(root, { bounds, onPick, onHover, onChange, onNotice, onReady }) {
  const base = document.createElement('div');
  base.className = 'map-base';
  const canvas = document.createElement('canvas');
  canvas.className = 'map-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  root.append(base, canvas);

  let area = bounds;
  let size = { width: 0, height: 0 };
  let leaflet = null;
  let moved = false; // once the viewer has moved the map, it stays where they put it

  const flatScale = () => {
    const cos = Math.cos(((area.north + area.south) / 2) * (Math.PI / 180));
    const kmWide = (area.east - area.west) * KM_PER_DEGREE * cos;
    const kmHigh = (area.north - area.south) * KM_PER_DEGREE;
    return { cos, px: Math.min((size.width - 60) / kmWide, (size.height - 80) / kmHigh) };
  };

  function project(p) {
    if (leaflet) return leaflet.latLngToContainerPoint([p.lat, p.lng]);
    const { cos, px } = flatScale();
    return {
      x: size.width / 2 + (p.lng - (area.west + area.east) / 2) * KM_PER_DEGREE * cos * px,
      y: size.height / 2 - (p.lat - (area.south + area.north) / 2) * KM_PER_DEGREE * px,
    };
  }

  /** Without tiles: a grid of 250 m squares, so that distances still mean something. */
  function drawBackground(ctx) {
    if (leaflet) return;
    const step = flatScale().px / 4;
    if (!(step > 4)) return;
    ctx.strokeStyle = '#cbd9cf';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = (size.width / 2) % step; x < size.width; x += step) ctx.rect(Math.round(x) + 0.5, -1, 0, size.height + 2);
    for (let y = (size.height / 2) % step; y < size.height; y += step) ctx.rect(-1, Math.round(y) + 0.5, size.width + 2, 0);
    ctx.stroke();
  }

  function show() {
    leaflet?.fitBounds([[area.south, area.west], [area.north, area.east]], {
      animate: false,
      paddingTopLeft: [28, 28],
      paddingBottomRight: [28, size.width > 560 ? 52 : 28], // above the key
    });
    onChange();
  }
  function fit(next) {
    area = next;
    moved = false;
    show();
  }

  /** Moves the map sideways just enough that these places are not under the ticket. */
  function reveal(places, left) {
    if (!leaflet || size.width < left + 200) return;
    const xs = places.map((p) => project(p).x);
    const hidden = left + 50 - Math.min(...xs);
    const room = size.width - 40 - Math.max(...xs);
    const shift = Math.min(hidden, Math.max(0, room));
    if (shift > 0) leaflet.panBy([-shift, 0], { animate: !calm.matches, duration: 0.3 });
  }

  function resize() {
    size = { width: root.clientWidth, height: root.clientHeight };
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(size.width * ratio);
    canvas.height = Math.round(size.height * ratio);
    canvas.getContext('2d').setTransform(ratio, 0, 0, ratio, 0, 0);
    leaflet?.invalidateSize({ animate: false });
    if (moved) onChange();
    else show();
  }
  new ResizeObserver(resize).observe(root);
  resize();

  base.addEventListener('click', (e) => {
    if (leaflet) return;
    const box = base.getBoundingClientRect();
    onPick({ x: e.clientX - box.left, y: e.clientY - box.top });
  });
  base.addEventListener('pointermove', (e) => {
    const box = base.getBoundingClientRect();
    base.classList.toggle('over', onHover({ x: e.clientX - box.left, y: e.clientY - box.top }));
  });
  base.addEventListener('pointerleave', () => onHover(null));

  async function upgrade() {
    try {
      await Promise.all([
        load('link', { rel: 'stylesheet', href: `${LEAFLET}leaflet.min.css`, integrity: LEAFLET_CSS, crossOrigin: 'anonymous' }),
        load('script', { src: `${LEAFLET}leaflet.min.js`, integrity: LEAFLET_JS, crossOrigin: 'anonymous' }),
      ]);
    } catch {
      onNotice('The street map could not be loaded. Positions are still live; one square is 250 m.');
      return;
    }
    const L = window.L;
    const map = L.map(base, { zoomControl: false, zoomAnimation: false, zoomSnap: 0.25, scrollWheelZoom: true, attributionControl: false });
    L.control.attribution({ position: 'bottomright', prefix: false }).addAttribution(ATTRIBUTION).addTo(map);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    let tiles = 0;
    let failed = 0;
    L.tileLayer(TILES, { maxZoom: 19 })
      .on('tileload', () => {
        if (++tiles === 1) onNotice('');
      })
      .on('tileerror', () => {
        if (tiles === 0 && ++failed === 3) onNotice('Street tiles are not loading. Positions are still live.');
      })
      .addTo(map);
    map.on('move zoom viewreset', onChange);
    map.on('dragstart', () => { moved = true; });
    base.addEventListener('wheel', () => { moved = true; }, { passive: true });
    base.querySelector('.leaflet-control-zoom').addEventListener('click', () => { moved = true; });
    map.on('click', (e) => onPick(e.containerPoint));
    leaflet = map;
    fit(area);
    onReady();
  }
  void upgrade();

  return { canvas, project, drawBackground, fit, reveal, size: () => size };
}
