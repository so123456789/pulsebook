import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signSessionToken } from '../src/auth/session.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { withTransaction } from '../src/db/pool.js';
import {
  createMarketEscrowAccount,
  createUserAccountsAndGrant,
  getUserCashBalances,
  verifySystemInvariants,
} from '../src/ledger/ledgerService.js';
import { createApp } from '../src/server.js';
import { createTestDb, type TestDbContext } from './helpers/test-db.js';

const TEST_SESSION_SECRET = 'test-concurrency-secret-at-least-32-chars!!';

describe('M2 HTTP Concurrency, Double-Spend Protection & Cancel Races', () => {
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

  async function startHttpServer() {
    const { app } = await createApp({ pool: ctx.pool, config });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    return { app, baseUrl };
  }

  async function createUserWithGrant(
    username: string,
    grantCents: number,
  ): Promise<{ id: string; token: string }> {
    const id = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO users (id, email, username, password_hash, role, is_sandbox)
         VALUES ($1, $2, $3, 'scrypt$16384$8$1$salt$hash', 'TRADER', false)`,
        [id, `${username}@pulsebook.test`, username],
      );
      await createUserAccountsAndGrant(client, id, grantCents);
    });
    const token = signSessionToken(id, 'TRADER', TEST_SESSION_SECRET);
    return { id, token };
  }

  async function createOpenMarket(creatorId: string): Promise<string> {
    const marketId = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO markets (id, slug, title, description, category, creator_id, status, closes_at)
         VALUES ($1, $2, 'Concurrency Stress Market', 'Testing concurrent orders and double-spend protection.', 'Technology', $3, 'OPEN', NOW() + INTERVAL '7 days')`,
        [marketId, `conc-${marketId.slice(0, 8)}`, creatorId],
      );
      await createMarketEscrowAccount(client, marketId);
    });
    return marketId;
  }

  async function postOrderHttp(
    baseUrl: string,
    marketId: string,
    token: string,
    body: {
      side: 'BUY' | 'SELL';
      outcome: 'YES' | 'NO';
      orderType: 'LIMIT' | 'MARKET';
      priceCents?: number | null;
      quantity: number;
    },
  ) {
    const res = await fetch(`${baseUrl}/api/markets/${marketId}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as Record<string, unknown>;
    return { status: res.status, data };
  }

  async function deleteOrderHttp(baseUrl: string, orderId: string, token: string) {
    const res = await fetch(`${baseUrl}/api/orders/${orderId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const data = (await res.json()) as Record<string, unknown>;
    return { status: res.status, data };
  }

  async function assertAllSystemInvariants() {
    const client = await ctx.pool.connect();
    try {
      const inv = await verifySystemInvariants(client);
      expect(inv.allInvariantsHold).toBe(true);
      expect(inv.ledgerBalanceSumCents).toBe(0);
      expect(inv.negativeNonTreasuryCount).toBe(0);
      expect(inv.unbalancedTransactionCount).toBe(0);
      expect(inv.escrowMismatchCount).toBe(0);
      return inv;
    } finally {
      client.release();
    }
  }

  it('defends against a 24-request parallel double-spend attack mixed with opposing maker liquidity and parallel cancels', async () => {
    const { app, baseUrl } = await startHttpServer();
    try {
      const traderA = await createUserWithGrant('trader_a', 10_000); // 100.00 VC
      const makerB = await createUserWithGrant('maker_b', 100_000);
      const makerC = await createUserWithGrant('maker_c', 100_000);
      const marketId = await createOpenMarket(makerB.id);

      // Pre-seed resting opposing orders and cancellable maker orders
      const preSeededMakerOrders: Array<{ orderId: string; token: string }> = [];
      for (let i = 0; i < 4; i += 1) {
        const res = await postOrderHttp(baseUrl, marketId, makerB.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 50,
          quantity: 20,
        });
        expect(res.status).toBe(201);
        preSeededMakerOrders.push({
          orderId: (res.data.order as { id: string }).id,
          token: makerB.token,
        });
      }

      // Launch 24 parallel BUY YES @ 50c x 20 (1,000c each = 24,000c attempted > 10,000c)
      // concurrently with opposing maker liquidity (makerC) and parallel cancels (makerB)
      const traderRequests = Array.from({ length: 24 }, () =>
        postOrderHttp(baseUrl, marketId, traderA.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 50,
          quantity: 20,
        }),
      );

      const opposingMakerRequests = Array.from({ length: 4 }, () =>
        postOrderHttp(baseUrl, marketId, makerC.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 50,
          quantity: 20,
        }),
      );

      const cancelRequests = preSeededMakerOrders.map((entry) =>
        deleteOrderHttp(baseUrl, entry.orderId, entry.token),
      );

      const [traderResults, makerResults, cancelResults] = await Promise.all([
        Promise.all(traderRequests),
        Promise.all(opposingMakerRequests),
        Promise.all(cancelRequests),
      ]);

      // Zero 500 errors across every concurrent HTTP request
      for (const r of traderResults) {
        expect([201, 409, 422]).toContain(r.status);
        expect(r.status).not.toBe(500);
      }
      for (const r of makerResults) {
        expect([201, 409, 422]).toContain(r.status);
        expect(r.status).not.toBe(500);
      }
      for (const r of cancelResults) {
        expect([200, 409]).toContain(r.status);
        expect(r.status).not.toBe(500);
      }

      const succeededCount = traderResults.filter((r) => r.status === 201).length;
      const rejectedCount = traderResults.filter((r) => r.status === 422).length;
      expect(succeededCount).toBe(10);
      expect(rejectedCount).toBe(14);

      const client = await ctx.pool.connect();
      try {
        const cash = await getUserCashBalances(client, traderA.id);
        expect(cash.availableBalanceCents).toBeGreaterThanOrEqual(0);
        expect(cash.heldBalanceCents).toBeGreaterThanOrEqual(0);
        expect(cash.availableBalanceCents).toBe(0);
      } finally {
        client.release();
      }

      // Resting orders preserve exact held_cents === price_cents * remaining_quantity
      const restingOrdersRes = await ctx.pool.query<{
        side: 'BUY' | 'SELL';
        price_cents: number | null;
        remaining_quantity: string;
        held_cents: string;
      }>(
        `SELECT side, price_cents, remaining_quantity, held_cents
         FROM orders
         WHERE market_id = $1 AND status IN ('OPEN', 'PARTIALLY_FILLED')`,
        [marketId],
      );
      for (const row of restingOrdersRes.rows) {
        const remainingQty = Number(row.remaining_quantity);
        const heldCents = Number(row.held_cents);
        if (row.side === 'BUY') {
          expect(heldCents).toBe((row.price_cents ?? 0) * remainingQty);
        } else {
          expect(heldCents).toBe(0);
        }
      }

      await assertAllSystemInvariants();
    } finally {
      await app.close();
    }
  });

  it('handles 24+ parallel cross-matching BUY/SELL and DELETE cancel calls without deadlocks or escrow drift', async () => {
    const { app, baseUrl } = await startHttpServer();
    try {
      const alice = await createUserWithGrant('alice', 200_000);
      const bob = await createUserWithGrant('bob', 200_000);
      const carol = await createUserWithGrant('carol', 200_000);
      const dave = await createUserWithGrant('dave', 200_000);
      const marketId = await createOpenMarket(alice.id);

      // Mint initial YES/NO shares so SELL YES and SELL NO orders have real share inventory
      await expect(
        postOrderHttp(baseUrl, marketId, alice.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 55,
          quantity: 60,
        }),
      ).resolves.toMatchObject({ status: 201 });

      await expect(
        postOrderHttp(baseUrl, marketId, bob.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 45,
          quantity: 60,
        }),
      ).resolves.toMatchObject({ status: 201 });

      await expect(
        postOrderHttp(baseUrl, marketId, carol.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 50,
          quantity: 40,
        }),
      ).resolves.toMatchObject({ status: 201 });

      await expect(
        postOrderHttp(baseUrl, marketId, dave.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 50,
          quantity: 40,
        }),
      ).resolves.toMatchObject({ status: 201 });

      // Seed resting orders to race DELETE /api/orders/:id against concurrent matching
      const cancellableOrders: Array<{ id: string; token: string }> = [];
      const seedSpecs: Array<{
        token: string;
        side: 'BUY' | 'SELL';
        outcome: 'YES' | 'NO';
        priceCents: number;
        quantity: number;
      }> = [
        { token: alice.token, side: 'SELL', outcome: 'YES', priceCents: 58, quantity: 15 },
        { token: bob.token, side: 'SELL', outcome: 'NO', priceCents: 44, quantity: 15 },
        { token: carol.token, side: 'BUY', outcome: 'YES', priceCents: 54, quantity: 15 },
        { token: dave.token, side: 'BUY', outcome: 'NO', priceCents: 48, quantity: 15 },
        { token: alice.token, side: 'BUY', outcome: 'YES', priceCents: 52, quantity: 10 },
        { token: bob.token, side: 'BUY', outcome: 'NO', priceCents: 46, quantity: 10 },
      ];

      for (const spec of seedSpecs) {
        const res = await postOrderHttp(baseUrl, marketId, spec.token, {
          side: spec.side,
          outcome: spec.outcome,
          orderType: 'LIMIT',
          priceCents: spec.priceCents,
          quantity: spec.quantity,
        });
        expect(res.status).toBe(201);
        const order = res.data.order as { id: string; status: string };
        if (order.status === 'OPEN' || order.status === 'PARTIALLY_FILLED') {
          cancellableOrders.push({ id: order.id, token: spec.token });
        }
      }

      // 20 crossing BUY/SELL orders + parallel cancels (> 24 concurrent mutating requests)
      const orderRacePromises = [
        postOrderHttp(baseUrl, marketId, alice.token, {
          side: 'SELL',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 50,
          quantity: 10,
        }),
        postOrderHttp(baseUrl, marketId, bob.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 60,
          quantity: 12,
        }),
        postOrderHttp(baseUrl, marketId, carol.token, {
          side: 'SELL',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 55,
          quantity: 10,
        }),
        postOrderHttp(baseUrl, marketId, dave.token, {
          side: 'SELL',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 42,
          quantity: 10,
        }),
        postOrderHttp(baseUrl, marketId, alice.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 59,
          quantity: 15,
        }),
        postOrderHttp(baseUrl, marketId, bob.token, {
          side: 'SELL',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 40,
          quantity: 12,
        }),
        postOrderHttp(baseUrl, marketId, carol.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 47,
          quantity: 15,
        }),
        postOrderHttp(baseUrl, marketId, dave.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 57,
          quantity: 15,
        }),
        postOrderHttp(baseUrl, marketId, alice.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'MARKET',
          quantity: 5,
        }),
        postOrderHttp(baseUrl, marketId, bob.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'MARKET',
          quantity: 5,
        }),
        postOrderHttp(baseUrl, marketId, carol.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 61,
          quantity: 8,
        }),
        postOrderHttp(baseUrl, marketId, dave.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 49,
          quantity: 8,
        }),
        postOrderHttp(baseUrl, marketId, alice.token, {
          side: 'SELL',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 56,
          quantity: 6,
        }),
        postOrderHttp(baseUrl, marketId, bob.token, {
          side: 'SELL',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 43,
          quantity: 6,
        }),
        postOrderHttp(baseUrl, marketId, carol.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 53,
          quantity: 10,
        }),
        postOrderHttp(baseUrl, marketId, dave.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 45,
          quantity: 10,
        }),
        postOrderHttp(baseUrl, marketId, alice.token, {
          side: 'BUY',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 48,
          quantity: 10,
        }),
        postOrderHttp(baseUrl, marketId, bob.token, {
          side: 'BUY',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 38,
          quantity: 10,
        }),
        postOrderHttp(baseUrl, marketId, carol.token, {
          side: 'SELL',
          outcome: 'YES',
          orderType: 'LIMIT',
          priceCents: 65,
          quantity: 5,
        }),
        postOrderHttp(baseUrl, marketId, dave.token, {
          side: 'SELL',
          outcome: 'NO',
          orderType: 'LIMIT',
          priceCents: 52,
          quantity: 5,
        }),
      ];

      const cancelRacePromises = cancellableOrders.map((c) =>
        deleteOrderHttp(baseUrl, c.id, c.token),
      );

      const [orderResults, cancelResults] = await Promise.all([
        Promise.all(orderRacePromises),
        Promise.all(cancelRacePromises),
      ]);

      for (const res of orderResults) {
        expect([201, 409, 422]).toContain(res.status);
        expect(res.status).not.toBe(500);
      }
      for (const res of cancelResults) {
        expect([200, 409]).toContain(res.status);
        expect(res.status).not.toBe(500);
      }

      // Verify exact held_cents === price_cents * remaining_quantity for all resting orders
      const ordersRes = await ctx.pool.query<{
        id: string;
        side: 'BUY' | 'SELL';
        order_type: 'LIMIT' | 'MARKET';
        price_cents: number | null;
        remaining_quantity: string;
        held_cents: string;
        status: string;
      }>(
        `SELECT id, side, order_type, price_cents, remaining_quantity, held_cents, status
         FROM orders
         WHERE market_id = $1`,
        [marketId],
      );

      for (const row of ordersRes.rows) {
        const remainingQty = Number(row.remaining_quantity);
        const heldCents = Number(row.held_cents);
        if (row.status === 'OPEN' || row.status === 'PARTIALLY_FILLED') {
          expect(row.order_type).toBe('LIMIT');
          expect(remainingQty).toBeGreaterThan(0);
          if (row.side === 'BUY') {
            expect(heldCents).toBe((row.price_cents ?? 0) * remainingQty);
          } else {
            expect(heldCents).toBe(0);
          }
        } else {
          expect(remainingQty).toBe(0);
          expect(heldCents).toBe(0);
        }
      }

      await assertAllSystemInvariants();
    } finally {
      await app.close();
    }
  });
});
