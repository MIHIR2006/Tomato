import { buildApp } from './app.ts';
import { config } from './config.ts';
import { pool, runMigrations } from './db/client.ts';
import { seedAdmin } from './modules/auth/service.ts';
import { closeDispatchQueue } from './modules/dispatch/queue.ts';
import { startDispatchWorker } from './modules/dispatch/worker.ts';
import { startPresenceSweeper } from './modules/riders/location.ts';
import { closeHub } from './modules/tracking/hub.ts';
import { redis } from './redis.ts';

await runMigrations();
await seedAdmin();

const stops: Array<() => Promise<unknown>> = [];

if (config.ROLE !== 'worker') {
  const app = await buildApp();
  await app.listen({ port: config.PORT, host: '::' });
  stops.push(() => app.close());
}
if (config.ROLE !== 'api') {
  const worker = await startDispatchWorker();
  const presence = startPresenceSweeper();
  stops.push(() => worker.close(), () => presence.close());
  console.log('dispatch worker running');
}

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: shutting down`);
  setTimeout(() => process.exit(1), 10_000).unref();
  await Promise.allSettled(stops.map((stop) => stop()));
  await Promise.allSettled([closeDispatchQueue(), closeHub()]);
  await Promise.allSettled([redis.quit(), pool.end()]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
