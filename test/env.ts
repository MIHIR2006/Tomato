// Runs before each test file is imported, so src/config.ts sees these values.
// Every vitest worker gets its own Postgres database and Redis db, and TEST_NS
// keeps two test runs on the same machine apart.
const ns = Number(process.env.TEST_NS ?? 0);
const slot = Number(process.env.VITEST_POOL_ID ?? 1) % 8;
const pgBase = process.env.TEST_PG_BASE ?? 'postgres://tomato:tomato@localhost:5432';
const redisBase = process.env.TEST_REDIS_BASE ?? 'redis://localhost:6379';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL ??= 'silent';
process.env.TEST_DB_NAME = `tomato_test_${ns}_${slot}`;
process.env.TEST_ADMIN_URL = `${pgBase}/postgres`;
process.env.DATABASE_URL = `${pgBase}/${process.env.TEST_DB_NAME}`;
process.env.DB_POOL_MAX = '20';
process.env.REDIS_URL = `${redisBase}/${1 + ns * 8 + slot}`;
process.env.JWT_SECRET = 'test-secret-test-secret';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
process.env.EVAL_HOOKS_ENABLED = 'true';
process.env.RATE_LIMIT_MAX ??= '100000';
process.env.RATE_LIMIT_SUPPORT_MAX ??= '100000';
process.env.RATE_LIMIT_AUTH_MAX ??= '100000';
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
