import pg from 'pg';
import { afterAll } from 'vitest';

const admin = new pg.Client({ connectionString: process.env.TEST_ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${process.env.TEST_DB_NAME}`).catch((err: { code?: string }) => {
  if (err.code !== '42P04') throw err; // already exists
});
await admin.end();

const { pool, runMigrations } = await import('../src/db/client.ts');
const { redis } = await import('../src/redis.ts');
await runMigrations();
await pool.query('TRUNCATE users, riders, orders, offers, order_events, payment_events RESTART IDENTITY CASCADE');
await redis.flushdb();

afterAll(async () => {
  await redis.quit().catch(() => {});
  await pool.end();
});
