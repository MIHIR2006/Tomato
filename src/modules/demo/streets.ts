import { readFileSync } from 'node:fs';
import type { Point } from '../../lib/geo.ts';

/** The part of public/ahmedabad.json that riders can drive on. See scripts/build-map.ts. */
type StreetFile = { centre: Point; units_per_km: number; major: number[][]; mid: number[][]; small: number[][] };
type Corner = { x: number; y: number; next: Map<number, number> };

const KM_PER_DEGREE = 111.32;
/** Long stretches get extra corners, so that there is one near every door. */
const CORNER_EVERY_KM = 0.04;
/** Wide roads are drawn as two carriageways. A scooter crosses over; without this it would drive on to the next junction. */
const CROSSING_KM = 0.022;

export type Streets = {
  /** The nearest corner that is connected to the rest of the city. */
  snap(p: Point): Point;
  /** The corners to pass on the shortest way, without the start and with the end. */
  route(from: Point, to: Point): Point[];
};

/** Streets as a graph of corners. One-way streets are treated as open both ways. */
export function loadStreets(file: StreetFile): Streets {
  const kmToUnits = file.units_per_km;
  const lngUnits = KM_PER_DEGREE * Math.cos((file.centre.lat * Math.PI) / 180) * kmToUnits;
  const latUnits = KM_PER_DEGREE * kmToUnits;
  const toPoint = (c: Corner): Point => ({ lat: file.centre.lat - c.y / latUnits, lng: file.centre.lng + c.x / lngUnits });

  const corners: Corner[] = [];
  const byPlace = new Map<string, number>();
  const cornerAt = (x: number, y: number): number => {
    const key = `${x},${y}`;
    let id = byPlace.get(key);
    if (id === undefined) {
      id = corners.push({ x, y, next: new Map() }) - 1;
      byPlace.set(key, id);
    }
    return id;
  };
  const link = (a: number, b: number) => {
    if (a === b) return;
    const length = Math.hypot(corners[a]!.x - corners[b]!.x, corners[a]!.y - corners[b]!.y);
    corners[a]!.next.set(b, length);
    corners[b]!.next.set(a, length);
  };
  for (const line of [...file.major, ...file.mid, ...file.small]) {
    let [x, y] = line as [number, number];
    let before = cornerAt(x, y);
    for (let i = 2; i < line.length; i += 2) {
      const pieces = Math.ceil(Math.hypot(line[i]!, line[i + 1]!) / (CORNER_EVERY_KM * kmToUnits));
      for (let k = 1; k <= pieces; k++) {
        const here = cornerAt(Math.round(x + (line[i]! * k) / pieces), Math.round(y + (line[i + 1]! * k) / pieces));
        link(before, here);
        before = here;
      }
      x += line[i]!;
      y += line[i + 1]!;
    }
  }

  const reach = CROSSING_KM * kmToUnits;
  const cells = Map.groupBy(corners.keys(), (id) => `${Math.floor(corners[id]!.x / reach)},${Math.floor(corners[id]!.y / reach)}`);
  corners.forEach(({ x, y }, id) => {
    for (const dx of [-1, 0, 1]) {
      for (const dy of [-1, 0, 1]) {
        for (const other of cells.get(`${Math.floor(x / reach) + dx},${Math.floor(y / reach) + dy}`) ?? []) {
          if (other > id && Math.hypot(corners[other]!.x - x, corners[other]!.y - y) <= reach) link(id, other);
        }
      }
    }
  });

  // Lanes that lead nowhere in this file would strand a rider: keep the largest connected part.
  const seen = new Set<number>();
  let city: number[] = [];
  for (let start = 0; start < corners.length; start++) {
    if (seen.has(start)) continue;
    const part = [start];
    seen.add(start);
    for (let i = 0; i < part.length; i++) {
      for (const n of corners[part[i]!]!.next.keys()) {
        if (seen.has(n)) continue;
        seen.add(n);
        part.push(n);
      }
    }
    if (part.length > city.length) city = part;
  }

  function nearest(p: Point): number {
    const x = (p.lng - file.centre.lng) * lngUnits;
    const y = (file.centre.lat - p.lat) * latUnits;
    let best = city[0]!;
    let bestGap = Infinity;
    for (const id of city) {
      const gap = (corners[id]!.x - x) ** 2 + (corners[id]!.y - y) ** 2;
      if (gap < bestGap) [best, bestGap] = [id, gap];
    }
    return best;
  }

  /** A*, with the straight line as the least that can be left. */
  function route(from: Point, to: Point): Point[] {
    const start = nearest(from);
    const goal = nearest(to);
    const end = corners[goal]!;
    const left = (id: number) => Math.hypot(corners[id]!.x - end.x, corners[id]!.y - end.y);
    const cost = new Map([[start, 0]]);
    const cameFrom = new Map<number, number>();
    const open = new Map([[start, left(start)]]);
    const done = new Set<number>();
    while (open.size > 0) {
      let here = -1;
      let least = Infinity;
      for (const [id, total] of open) if (total < least) [here, least] = [id, total];
      if (here === goal) break;
      open.delete(here);
      done.add(here);
      for (const [n, length] of corners[here]!.next) {
        const total = cost.get(here)! + length;
        if (done.has(n) || total >= (cost.get(n) ?? Infinity)) continue;
        cost.set(n, total);
        cameFrom.set(n, here);
        open.set(n, total + left(n));
      }
    }
    const way = [goal];
    while (cameFrom.has(way[0]!)) way.unshift(cameFrom.get(way[0]!)!);
    return way.map((id) => toPoint(corners[id]!));
  }

  return { snap: (p) => toPoint(corners[nearest(p)]!), route };
}

let ahmedabad: Streets | null = null;
export function ahmedabadStreets(): Streets {
  ahmedabad ??= loadStreets(JSON.parse(readFileSync(new URL('../../../public/ahmedabad.json', import.meta.url), 'utf8')) as StreetFile);
  return ahmedabad;
}
