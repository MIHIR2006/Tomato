import { config } from '../../config.ts';
import { riderChannel, RIDERS_ONLINE_CHANNEL, type RiderMovedMessage, type RiderOnlineMessage } from '../../lib/events.ts';
import type { Point } from '../../lib/geo.ts';
import { redis } from '../../redis.ts';

export type RiderLocation = Point & { rider_id: string; seen_at: string; online: boolean };
export type NearbyRider = Point & { rider_id: string; distance_km: number; seen_ms_ago: number };

/** Searchable positions of riders believed to be online. */
const GEO = 'riders:geo';
/** Sorted set, score = last ping in ms. The only source of truth for online or offline. */
const SEEN = 'riders:seen';
/** Hash of "lat,lng": the exact last position, kept after a rider goes offline. */
const LAST = 'riders:last';

export const isOnline = (seenAtMs: number, now = Date.now()) => now - seenAtMs < config.RIDER_OFFLINE_AFTER_MS;

/**
 * One round trip, no Postgres, and nothing grows: each ping overwrites the last one.
 * ZADD goes before GEOADD so that a sweep landing between the two already sees
 * the fresh score and leaves the new position alone.
 */
export async function recordLocation(riderId: string, p: Point): Promise<RiderLocation> {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const moved: RiderMovedMessage = { kind: 'rider', rider_id: riderId, lat: p.lat, lng: p.lng, at };
  const replies = await redis
    .pipeline()
    .zadd(SEEN, now, riderId)
    .geoadd(GEO, p.lng, p.lat, riderId)
    .hset(LAST, riderId, `${p.lat},${p.lng}`)
    .publish(riderChannel(riderId), JSON.stringify(moved))
    .exec();
  const failed = replies?.find(([err]) => err)?.[0];
  if (failed) throw failed;
  // GEOADD answers 1 only when the rider was not in the index: orders may be waiting for them.
  if (replies?.[1]?.[1] === 1) {
    const online: RiderOnlineMessage = { kind: 'rider-online', rider_id: riderId, lat: p.lat, lng: p.lng };
    await redis.publish(RIDERS_ONLINE_CHANNEL, JSON.stringify(online));
  }
  return { rider_id: riderId, lat: p.lat, lng: p.lng, seen_at: at, online: true };
}

/** Last known position even when offline; null when the rider never pinged. */
export async function getRiderLocation(riderId: string): Promise<RiderLocation | null> {
  const [last, seen] = await Promise.all([redis.hget(LAST, riderId), redis.zscore(SEEN, riderId)]);
  if (last === null || seen === null) return null;
  const [lat, lng] = last.split(',').map(Number) as [number, number];
  const seenAtMs = Number(seen);
  return { rider_id: riderId, lat, lng, seen_at: new Date(seenAtMs).toISOString(), online: isOnline(seenAtMs) };
}

/** Online riders only (seen within RIDER_OFFLINE_AFTER_MS), nearest first. */
export async function findNearbyRiders(near: Point, radiusKm: number, limit: number): Promise<NearbyRider[]> {
  if (limit <= 0) return [];
  // Silent riders stay in the index until the next sweep and can fill up the
  // nearest COUNT, so ask for a few spare ones and widen when that is not enough.
  for (let count = limit + 20; ; count *= 4) {
    const hits = (await redis.geosearch(
      GEO, 'FROMLONLAT', near.lng, near.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', count, 'WITHCOORD', 'WITHDIST',
    )) as Array<[id: string, distance: string, position: [lng: string, lat: string]]>;
    if (hits.length === 0) return [];

    const seen = await redis.zmscore(SEEN, ...hits.map(([id]) => id));
    const now = Date.now();
    const online = hits.flatMap(([id, distance, [lng, lat]], i) => {
      if (seen[i] == null || !isOnline(Number(seen[i]), now)) return [];
      return {
        rider_id: id,
        lat: Number(lat),
        lng: Number(lng),
        distance_km: Number(distance),
        seen_ms_ago: Math.max(0, now - Number(seen[i])),
      };
    });
    if (online.length >= limit || hits.length < count) return online.slice(0, limit);
  }
}

export async function countOnlineRiders(): Promise<number> {
  return redis.zcount(SEEN, `(${Date.now() - config.RIDER_OFFLINE_AFTER_MS}`, '+inf');
}

// Reading the scores and removing has to be one step, or a rider who pings in
// between would vanish from the index while online.
const SWEEP = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local removed = 0
for i = 1, #ids, 1000 do
  removed = removed + redis.call('ZREM', KEYS[2], unpack(ids, i, math.min(i + 999, #ids)))
end
return removed`;

/** Removes silent riders from the GEO index and returns how many. Last position and last seen stay. */
export async function sweepOfflineRiders(): Promise<number> {
  return Number(await redis.eval(SWEEP, 2, SEEN, GEO, Date.now() - config.RIDER_OFFLINE_AFTER_MS));
}

/** Periodically drops riders silent for RIDER_OFFLINE_AFTER_MS from the GEO index. */
export function startPresenceSweeper(intervalMs = 5_000): { close(): Promise<void> } {
  let running: Promise<void> | null = null;
  const timer = setInterval(() => {
    running ??= sweepOfflineRiders()
      .then(() => {}, (err: Error) => console.error('presence sweep failed', err.message))
      .finally(() => { running = null; });
  }, intervalMs);
  return {
    async close() {
      clearInterval(timer);
      await running;
    },
  };
}
