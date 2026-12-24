import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';
import * as schema from './schema.ts';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: config.DB_POOL_MAX });
// The pool reports errors of idle clients only. Without a listener on each client, a
// connection that drops inside a transaction would end the process.
pool.on('error', (err) => console.error('postgres pool error', err.message));
pool.on('connect', (client) => {
  client.on('error', (err) => console.error('postgres client error', err.message));
});

export const db = drizzle(pool, { schema });
export type Db = typeof db;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

export async function runMigrations(): Promise<void> {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) });
}
