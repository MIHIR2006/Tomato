// Failure drill: runs the simulator against a private API and worker while the
// worker is killed, Postgres drops every connection and Redis loses everything,
// then checks that no order was lost or assigned twice.
//
// Needs Docker and the Postgres from docker-compose. It only touches what it
// creates: the container tomato-chaos-redis and the database tomato_chaos.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';

const CONTAINER = 'tomato-chaos-redis';
const DATABASE = 'tomato_chaos';
const REDIS_PORT = 6390;
const API_PORT = 3190;
const RIDERS = 40;
const ORDERS = 120;
const SECONDS = 35;
const PG_BASE = 'postgres://tomato:tomato@localhost:5432';
const BASE = `http://127.0.0.1:${API_PORT}`;
const SECRET = 'whsec_aiopen_r2_test';

const root = fileURLToPath(new URL('..', import.meta.url));
const logPath = join(tmpdir(), 'tomato-chaos.log');
const log = createWriteStream(logPath);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const docker = (...args: string[]) => promisify(execFile)('docker', args, { timeout: 30_000 });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: 'development',
  LOG_LEVEL: 'warn',
  DATABASE_URL: `${PG_BASE}/${DATABASE}`,
  DB_POOL_MAX: '15',
  REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}`,
  JWT_SECRET: 'chaos-drill-secret-not-for-production',
  PAYMENT_WEBHOOK_SECRET: SECRET,
  EVAL_HOOKS_ENABLED: 'true',
  PORT: String(API_PORT),
  GEMINI_API_KEY: '',
  ANTHROPIC_API_KEY: '',
};

const children = new Set<ChildProcess>();
/** Exits we did not ask for. */
const died: string[] = [];
const serverErrors: string[] = [];
let stopping = false;
let created = false;

type Proc = { child: ChildProcess; lines: string[]; killed: boolean };

function start(name: string, args: string[], extra: NodeJS.ProcessEnv, echo = false): Proc {
  const child = spawn(process.execPath, args, { cwd: root, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  const proc: Proc = { child, lines: [], killed: false };
  children.add(child);
  for (const stream of [child.stdout!, child.stderr!]) {
    createInterface({ input: stream }).on('line', (line) => {
      proc.lines.push(line);
      log.write(`[${name}] ${line}\n`);
      if (echo) console.log(`  | ${line}`);
      else if (/error|failed|"level":[56]0/i.test(line)) serverErrors.push(`[${name}] ${line}`);
    });
  }
  child.on('exit', (code, signal) => {
    children.delete(child);
    if (!echo && !proc.killed && !stopping) died.push(`${name} exited on its own (${signal ?? code})`);
  });
  return proc;
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const healthy = async () => (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) }).catch(() => null))?.ok === true;

async function startRedis(): Promise<void> {
  await docker('run', '-d', '--rm', '--name', CONTAINER, '-p', `127.0.0.1:${REDIS_PORT}:6379`,
    'redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no');
  await until('redis', () => docker('exec', CONTAINER, 'redis-cli', 'ping').then((r) => r.stdout.includes('PONG'), () => false));
}

async function sql<T extends pg.QueryResultRow>(database: string, text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: `${PG_BASE}/${database}` });
  client.on('error', () => {});
  await client.connect();
  try {
    return (await client.query<T>(text)).rows;
  } finally {
    await client.end();
  }
}

let cleaning: Promise<void> | null = null;
function cleanup(): Promise<void> {
  stopping = true;
  cleaning ??= (async () => {
    const exits = [...children].map((c) => new Promise((r) => c.once('exit', r)));
    for (const child of children) child.kill('SIGKILL');
    await Promise.race([Promise.all(exits), sleep(3000)]);
    await docker('rm', '-f', CONTAINER).catch(() => {});
    if (created) {
      await sql('postgres', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch((err: Error) =>
        console.error(`could not drop ${DATABASE}: ${err.message}`),
      );
    }
  })();
  return cleaning;
}

async function quit(code: number): Promise<never> {
  await cleanup();
  await new Promise<void>((r) => log.end(r));
  await sleep(100);
  process.exit(code);
}

type Failure = { name: string; at: number };

async function drill(): Promise<boolean> {
  if (await healthy()) throw new Error(`something already answers on port ${API_PORT}`);
  console.log('setting up: private Redis, database, API and worker');
  await docker('rm', '-f', CONTAINER).catch(() => {});
  await startRedis();
  await sql('postgres', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await sql('postgres', `CREATE DATABASE ${DATABASE}`);
  created = true;

  const api = start('api', ['src/main.ts'], { ROLE: 'api' });
  await until('the API', healthy);
  const startWorker = async () => {
    const worker = start('worker', ['src/main.ts'], { ROLE: 'worker' });
    await until('the worker', () => worker.lines.some((l) => l.includes('dispatch worker running')));
    return worker;
  };
  let worker = await startWorker();

  const sim = start('sim', ['scripts/simulate.ts', '--base', BASE, '--riders', String(RIDERS), '--orders', String(ORDERS),
    '--seconds', String(SECONDS), '--secret', SECRET], {}, true);
  const simDone = new Promise<number | null>((r) => sim.child.once('exit', (code) => r(code)));
  await until('the simulator', () => sim.lines.some((l) => l.includes('riders,')));
  const t0 = Date.now();
  const failures: Failure[] = [];
  const at = (s: number) => sleep(Math.max(0, t0 + s * 1000 - Date.now()));
  const announce = (name: string, what: string) => {
    failures.push({ name, at: Date.now() });
    console.log(`>>> ${((Date.now() - t0) / 1000).toFixed(0)} s: ${what}`);
  };

  await at(8);
  announce('worker killed', 'killing the dispatch worker');
  worker.killed = true;
  worker.child.kill('SIGKILL');
  await at(12);
  console.log('>>> 12 s: starting the worker again');
  worker = await startWorker();

  await at(16);
  announce('postgres connections cut', 'terminating every Postgres connection');
  const [{ n } = { n: 0 }] = await sql<{ n: number }>(
    'postgres',
    `SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE datname = '${DATABASE}'`,
  );
  console.log(`    ${n} connections terminated`);

  await at(24);
  announce('redis restarted empty', 'replacing Redis with an empty one');
  await docker('rm', '-f', CONTAINER);
  await startRedis();

  const simCode = await simDone;
  const problems: string[] = [];
  if (simCode !== 0) problems.push(`the simulator reported FAIL (exit ${simCode})`);
  if (n === 0) problems.push('no Postgres connection was terminated, so that failure was not exercised');
  problems.push(...died);
  if (api.child.exitCode !== null) problems.push('the API did not survive');
  if (worker.child.exitCode !== null) problems.push('the worker did not survive');

  const res = await fetch(`${BASE}/api/ops/invariants`, { signal: AbortSignal.timeout(10_000) });
  const invariants = (await res.json()) as {
    ok: boolean;
    checks: { name: string; violations: number }[];
    totals: { orders: number; assigned: number; delivered: number; offers: number };
  };
  const { totals } = invariants;
  if (!invariants.ok) {
    for (const c of invariants.checks) if (c.violations) problems.push(`invariant ${c.name}: ${c.violations} violations`);
  }
  if (totals.orders !== ORDERS) problems.push(`${totals.orders} orders in the database, expected ${ORDERS}`);
  if (totals.assigned !== totals.orders) problems.push(`${totals.orders - totals.assigned} orders never assigned`);
  if (totals.delivered !== totals.orders) problems.push(`${totals.orders - totals.delivered} orders not delivered`);

  // Times come from the database clock, which may differ from this machine's.
  const before = Date.now();
  const [clock] = await sql<{ now: Date }>(DATABASE, 'SELECT clock_timestamp() AS now');
  const skew = clock!.now.getTime() - (before + Date.now()) / 2;
  const assigned = await sql<{ at: Date }>(DATABASE, 'SELECT assigned_at AS at FROM orders WHERE assigned_at IS NOT NULL ORDER BY 1');
  const offered = await sql<{ at: Date }>(DATABASE, 'SELECT created_at AS at FROM offers ORDER BY 1');
  const nextAfter = (rows: { at: Date }[], failedAt: number) => {
    const hit = rows.find((r) => r.at.getTime() - skew > failedAt);
    return hit ? `${((hit.at.getTime() - skew - failedAt) / 1000).toFixed(1)} s` : 'never';
  };

  console.log('\n--- failure drill ---');
  for (const f of failures) {
    console.log(`${f.name.padEnd(26)}next new offer after ${nextAfter(offered, f.at)}, next assignment after ${nextAfter(assigned, f.at)}`);
  }
  console.log(`orders ${totals.orders}, assigned ${totals.assigned}, delivered ${totals.delivered}, offers ${totals.offers}`);
  console.log(`invariants ${invariants.ok ? 'ok' : 'VIOLATED'}: ${invariants.checks.map((c) => `${c.name}=${c.violations}`).join(' ')}`);
  console.log(`processes ${died.length === 0 ? 'API and worker survived the Postgres and Redis failures' : died.join('; ')}`);
  console.log(`server error lines ${serverErrors.length} (expected during failures), full log: ${logPath}`);
  for (const p of problems) console.log(`problem: ${p}`);
  if (problems.length) for (const line of serverErrors.slice(0, 15)) console.log(`  ${line.slice(0, 400)}`);
  console.log(problems.length === 0 ? 'PASS' : 'FAIL');
  return problems.length === 0;
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
  process.on(signal, () => {
    console.log(`${signal}: cleaning up`);
    void quit(130);
  });
}
setTimeout(() => {
  console.log('FAIL: the drill did not finish within 170 s');
  void quit(1);
}, 170_000).unref();

try {
  const passed = await drill();
  await quit(passed ? 0 : 1);
} catch (err) {
  if (!stopping) {
    console.error(`FAIL: ${(err as Error).message}`);
    for (const line of serverErrors.slice(-15)) console.error(`  ${line.slice(0, 400)}`);
    await quit(1);
  }
}
