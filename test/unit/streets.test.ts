import { describe, expect, it } from 'vitest';
import { haversineKm, offsetPoint, type Point } from '../../src/lib/geo.ts';
import { DEMO_CENTRE } from '../../src/modules/demo/city.ts';
import { ahmedabadStreets, loadStreets } from '../../src/modules/demo/streets.ts';

const centre = { lat: 23, lng: 72 };
/** Half metres east and south of the centre. */
const at = (x: number, y: number): Point => ({
  lat: centre.lat - y / (111.32 * 2000),
  lng: centre.lng + x / (111.32 * 2000 * Math.cos((23 * Math.PI) / 180)),
});
const lengthOf = (way: Point[]) => way.slice(1).reduce((km, p, i) => km + haversineKm(way[i]!, p), 0);

describe('street graph', () => {
  // A square block with a detour in the north, and a lane that touches nothing.
  const streets = loadStreets({
    centre,
    units_per_km: 2000,
    major: [[0, 0, 1000, 0]],
    mid: [[1000, 0, 0, 1000]],
    small: [[0, 0, 0, -2000, 1000, 0, 0, 2000], [400, 500, 100, 0]],
  });
  const near = (a: Point, b: Point) => haversineKm(a, b) < 0.003;

  it('drives round the block by the shorter side', () => {
    const way = streets.route(at(0, 0), at(1000, 1000));
    expect(near(way[0]!, at(0, 0)) && near(way.at(-1)!, at(1000, 1000))).toBe(true);
    expect(way.some((p) => near(p, at(1000, 0)))).toBe(true);
    expect(lengthOf(way)).toBeCloseTo(1, 1);
  });

  it('never sends anyone to a lane without a connection', () => {
    expect(haversineKm(streets.snap(at(420, 500)), at(400, 500))).toBeGreaterThan(0.1);
  });

  it('crosses a wide road instead of driving to the next junction', () => {
    const wide = loadStreets({ centre, units_per_km: 2000, major: [[0, 0, 4000, 0], [0, 30, 4000, 0], [0, 0, 0, 30]], mid: [], small: [] });
    expect(lengthOf(wide.route(at(3000, 0), at(3000, 30)))).toBeLessThan(0.05);
  });

  it('has nowhere to go when already there', () => {
    expect(streets.route(at(0, 0), at(3, 2))).toHaveLength(1);
  });
});

describe('Ahmedabad', () => {
  const streets = ahmedabadStreets();
  const spots = Array.from({ length: 24 }, (_, i) => offsetPoint(DEMO_CENTRE, 0.15 + (i % 6) * 0.15, i * 137.5));

  it('has a street close to every place the demo uses', () => {
    for (const p of spots) expect(haversineKm(p, streets.snap(p))).toBeLessThan(0.12);
  });

  it('connects all of them without wild detours', () => {
    const detours: number[] = [];
    for (const a of spots) {
      for (const b of spots) {
        const [from, to] = [streets.snap(a), streets.snap(b)];
        const way = streets.route(from, to);
        expect(way[0]).toEqual(from);
        expect(way.at(-1)).toEqual(to);
        if (haversineKm(from, to) > 0.2) detours.push(lengthOf(way) / haversineKm(from, to));
      }
    }
    const typical = detours.toSorted((a, b) => a - b)[detours.length >> 1]!;
    expect(typical).toBeLessThan(1.4);
    expect(Math.max(...detours)).toBeLessThan(3);
  });
});
