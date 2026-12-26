import { z } from 'zod';

const flag = z
  .string()
  .default('false')
  .transform((v) => ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()));

const Env = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().default(3000),
  ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().min(1),
  DB_POOL_MAX: z.coerce.number().int().default(30),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().default('24h'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().default(300),
  EVAL_HOOKS_ENABLED: flag,
  ANTHROPIC_API_KEY: z.string().optional().transform((v) => v || undefined),
  GEMINI_API_KEY: z.string().optional().transform((v) => v || undefined),
  // Default: gemini-helium with a Gemini key, else claude-haiku-5-5
  SUPPORT_MODEL: z.string().optional().transform((v) => v || undefined),
  // Model calls per minute over all users: accounts are free, so a per-user limit does not cap the cost.
  SUPPORT_LLM_MAX_PER_MINUTE: z.coerce.number().int().default(60),
  ADMIN_EMAIL: z.string().optional().transform((v) => v || undefined),
  ADMIN_PASSWORD: z.string().optional().transform((v) => v || undefined),

  // Riders
  RIDER_OFFLINE_AFTER_MS: z.coerce.number().int().default(60_000),
  // Riders ping every 5 s. After two missed pings they rank behind riders who are still pinging.
  RIDER_STALE_AFTER_MS: z.coerce.number().int().default(12_000),

  // Dispatch
  OFFER_TTL_MS: z.coerce.number().int().default(30_000),
  DISPATCH_RADIUS_KM: z.coerce.number().default(5),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().default(12),
  DISPATCH_RETRY_MS: z.coerce.number().int().default(2_000),
  DISPATCH_SWEEP_MS: z.coerce.number().int().default(1_000),
  DISPATCH_CONCURRENCY: z.coerce.number().int().default(16),

  // ETA model
  RIDER_SPEED_KMH: z.coerce.number().default(22),
  ROAD_FACTOR: z.coerce.number().default(1.35),
  PREP_MINUTES: z.coerce.number().default(12),

  // Rate limits, per actor (or per IP when anonymous) per minute
  RATE_LIMIT_MAX: z.coerce.number().int().default(1200),
  RATE_LIMIT_SUPPORT_MAX: z.coerce.number().int().default(30),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().default(30),
  // Open tracking streams per user
  TRACK_STREAMS_MAX: z.coerce.number().int().default(50),
});

export const config = Env.parse(process.env);

// The example secret is public in the repository: with it anyone could sign an admin token.
if (config.NODE_ENV === 'production' && config.JWT_SECRET === 'local-development-secret-change-me') {
  throw new Error('JWT_SECRET is still the example value. Set a long random string.');
}
export type Config = typeof config;
