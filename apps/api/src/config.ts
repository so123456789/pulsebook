import { randomBytes } from 'node:crypto';
import { z } from 'zod';

const booleanEnvSchema = z
  .union([z.boolean(), z.string()])
  .transform((val, ctx) => {
    if (typeof val === 'boolean') {
      return val;
    }
    const normalized = val.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      return true;
    }
    if (normalized === 'false' || normalized === '0') {
      return false;
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Invalid boolean env value: "${val}"`,
    });
    return z.NEVER;
  });

const envSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: z
      .string()
      .trim()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined)),
    USE_EMBEDDED_PG: booleanEnvSchema.optional(),
    SESSION_SECRET: z
      .string()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined)),
    FRONTEND_ORIGIN: z
      .string()
      .trim()
      .default('http://localhost:3000'),
    ENABLE_SANDBOX_AUTH: booleanEnvSchema.default(true),
    AUTO_SEED_ON_BOOT: booleanEnvSchema.default(true),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production') {
      if (!data.SESSION_SECRET || data.SESSION_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SESSION_SECRET'],
          message: 'SESSION_SECRET must be at least 32 characters in production',
        });
      }
      if (!data.DATABASE_URL && data.USE_EMBEDDED_PG !== true) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['DATABASE_URL'],
          message: 'DATABASE_URL is required in production unless USE_EMBEDDED_PG=true',
        });
      }
    }
  });

export interface AppConfig {
  PORT: number;
  NODE_ENV: 'development' | 'test' | 'production';
  DATABASE_URL: string | undefined;
  USE_EMBEDDED_PG: boolean;
  SESSION_SECRET: string;
  FRONTEND_ORIGIN: string;
  ENABLE_SANDBOX_AUTH: boolean;
  AUTO_SEED_ON_BOOT: boolean;
  RATE_LIMIT_MAX: number;
}

let cachedDevFallbackSecret: string | null = null;

function getDevFallbackSecret(): string {
  if (!cachedDevFallbackSecret) {
    cachedDevFallbackSecret = `pulsebook-dev-${randomBytes(32).toString('hex')}`;
  }
  return cachedDevFallbackSecret;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const data = parsed.data;
  const sessionSecret = data.SESSION_SECRET ?? getDevFallbackSecret();
  const useEmbeddedPg = data.USE_EMBEDDED_PG ?? !data.DATABASE_URL;

  return {
    PORT: data.PORT,
    NODE_ENV: data.NODE_ENV,
    DATABASE_URL: data.DATABASE_URL,
    USE_EMBEDDED_PG: useEmbeddedPg,
    SESSION_SECRET: sessionSecret,
    FRONTEND_ORIGIN: data.FRONTEND_ORIGIN,
    ENABLE_SANDBOX_AUTH: data.ENABLE_SANDBOX_AUTH,
    AUTO_SEED_ON_BOOT: data.AUTO_SEED_ON_BOOT,
    RATE_LIMIT_MAX: data.RATE_LIMIT_MAX,
  };
}
