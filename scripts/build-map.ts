/**
 * Turns an OpenStreetMap extract into public/ahmedabad.json, the base map of /demo.
 *
 *   curl -A "street-map-build/1.0" --data-urlencode data@scripts/map-query.txt https://overpass-api.de/api/interpreter -o streets.json
 *   node scripts/build-map.ts streets.json
 *
 * The page draws its streets from this one small file, so nothing is fetched while
 * moving or zooming. Coordinates are whole half metres from the centre, y pointing
 * south; each line is [x, y, dx, dy, dx, dy, ...].
 *
 * Data © OpenStreetMap contributors, available under the Open Database License.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

type LatLng = { lat: number; lon: number };
type Tags = Record<string, string>;
type Member = { type: string; role: string; geometry?: Array<LatLng | null> };
type Element = LatLng & { type: 'node' | 'way' | 'relation'; id: number; tags?: Tags; nodes?: number[]; geometry?: LatLng[]; members?: Member[] };
type P = [x: number, y: number];

const CENTRE = { lat: 23.0262, lng: 72.5609 }; // Law Garden
const BOX = { south: 23.006, north: 23.048, west: 72.532, east: 72.592 };
const UNITS_PER_KM = 2000;
const KM_PER_DEGREE = 111.32;
const cos = Math.cos((CENTRE.lat * Math.PI) / 180);

const input = process.argv[2];
if (!input) throw new Error('Usage: node scripts/build-map.ts <overpass-answer.json>');
const { elements, osm3s } = JSON.parse(readFileSync(input, 'utf8')) as { elements: Element[]; osm3s: { timestamp_osm_base: string } };

const toXY = (p: LatLng): P => [
  Math.round((p.lon - CENTRE.lng) * KM_PER_DEGREE * cos * UNITS_PER_KM),
  Math.round((CENTRE.lat - p.lat) * KM_PER_DEGREE * UNITS_PER_KM),
];
const [west, north] = toXY({ lat: BOX.north, lon: BOX.west });
const [east, south] = toXY({ lat: BOX.south, lon: BOX.east });
const box = [west, north, east, south] as const;
const MARGIN = 200;
const inside = ([x, y]: P) => x >= west - MARGIN && x <= east + MARGIN && y >= north - MARGIN && y <= south + MARGIN;

// ---------------------------------------------------------------- shapes

const distance = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function offLine(p: P, a: P, b: P): number {
  const length = distance(a, b);
  if (length === 0) return distance(p, a);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / length ** 2));
  return distance(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
}

/** Douglas-Peucker: drops points that lie within `tolerance` of the line without them. */
function simplify(points: P[], tolerance: number): P[] {
  if (points.length < 3) return points;
  let worst = 0;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const gap = offLine(points[i]!, points[0]!, points.at(-1)!);
    if (gap > worst) [worst, index] = [gap, i];
  }
  if (worst <= tolerance) return [points[0]!, points.at(-1)!];
  return [...simplify(points.slice(0, index + 1), tolerance), ...simplify(points.slice(index), tolerance).slice(1)];
}

/** Sutherland-Hodgman, against the box and its margin. */
function clipRing(ring: P[]): P[] {
  const edges: Array<[axis: 0 | 1, limit: number, sign: 1 | -1]> = [
    [0, west - MARGIN, 1], [0, east + MARGIN, -1], [1, north - MARGIN, 1], [1, south + MARGIN, -1],
  ];
  return edges.reduce((points, [axis, limit, sign]) => {
    const keeps = (p: P) => (p[axis] - limit) * sign >= 0;
    return points.flatMap((p, i) => {
      const before = points.at(i - 1)!;
      if (keeps(p) && keeps(before)) return [p];
      if (!keeps(p) && !keeps(before)) return [];
      const t = (limit - before[axis]) / (p[axis] - before[axis]);
      const cut: P = [Math.round(before[0] + (p[0] - before[0]) * t), Math.round(before[1] + (p[1] - before[1]) * t)];
      return keeps(p) ? [cut, p] : [cut];
    });
  }, ring);
}

/** Joins lines that share an end into longer ones. */
function join(lines: P[][]): P[][] {
  const same = (a: P, b: P) => a[0] === b[0] && a[1] === b[1];
  const rest = lines.map((l) => [...l]);
  const chains: P[][] = [];
  while (rest.length > 0) {
    let chain = rest.pop()!;
    for (let i = 0; i < rest.length; i++) {
      const next = rest[i]!;
      if (same(chain.at(-1)!, next[0]!)) chain = [...chain, ...next.slice(1)];
      else if (same(chain.at(-1)!, next.at(-1)!)) chain = [...chain, ...next.toReversed().slice(1)];
      else if (same(chain[0]!, next.at(-1)!)) chain = [...next, ...chain.slice(1)];
      else if (same(chain[0]!, next[0]!)) chain = [...next.toReversed(), ...chain.slice(1)];
      else continue;
      rest.splice(i, 1);
      i = -1;
    }
    chains.push(chain);
  }
  return chains;
}

const encode = (points: P[]) => points.flatMap(([x, y], i) => (i === 0 ? [x, y] : [x - points[i - 1]![0], y - points[i - 1]![1]]));
const area = (ring: P[]) => Math.abs(ring.reduce((sum, [x, y], i) => sum + x * ring.at(i - 1)![1] - ring.at(i - 1)![0] * y, 0)) / 2;

function ring(points: P[], tolerance: number): number[] | null {
  const clipped = simplify(clipRing(points), tolerance);
  return clipped.length > 3 && area(clipped) > 200 ? encode(clipped) : null;
}

// ---------------------------------------------------------------- streets

const ROADS: Record<string, 'major' | 'mid' | 'small'> = {
  motorway: 'major', trunk: 'major', primary: 'major', secondary: 'major', tertiary: 'mid',
  unclassified: 'small', residential: 'small', living_street: 'small', pedestrian: 'small',
};
const ways = elements.filter((e) => e.type === 'way' && e.geometry && e.tags);
const roads = ways.flatMap((w) => {
  const kind = ROADS[w.tags!.highway?.replace('_link', '') ?? ''];
  return kind && w.tags!.area !== 'yes' ? [{ kind, nodes: w.nodes!, points: w.geometry!.map(toXY), tags: w.tags! }] : [];
});

// Riders turn at junctions, so those points have to survive.
const uses = new Map<number, number>();
for (const r of roads) for (const n of r.nodes) uses.set(n, (uses.get(n) ?? 0) + 1);

const lines: Record<'major' | 'mid' | 'small', number[][]> = { major: [], mid: [], small: [] };
for (const r of roads) {
  const kept: P[] = [r.points[0]!];
  let from = 0;
  for (let i = 1; i < r.points.length; i++) {
    if (i < r.points.length - 1 && uses.get(r.nodes[i]!)! < 2) continue;
    kept.push(...simplify(r.points.slice(from, i + 1), 2).slice(1));
    from = i;
  }
  let run: P[] = [];
  const end = () => {
    if (run.length > 1) lines[r.kind].push(encode(run));
    run = [];
  };
  for (const p of kept) {
    if (!inside(p)) end();
    else if (!run.length || distance(run.at(-1)!, p) > 0) run.push(p);
  }
  end();
}

// ---------------------------------------------------------------- names

const latin = (tags: Tags) => [tags['name:en'], tags.name].find((n) => n && /^[\x20-\x7e]+$/.test(n));

type Name = [text: string, x: number, y: number, degrees: number, metres: number, rank: number];
const names: Name[] = [];
const byName = new Map<string, { kind: 'major' | 'mid' | 'small'; lines: P[][] }>();
for (const r of roads) {
  const name = latin(r.tags);
  if (!name) continue;
  const entry = byName.get(name) ?? { kind: r.kind, lines: [] };
  entry.lines.push(r.points);
  byName.set(name, entry);
}
for (const [name, { kind, lines: parts }] of byName) {
  const placed: P[] = [];
  for (const chain of join(parts).map((c) => simplify(c, 4))) {
    // Straight enough to write along: no point more than 5 m off.
    const stretches: Array<{ a: P; b: P; length: number }> = [];
    for (let i = 0; i < chain.length - 1; ) {
      let j = i + 1;
      while (j + 1 < chain.length && chain.slice(i + 1, j + 1).every((p) => offLine(p, chain[i]!, chain[j + 1]!) < 10)) j++;
      stretches.push({ a: chain[i]!, b: chain[j]!, length: distance(chain[i]!, chain[j]!) });
      i = j;
    }
    for (const s of stretches.toSorted((a, b) => b.length - a.length)) {
      if (s.length < 160) break;
      const pieces = Math.max(1, Math.round(s.length / 1400));
      for (let k = 0; k < pieces; k++) {
        const f = (k + 0.5) / pieces;
        const mid: P = [Math.round(s.a[0] + (s.b[0] - s.a[0]) * f), Math.round(s.a[1] + (s.b[1] - s.a[1]) * f)];
        if (mid[0] < west || mid[0] > east || mid[1] < north || mid[1] > south || placed.some((p) => distance(p, mid) < 900)) continue;
        placed.push(mid);
        let degrees = (Math.atan2(s.b[1] - s.a[1], s.b[0] - s.a[0]) * 180) / Math.PI;
        if (degrees > 90) degrees -= 180;
        if (degrees <= -90) degrees += 180;
        names.push([name, ...mid, Math.round(degrees), Math.round(s.length / pieces / 2), { major: 0, mid: 1, small: 2 }[kind]]);
      }
    }
  }
}
names.sort((a, b) => a[5] - b[5] || b[4] - a[4]);

/** Spellings on this map that differ from the usual ones. */
const SPELLING: Record<string, string> = { 'Manel Chowk': 'Manek Chowk', 'Historic City of Ahmadabad': 'Old city', 'Gulbai tekra': 'Gulbai Tekra', 'Jivraj park': 'Jivraj Park' };
const places = elements
  .filter((e) => e.type === 'node' && e.tags?.place)
  .flatMap((e): Array<[string, number, number]> => {
    const name = latin(e.tags!);
    const at = toXY(e);
    return name && inside(at) ? [[SPELLING[name] ?? name, ...at]] : [];
  });

// ---------------------------------------------------------------- areas

const isWater = (t: Tags) => t.natural === 'water' || t.waterway === 'riverbank';
const isGreen = (t: Tags) => /^(park|garden|pitch|stadium)$/.test(t.leisure ?? '') || /^(grass|forest|recreation_ground)$/.test(t.landuse ?? '');
const areasOf = (test: (t: Tags) => boolean, tolerance: number) =>
  ways.filter((w) => test(w.tags!)).map((w) => ring(w.geometry!.map(toXY), tolerance)).filter((r) => r !== null);

const water = areasOf(isWater, 3);
for (const r of elements.filter((e) => e.type === 'relation' && e.tags && isWater(e.tags))) {
  const parts = (r.members ?? []).filter((m) => m.type === 'way' && m.geometry).map((m) => m.geometry!.filter((p) => p !== null).map(toXY));
  for (const closed of join(parts)) {
    const outline = ring(closed, 3);
    if (outline) water.push(outline);
  }
}

/** The river has no name in the extract: write it along the middle of the largest water. */
const decode = (line: number[]) => line.reduce<P[]>((points, v, i) => {
  if (i % 2) points.push([line[i - 1]! + (points.at(-1)?.[0] ?? 0), v + (points.at(-1)?.[1] ?? 0)]);
  return points;
}, []);
const river = water.map(decode).toSorted((a, b) => area(b) - area(a))[0]!;
function middleAt(y: number): number {
  const xs = river.flatMap((p, i) => {
    const q = river.at(i - 1)!;
    return p[1] > y === q[1] > y ? [] : [q[0] + ((p[0] - q[0]) * (y - q[1])) / (p[1] - q[1])];
  });
  return (Math.min(...xs) + Math.max(...xs)) / 2;
}
const rivers = [-3000, -400, 2000].map((y) => {
  const lean = (Math.atan2(200, middleAt(y + 100) - middleAt(y - 100)) * 180) / Math.PI;
  return ['Sabarmati', Math.round(middleAt(y)), y, Math.round(lean > 90 ? lean - 180 : lean)] as const;
});
const green = areasOf(isGreen, 3);
const building = areasOf((t) => Boolean(t.building), 2);
const rail = ways
  .filter((w) => w.tags!.railway && !w.tags!.service && w.tags!.tunnel !== 'yes')
  .flatMap((w) => {
    const points = simplify(w.geometry!.map(toXY), 3).filter(inside);
    return points.length > 1 ? [encode(points)] : [];
  });

const map = {
  source: '© OpenStreetMap contributors, Open Database License (ODbL) 1.0, https://www.openstreetmap.org/copyright',
  date: osm3s.timestamp_osm_base.slice(0, 10),
  centre: CENTRE, units_per_km: UNITS_PER_KM, box,
  water, green, building, rail, ...lines, names, places, rivers,
};
const text = JSON.stringify(map);
writeFileSync(new URL('../public/ahmedabad.json', import.meta.url), text);
console.log(Object.entries(map).filter(([, v]) => Array.isArray(v)).map(([k, v]) => `${k} ${(v as unknown[]).length}`).join(', '));
console.log(`${Math.round(text.length / 1024)} KB, ${Math.round(gzipSync(text).length / 1024)} KB with gzip`);
