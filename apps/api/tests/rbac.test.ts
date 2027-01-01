import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SIGNUP_GRANT_CENTS, type SandboxPersona, type UserRole } from '@pulsebook/shared';
import { SESSION_COOKIE_NAME, signSessionToken } from '../src/auth/session.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { withTransaction } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import {
  createMarketEscrowAccount,
  createUserAccountsAndGrant,
} from '../src/ledger/ledgerService.js';
import { placeOrder } from '../src/matching/matchingEngine.js';
import { createApp } from '../src/server.js';
import { createTestDb, type TestDbContext } from './helpers/test-db.js';

const TEST_SESSION_SECRET = 'test-rbac-secret-at-least-32-chars-long!!';
const WRONG_SESSION_SECRET = 'wrong-secret-at-least-32-chars-long-xxxx!';

function hasForbiddenSensitiveKeys(obj: unknown, forbiddenKeys: Set<string>): boolean {
  if (obj === null || typeof obj !== 'object') {
    return false;
  }
  if (Array.isArray(obj)) {
    return obj.some((item) => hasForbiddenSensitiveKeys(item, forbiddenKeys));
  }
  for (const [key, val] of Object.entries(obj)) {
    if (forbiddenKeys.has(key)) {
      return true;
    }
    if (hasForbiddenSensitiveKeys(val, forbiddenKeys)) {
      return true;
    }
  }
  return false;
}

function signExpiredJwt(userId: string, role: UserRole, secret: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      typ: 'session',
      sub: userId,
      role,
      iat: nowSec - 3600,
      exp: nowSec - 10,
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('M2 RBAC, Authentication, CSRF, Input Validation & Secret Hygiene', () => {
  let ctx: TestDbContext;
  let config: AppConfig;

  beforeAll(async () => {
    ctx = await createTestDb();
    config = loadConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: TEST_SESSION_SECRET,
      FRONTEND_ORIGIN: 'http://localhost:3000',
      ENABLE_SANDBOX_AUTH: 'true',
      AUTO_SEED_ON_BOOT: 'false',
    });
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function createUser(
    username: string,
    role: UserRole = 'TRADER',
    emailOverride?: string,
  ): Promise<{ id: string; email: string; token: string }> {
    const id = randomUUID();
    const email = emailOverride ?? `${username}@pulsebook.test`;
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO users (id, email, username, password_hash, role, is_sandbox)
         VALUES ($1, $2, $3, 'scrypt$16384$8$1$testsalt$testsecretpasswordhashvalue', $4, false)`,
        [id, email, username, role],
      );
      await createUserAccountsAndGrant(client, id, SIGNUP_GRANT_CENTS);
    });
    const token = signSessionToken(id, role, TEST_SESSION_SECRET);
    return { id, email, token };
  }

  async function createOpenMarket(creatorId: string): Promise<string> {
    const marketId = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO markets (id, slug, title, description, category, creator_id, status, closes_at)
         VALUES ($1, $2, 'RBAC Test Market Title', 'Detailed market description for RBAC test.', 'Technology', $3, 'OPEN', NOW() + INTERVAL '7 days')`,
        [marketId, `rbac-${marketId.slice(0, 8)}`, creatorId],
      );
      await createMarketEscrowAccount(client, marketId);
    });
    return marketId;
  }

  it('rejects all protected endpoints with 401 when unauthenticated', async () => {
    const { app } = await createApp({ pool: ctx.pool, config });
    try {
      const dummyId = randomUUID();

      const cases: Array<{
        method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
        url: string;
        payload?: Record<string, unknown>;
      }> = [
        { method: 'GET', url: '/api/auth/me' },
        { method: 'POST', url: '/api/auth/ws-ticket' },
        {
          method: 'POST',
          url: '/api/markets',
          payload: {
            title: 'Unauth Market Title',
            description: 'Unauthenticated attempt to create a market.',
            category: 'Tech',
            closesAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        },
        {
          method: 'POST',
          url: `/api/markets/${dummyId}/orders`,
          payload: {
            side: 'BUY',
            outcome: 'YES',
            orderType: 'LIMIT',
            priceCents: 50,
            quantity: 5,
          },
        },
        { method: 'DELETE', url: `/api/orders/${dummyId}` },
        { method: 'GET', url: '/api/portfolio' },
        { method: 'GET', url: '/api/ledger' },
        { method: 'POST', url: `/api/markets/${dummyId}/close` },
        {
          method: 'POST',
          url: `/api/markets/${dummyId}/propose-resolution`,
          payload: { outcome: 'YES', resolutionNotes: 'Unauthorized proposal' },
        },
        {
          method: 'POST',
          url: `/api/markets/${dummyId}/dispute`,
          payload: { reason: 'Unauthorized dispute reason' },
        },
        {
          method: 'POST',
          url: `/api/markets/${dummyId}/resolve`,
          payload: { outcome: 'YES' },
        },
        { method: 'GET', url: '/api/admin/audit' },
        {
          method: 'PATCH',
          url: `/api/admin/users/${dummyId}/role`,
          payload: { role: 'ADMIN' },
        },
      ];

      for (const testCase of cases) {
        const res = await app.inject({
          method: testCase.method,
          url: testCase.url,
          payload: testCase.payload,
        });
        expect(res.statusCode, `${testCase.method} ${testCase.url}`).toBe(401);
      }
    } finally {
      await app.close();
    }
  });

  it('enforces TRADER, MODERATOR, and ADMIN role boundaries, order ownership, and last-admin protection', async () => {
    const { app } = await createApp({ pool: ctx.pool, config });
    try {
      const traderA = await createUser('trader_a', 'TRADER');
      const traderB = await createUser('trader_b', 'TRADER');
      const moderator = await createUser('moderator_u', 'MODERATOR');
      const admin = await createUser('admin_u', 'ADMIN');

      const market1 = await createOpenMarket(traderA.id);
      const market2 = await createOpenMarket(traderA.id);

      // Place resting order as traderA; traderB cannot cancel it (403)
      const placedOrder = await placeOrder(ctx.pool, {
        marketId: market1,
        userId: traderA.id,
        side: 'BUY',
        outcome: 'YES',
        orderType: 'LIMIT',
        priceCents: 45,
        quantity: 5,
      });

      const stealCancel = await app.inject({
        method: 'DELETE',
        url: `/api/orders/${placedOrder.order.id}`,
        headers: { Authorization: `Bearer ${traderB.token}` },
      });
      expect(stealCancel.statusCode).toBe(403);

      // TRADER receives 403 on close, propose-resolution, resolve, admin audit, and role update
      const traderForbiddenCases: Array<{
        method: 'GET' | 'POST' | 'PATCH';
        url: string;
        payload?: Record<string, unknown>;
      }> = [
        { method: 'POST', url: `/api/markets/${market1}/close` },
        {
          method: 'POST',
          url: `/api/markets/${market1}/propose-resolution`,
          payload: { outcome: 'YES', resolutionNotes: 'Trader attempt' },
        },
        {
          method: 'POST',
          url: `/api/markets/${market1}/resolve`,
          payload: { outcome: 'YES' },
        },
        { method: 'GET', url: '/api/admin/audit' },
        {
          method: 'PATCH',
          url: `/api/admin/users/${traderB.id}/role`,
          payload: { role: 'ADMIN' },
        },
      ];

      for (const c of traderForbiddenCases) {
        const res = await app.inject({
          method: c.method,
          url: c.url,
          headers: { Authorization: `Bearer ${traderA.token}` },
          payload: c.payload,
        });
        expect(res.statusCode, `TRADER ${c.method} ${c.url}`).toBe(403);
      }

      // MODERATOR can close, propose-resolution, and resolve
      const modClose = await app.inject({
        method: 'POST',
        url: `/api/markets/${market1}/close`,
        headers: { Authorization: `Bearer ${moderator.token}` },
      });
      expect(modClose.statusCode).toBe(200);

      const modPropose = await app.inject({
        method: 'POST',
        url: `/api/markets/${market1}/propose-resolution`,
        headers: { Authorization: `Bearer ${moderator.token}` },
        payload: {
          outcome: 'YES',
          resolutionNotes: 'Moderator verified outcome.',
          resolutionEvidenceUrl: 'https://example.com/proof',
        },
      });
      expect(modPropose.statusCode).toBe(200);

      const modResolve = await app.inject({
        method: 'POST',
        url: `/api/markets/${market1}/resolve`,
        headers: { Authorization: `Bearer ${moderator.token}` },
        payload: { outcome: 'YES' },
      });
      expect(modResolve.statusCode).toBe(200);

      // MODERATOR receives 403 on admin-only endpoints
      const modAudit = await app.inject({
        method: 'GET',
        url: '/api/admin/audit',
        headers: { Authorization: `Bearer ${moderator.token}` },
      });
      expect(modAudit.statusCode).toBe(403);

      const modRoleChange = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${traderA.id}/role`,
        headers: { Authorization: `Bearer ${moderator.token}` },
        payload: { role: 'MODERATOR' },
      });
      expect(modRoleChange.statusCode).toBe(403);

      // ADMIN cannot self-demote when they are the only Admin (409 LAST_ADMIN_PROTECTED)
      const lastAdminSelfDemote = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${admin.id}/role`,
        headers: { Authorization: `Bearer ${admin.token}` },
        payload: { role: 'TRADER' },
      });
      expect([400, 409]).toContain(lastAdminSelfDemote.statusCode);
      expect(lastAdminSelfDemote.json().error.code).toBe('LAST_ADMIN_PROTECTED');

      // ADMIN can access /api/admin/audit and promote traderB -> MODERATOR
      const adminAudit = await app.inject({
        method: 'GET',
        url: '/api/admin/audit',
        headers: { Authorization: `Bearer ${admin.token}` },
      });
      expect(adminAudit.statusCode).toBe(200);
      expect(adminAudit.json().invariants.allInvariantsHold).toBe(true);

      const promoteRes = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${traderB.id}/role`,
        headers: { Authorization: `Bearer ${admin.token}` },
        payload: { role: 'MODERATOR' },
      });
      expect(promoteRes.statusCode).toBe(200);
      expect(promoteRes.json().user.role).toBe('MODERATOR');

      // Sanity check market2 can be resolved by admin as well
      const adminPropose = await app.inject({
        method: 'POST',
        url: `/api/markets/${market2}/propose-resolution`,
        headers: { Authorization: `Bearer ${admin.token}` },
        payload: { outcome: 'NO', resolutionNotes: 'Admin proposal' },
      });
      expect(adminPropose.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('rejects javascript: and data: URLs in evidence fields with 400 and enforces CSRF origin checks on cookie mutations', async () => {
    const { app } = await createApp({ pool: ctx.pool, config });
    try {
      const moderator = await createUser('mod_xss', 'MODERATOR');
      const trader = await createUser('trader_xss', 'TRADER');
      const marketId = await createOpenMarket(trader.id);

      const maliciousUrls = [
        'javascript:alert(1)',
        'JAVASCRIPT:alert(document.cookie)',
        'data:text/html,<script>alert(1)</script>',
      ];

      // Reject unsafe resolutionEvidenceUrl on propose-resolution
      for (const badUrl of maliciousUrls) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/markets/${marketId}/propose-resolution`,
          headers: { Authorization: `Bearer ${moderator.token}` },
          payload: {
            outcome: 'YES',
            resolutionNotes: 'Testing unsafe URL rejection',
            resolutionEvidenceUrl: badUrl,
          },
        });
        expect(res.statusCode, `propose-resolution url=${badUrl}`).toBe(400);
      }

      // Reject unsafe resolutionEvidenceUrl on resolve
      const validPropose = await app.inject({
        method: 'POST',
        url: `/api/markets/${marketId}/propose-resolution`,
        headers: { Authorization: `Bearer ${moderator.token}` },
        payload: {
          outcome: 'YES',
          resolutionNotes: 'Valid proposal before dispute/resolve XSS check',
          resolutionEvidenceUrl: 'https://example.com/valid',
        },
      });
      expect(validPropose.statusCode).toBe(200);

      for (const badUrl of maliciousUrls) {
        const disputeRes = await app.inject({
          method: 'POST',
          url: `/api/markets/${marketId}/dispute`,
          headers: { Authorization: `Bearer ${trader.token}` },
          payload: {
            reason: 'Testing unsafe dispute evidence URL rejection',
            evidenceUrl: badUrl,
          },
        });
        expect(disputeRes.statusCode, `dispute url=${badUrl}`).toBe(400);

        const resolveRes = await app.inject({
          method: 'POST',
          url: `/api/markets/${marketId}/resolve`,
          headers: { Authorization: `Bearer ${moderator.token}` },
          payload: {
            outcome: 'YES',
            resolutionNotes: 'Testing unsafe resolve evidence URL rejection',
            resolutionEvidenceUrl: badUrl,
          },
        });
        expect(resolveRes.statusCode, `resolve url=${badUrl}`).toBe(400);
      }

      // Cookie-authenticated mutating request with mismatched Origin must be rejected (403 CSRF_ORIGIN_MISMATCH)
      const csrfMarketRes = await app.inject({
        method: 'POST',
        url: '/api/markets',
        cookies: { [SESSION_COOKIE_NAME]: trader.token },
        headers: { origin: 'https://evil.example' },
        payload: {
          title: 'CSRF Forged Market Title',
          description: 'Attempted cross-site forged market creation.',
          category: 'Technology',
          closesAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      });
      expect(csrfMarketRes.statusCode).toBe(403);
      expect(csrfMarketRes.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');

      const csrfOrderRes = await app.inject({
        method: 'POST',
        url: `/api/markets/${marketId}/orders`,
        cookies: { [SESSION_COOKIE_NAME]: trader.token },
        headers: { origin: 'https://evil.example' },
        payload: {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 50,
          quantity: 1,
        },
      });
      expect(csrfOrderRes.statusCode).toBe(403);
      expect(csrfOrderRes.json().error.code).toBe('CSRF_ORIGIN_MISMATCH');

      // Allowed Origin with cookie passes CSRF check
      const allowedOriginMarketRes = await app.inject({
        method: 'POST',
        url: '/api/markets',
        cookies: { [SESSION_COOKIE_NAME]: trader.token },
        headers: { origin: 'http://localhost:3000' },
        payload: {
          title: 'Allowed Origin Market Title',
          description: 'Legitimate same-origin cookie-authenticated market.',
          category: 'Technology',
          closesAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      });
      expect(allowedOriginMarketRes.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('never leaks email, password_hash, or SESSION_SECRET on public endpoints and rejects forged/expired JWTs', async () => {
    await seedDatabase(ctx.pool);
    const { app } = await createApp({ pool: ctx.pool, config });
    try {
      const secretUser = await createUser(
        'privacy_check',
        'TRADER',
        'private-leak-canary@example.org',
      );

      // List markets to find an active market ID
      const marketsRes = await app.inject({ method: 'GET', url: '/api/markets' });
      expect(marketsRes.statusCode).toBe(200);
      const marketsJson = marketsRes.json() as { markets: Array<{ id: string }> };
      expect(marketsJson.markets.length).toBeGreaterThan(0);
      const sampleMarketId = marketsJson.markets[0]!.id;

      const publicEndpoints = [
        '/api/markets',
        `/api/markets/${sampleMarketId}`,
        '/api/leaderboard',
        `/api/markets/${sampleMarketId}/ledger-audit`,
      ];

      const forbiddenKeys = new Set([
        'email',
        'password_hash',
        'passwordHash',
        'SESSION_SECRET',
        'sessionSecret',
      ]);

      for (const endpoint of publicEndpoints) {
        const res = await app.inject({ method: 'GET', url: endpoint });
        expect(res.statusCode, `GET ${endpoint}`).toBe(200);
        const bodyObj = res.json();
        const raw = res.body;

        expect(
          hasForbiddenSensitiveKeys(bodyObj, forbiddenKeys),
          `Sensitive key leaked in ${endpoint}`,
        ).toBe(false);
        expect(raw).not.toContain('private-leak-canary@example.org');
        expect(raw).not.toContain('admin@pulsebook.demo');
        expect(raw).not.toContain('moderator@pulsebook.demo');
        expect(raw).not.toContain('trader@pulsebook.demo');
        expect(raw).not.toContain(TEST_SESSION_SECRET);
        expect(raw).not.toContain('scrypt$');
      }

      // Forged, wrong-secret, and expired JWTs via Bearer and Cookie all return 401
      const expiredToken = signExpiredJwt(secretUser.id, 'TRADER', TEST_SESSION_SECRET);
      const wrongSecretToken = signSessionToken(secretUser.id, 'ADMIN', WRONG_SESSION_SECRET);
      const malformedToken = 'not.a.valid-jwt';

      // Tamper payload (escalate role) without re-signing
      const parts = secretUser.token.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify({
          typ: 'session',
          sub: secretUser.id,
          role: 'ADMIN',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      ).toString('base64url');
      const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

      for (const badToken of [expiredToken, wrongSecretToken, malformedToken, tamperedToken]) {
        const bearerRes = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { Authorization: `Bearer ${badToken}` },
        });
        expect(bearerRes.statusCode).toBe(401);

        const cookieRes = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          cookies: { [SESSION_COOKIE_NAME]: badToken },
        });
        expect(cookieRes.statusCode).toBe(401);
      }
    } finally {
      await app.close();
    }
  });

  it('controls sandbox-login via ENABLE_SANDBOX_AUTH flag for ADMIN, MODERATOR, and TRADER', async () => {
    await seedDatabase(ctx.pool);

    // 1. When ENABLE_SANDBOX_AUTH=false -> 403 SANDBOX_AUTH_DISABLED
    const disabledConfig = loadConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: TEST_SESSION_SECRET,
      FRONTEND_ORIGIN: 'http://localhost:3000',
      ENABLE_SANDBOX_AUTH: 'false',
      AUTO_SEED_ON_BOOT: 'false',
    });

    const { app: disabledApp } = await createApp({ pool: ctx.pool, config: disabledConfig });
    try {
      for (const persona of ['ADMIN', 'MODERATOR', 'TRADER'] as SandboxPersona[]) {
        const res = await disabledApp.inject({
          method: 'POST',
          url: '/api/auth/sandbox-login',
          payload: { persona },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('SANDBOX_AUTH_DISABLED');
      }
    } finally {
      await disabledApp.close();
    }

    // 2. When ENABLE_SANDBOX_AUTH=true -> 200 for ADMIN, MODERATOR, and TRADER
    const { app: enabledApp } = await createApp({ pool: ctx.pool, config });
    try {
      for (const persona of ['ADMIN', 'MODERATOR', 'TRADER'] as SandboxPersona[]) {
        const res = await enabledApp.inject({
          method: 'POST',
          url: '/api/auth/sandbox-login',
          payload: { persona },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.user.role).toBe(persona);
        expect(body.user.isSandbox).toBe(true);
        expect(body.availableBalanceCents).toBeGreaterThanOrEqual(0);
      }
    } finally {
      await enabledApp.close();
    }
  });
});
