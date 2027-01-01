import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  SIGNUP_GRANT_CENTS,
  loginRequestSchema,
  registerRequestSchema,
  sandboxLoginRequestSchema,
  type AuthUser,
  type SandboxPersona,
  type UserRole,
} from '@pulsebook/shared';
import type { createAuthHooks } from '../auth/middleware.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import {
  SESSION_COOKIE_NAME,
  getSessionCookieOptions,
  signSessionToken,
  signWsTicket,
} from '../auth/session.js';
import type { AppConfig } from '../config.js';
import { withTransaction, type DbPool } from '../db/pool.js';
import { createUserAccountsAndGrant, getUserCashBalances } from '../ledger/ledgerService.js';

const SANDBOX_EMAIL_BY_PERSONA: Record<SandboxPersona, string> = {
  ADMIN: 'admin@pulsebook.demo',
  MODERATOR: 'moderator@pulsebook.demo',
  TRADER: 'trader@pulsebook.demo',
};

// Pre-computed dummy scrypt hash used only to equalize login timing when a user is not found.
const DUMMY_SCRYPT_HASH =
  'scrypt$16384$8$1$00112233445566778899aabbccddeeff$00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';

export interface AuthRoutesDeps {
  pool: DbPool;
  config: AppConfig;
  authHooks: ReturnType<typeof createAuthHooks>;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  const { pool, config, authHooks } = deps;
  const isProd = config.NODE_ENV === 'production';
  const authRateLimit =
    config.NODE_ENV !== 'test'
      ? { rateLimit: { max: 20, timeWindow: '1 minute' } }
      : undefined;

  app.post('/api/auth/register', { config: authRateLimit }, async (request, reply) => {
    const parsed = registerRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid registration input',
          issues: parsed.error.issues,
        },
      });
    }

    const { email, username, password } = parsed.data;
    const passwordHash = await hashPassword(password);
    const userId = randomUUID();

    try {
      const created = await withTransaction(pool, async (client) => {
        const userRes = await client.query<{
          id: string;
          email: string;
          username: string;
          role: UserRole;
          is_sandbox: boolean;
          created_at: Date;
        }>(
          `INSERT INTO users (id, email, username, password_hash, role, is_sandbox)
           VALUES ($1, $2, $3, $4, 'TRADER', false)
           RETURNING id, email, username, role, is_sandbox, created_at`,
          [userId, email, username, passwordHash],
        );

        await createUserAccountsAndGrant(client, userId, SIGNUP_GRANT_CENTS);
        const cash = await getUserCashBalances(client, userId);

        const row = userRes.rows[0]!;
        const user: AuthUser = {
          id: row.id,
          email: row.email,
          username: row.username,
          role: row.role,
          isSandbox: row.is_sandbox,
          createdAt: row.created_at.toISOString(),
        };

        return { user, ...cash };
      });

      const token = signSessionToken(
        created.user.id,
        created.user.role,
        config.SESSION_SECRET,
      );
      reply.setCookie(SESSION_COOKIE_NAME, token, getSessionCookieOptions(isProd));

      return reply.code(201).send({
        user: created.user,
        availableBalanceCents: created.availableBalanceCents,
        heldBalanceCents: created.heldBalanceCents,
        token,
      });
    } catch (err) {
      const pgErr = err as { code?: string; detail?: string; constraint?: string };
      if (pgErr.code === '23505') {
        const detail = `${pgErr.constraint ?? ''} ${pgErr.detail ?? ''}`.toLowerCase();
        const isUsername = detail.includes('username');
        return reply.code(409).send({
          error: {
            code: isUsername ? 'USERNAME_TAKEN' : 'EMAIL_TAKEN',
            message: isUsername
              ? 'Username is already registered'
              : 'Email is already registered',
          },
        });
      }
      throw err;
    }
  });

  app.post('/api/auth/login', { config: authRateLimit }, async (request, reply) => {
    const parsed = loginRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid login credentials format',
          issues: parsed.error.issues,
        },
      });
    }

    const identifier = (parsed.data.identifier ?? parsed.data.email ?? '').trim().toLowerCase();
    const { password } = parsed.data;

    const res = await pool.query<{
      id: string;
      email: string;
      username: string;
      password_hash: string;
      role: UserRole;
      is_sandbox: boolean;
      created_at: Date;
    }>(
      `SELECT id, email, username, password_hash, role, is_sandbox, created_at
       FROM users
       WHERE LOWER(email) = $1 OR LOWER(username) = $1
       LIMIT 1`,
      [identifier],
    );

    const row = res.rows[0];
    if (!row) {
      await verifyPassword(password, DUMMY_SCRYPT_HASH).catch(() => false);
      return reply.code(401).send({
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email/username or password',
        },
      });
    }

    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) {
      return reply.code(401).send({
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email/username or password',
        },
      });
    }

    const client = await pool.connect();
    let cash: { availableBalanceCents: number; heldBalanceCents: number };
    try {
      cash = await getUserCashBalances(client, row.id);
    } finally {
      client.release();
    }

    const user: AuthUser = {
      id: row.id,
      email: row.email,
      username: row.username,
      role: row.role,
      isSandbox: row.is_sandbox,
      createdAt: row.created_at.toISOString(),
    };

    const token = signSessionToken(user.id, user.role, config.SESSION_SECRET);
    reply.setCookie(SESSION_COOKIE_NAME, token, getSessionCookieOptions(isProd));

    return reply.code(200).send({
      user,
      availableBalanceCents: cash.availableBalanceCents,
      heldBalanceCents: cash.heldBalanceCents,
      token,
    });
  });

  app.post('/api/auth/sandbox-login', { config: authRateLimit }, async (request, reply) => {
    if (!config.ENABLE_SANDBOX_AUTH) {
      return reply.code(403).send({
        error: {
          code: 'SANDBOX_AUTH_DISABLED',
          message: 'Sandbox authentication is disabled on this environment',
        },
      });
    }

    const parsed = sandboxLoginRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid sandbox persona',
          issues: parsed.error.issues,
        },
      });
    }

    const email = SANDBOX_EMAIL_BY_PERSONA[parsed.data.persona];
    const res = await pool.query<{
      id: string;
      email: string;
      username: string;
      role: UserRole;
      is_sandbox: boolean;
      created_at: Date;
    }>(
      `SELECT id, email, username, role, is_sandbox, created_at
       FROM users
       WHERE email = $1 AND is_sandbox = true
       LIMIT 1`,
      [email],
    );

    const row = res.rows[0];
    if (!row) {
      return reply.code(404).send({
        error: {
          code: 'SANDBOX_ACCOUNT_NOT_FOUND',
          message: 'Requested sandbox account is not seeded',
        },
      });
    }

    const client = await pool.connect();
    let cash: { availableBalanceCents: number; heldBalanceCents: number };
    try {
      cash = await getUserCashBalances(client, row.id);
    } finally {
      client.release();
    }

    const user: AuthUser = {
      id: row.id,
      email: row.email,
      username: row.username,
      role: row.role,
      isSandbox: row.is_sandbox,
      createdAt: row.created_at.toISOString(),
    };

    const token = signSessionToken(user.id, user.role, config.SESSION_SECRET);
    reply.setCookie(SESSION_COOKIE_NAME, token, getSessionCookieOptions(isProd));

    return reply.code(200).send({
      user,
      availableBalanceCents: cash.availableBalanceCents,
      heldBalanceCents: cash.heldBalanceCents,
      token,
    });
  });

  app.post(
    '/api/auth/ws-ticket',
    { preHandler: [authHooks.requireAuth] },
    async (request, reply) => {
      const { ticket, expiresAt } = signWsTicket(
        request.authUser!.id,
        config.SESSION_SECRET,
      );
      return reply.code(200).send({ ticket, expiresAt });
    },
  );

  app.post('/api/auth/logout', async (_request, reply) => {
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return reply.code(200).send({ ok: true });
  });

  app.get(
    '/api/auth/me',
    { preHandler: [authHooks.requireAuth] },
    async (request, reply) => {
      const client = await pool.connect();
      try {
        const cash = await getUserCashBalances(client, request.authUser!.id);
        return reply.code(200).send({
          user: request.authUser,
          availableBalanceCents: cash.availableBalanceCents,
          heldBalanceCents: cash.heldBalanceCents,
        });
      } finally {
        client.release();
      }
    },
  );
}
