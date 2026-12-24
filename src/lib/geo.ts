import { z } from 'zod';

export type Point = { lat: number; lng: number };

const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in km. */
export function haversineKm(a: Point, b: Point): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Point `km` away from `from` at `bearingDeg`. Good enough at city scale. */
export function offsetPoint(from: Point, km: number, bearingDeg: number): Point {
  const dLat = (km / 111.32) * Math.cos(rad(bearingDeg));
  const dLng = (km / (111.32 * Math.cos(rad(from.lat)))) * Math.sin(rad(bearingDeg));
  return { lat: from.lat + dLat, lng: from.lng + dLng };
}

/** Accepts lat/latitude and lng/lon/longitude, always yields {lat, lng}. */
function normalisePoint(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  return { ...o, lat: o.lat ?? o.latitude, lng: o.lng ?? o.lon ?? o.longitude };
}

// Redis GEO cannot index beyond +-85.05 degrees latitude.
export const PointFields = {
  lat: z.number().min(-85.05).max(85.05),
  lng: z.number().min(-180).max(180),
};
export const PointInput = z.preprocess(normalisePoint, z.object(PointFields));
