import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SIGNUP_GRANT_CENTS, VC_CENTS } from '@pulsebook/shared';
import { withTransaction } from '../src/db/pool.js';
import {
  createMarketEscrowAccount,
  createUserAccountsAndGrant,
  getMarketLedgerAudit,
  getUserCashBalances,
  verifySystemInvariants,
} from '../src/ledger/ledgerService.js';
import {
  MarketClosedError,
  OrderConflictError,
  OrderForbiddenError,
  OrderUnprocessableError,
  SelfTradeError,
  cancelOrder,
  placeOrder,
} from '../src/matching/matchingEngine.js';
import { createTestDb, type TestDbContext } from './helpers/test-db.js';

describe('M2 Matching Engine: 8 Canonical Cases, Holds, IOC, Self-Trade & Cancel', () => {
  let ctx: TestDbContext;

  beforeAll(async () => {
    ctx = await createTestDb();
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function createUser(username: string, grantCents = SIGNUP_GRANT_CENTS): Promise<string> {
    const id = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO users (id, email, username, password_hash, role, is_sandbox)
         VALUES ($1, $2, $3, 'scrypt:test:hash', 'TRADER', false)`,
        [id, `${username}@pulsebook.test`, username],
      );
      await createUserAccountsAndGrant(client, id, grantCents);
    });
    return id;
  }

  async function createMarket(creatorId: string, closesInSeconds = 86_400): Promise<string> {
    const id = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO markets (id, slug, title, description, category, creator_id, status, closes_at)
         VALUES ($1, $2, 'Matching Test Market', 'Test description for matching engine.', 'Technology', $3, 'OPEN', NOW() + ($4 || ' seconds')::interval)`,
        [id, `m-${id.slice(0, 8)}`, creatorId, closesInSeconds],
      );
      await createMarketEscrowAccount(client, id);
    });
    return id;
  }

  async function getPosition(marketId: string, userId: string) {
    const res = await ctx.pool.query<{
      yes_shares: number;
      held_yes_shares: number;
      no_shares: number;
      held_no_shares: number;
    }>(
      `SELECT yes_shares, held_yes_shares, no_shares, held_no_shares
       FROM market_positions
       WHERE market_id = $1 AND user_id = $2`,
      [marketId, userId],
    );
    return res.rows[0] ?? {
      yes_shares: 0,
      held_yes_shares: 0,
      no_shares: 0,
      held_no_shares: 0,
    };
  }

  async function assertAllInvariants() {
    const invariants = await withTransaction(ctx.pool, (client) =>
      verifySystemInvariants(client),
    );
    expect(invariants.allInvariantsHold).toBe(true);
    expect(invariants.ledgerBalanceSumCents).toBe(0);
    expect(invariants.negativeNonTreasuryCount).toBe(0);
    expect(invariants.unbalancedTransactionCount).toBe(0);
    expect(invariants.escrowMismatchCount).toBe(0);
  }

  it('executes all 8 (Taker, Maker) canonical matching cases while conserving escrow and double-entry invariants', async () => {
    const alice = await createUser('alice');
    const bob = await createUser('bob');
    const carol = await createUser('carol');
    const dave = await createUser('dave');
    const marketId = await createMarket(alice);

    // Case 5: MINT — Taker BUY YES @ 60 vs Maker BUY NO @ 40
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 40,
      quantity: 10,
    });
    const mint1 = await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 60,
      quantity: 10,
    });
    expect(mint1.trades).toHaveLength(1);
    expect(mint1.trades[0]!.tradeType).toBe('MINT');
    expect(mint1.trades[0]!.canonicalPrice).toBe(60);
    expect(await getPosition(marketId, alice)).toMatchObject({ yes_shares: 10, no_shares: 0 });
    expect(await getPosition(marketId, bob)).toMatchObject({ yes_shares: 0, no_shares: 10 });

    // Case 6: MINT — Taker BUY NO @ 35 vs Maker BUY YES @ 65
    await placeOrder(ctx.pool, {
      marketId,
      userId: carol,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 65,
      quantity: 8,
    });
    const mint2 = await placeOrder(ctx.pool, {
      marketId,
      userId: dave,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 35,
      quantity: 8,
    });
    expect(mint2.trades).toHaveLength(1);
    expect(mint2.trades[0]!.tradeType).toBe('MINT');
    expect(mint2.trades[0]!.canonicalPrice).toBe(65);
    expect(await getPosition(marketId, carol)).toMatchObject({ yes_shares: 8 });
    expect(await getPosition(marketId, dave)).toMatchObject({ no_shares: 8 });

    // Case 1: TRANSFER_YES — Taker BUY YES @ 62 vs Maker SELL YES @ 62
    await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'SELL',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 62,
      quantity: 5,
    });
    const txYes1 = await placeOrder(ctx.pool, {
      marketId,
      userId: carol,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 62,
      quantity: 5,
    });
    expect(txYes1.trades).toHaveLength(1);
    expect(txYes1.trades[0]!.tradeType).toBe('TRANSFER_YES');
    expect(await getPosition(marketId, alice)).toMatchObject({ yes_shares: 5, held_yes_shares: 0 });
    expect(await getPosition(marketId, carol)).toMatchObject({ yes_shares: 13 });

    // Case 2: TRANSFER_YES — Taker SELL YES @ 58 vs Maker BUY YES @ 58
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 58,
      quantity: 3,
    });
    const txYes2 = await placeOrder(ctx.pool, {
      marketId,
      userId: carol,
      side: 'SELL',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 58,
      quantity: 3,
    });
    expect(txYes2.trades).toHaveLength(1);
    expect(txYes2.trades[0]!.tradeType).toBe('TRANSFER_YES');
    expect(await getPosition(marketId, bob)).toMatchObject({ yes_shares: 3, no_shares: 10 });
    expect(await getPosition(marketId, carol)).toMatchObject({ yes_shares: 10 });

    // Case 3: TRANSFER_NO — Taker BUY NO @ 41 vs Maker SELL NO @ 41
    await placeOrder(ctx.pool, {
      marketId,
      userId: dave,
      side: 'SELL',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 41,
      quantity: 4,
    });
    const txNo1 = await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 41,
      quantity: 4,
    });
    expect(txNo1.trades).toHaveLength(1);
    expect(txNo1.trades[0]!.tradeType).toBe('TRANSFER_NO');
    expect(txNo1.trades[0]!.canonicalPrice).toBe(59);
    expect(await getPosition(marketId, dave)).toMatchObject({ no_shares: 4, held_no_shares: 0 });
    expect(await getPosition(marketId, alice)).toMatchObject({ yes_shares: 5, no_shares: 4 });

    // Case 4: TRANSFER_NO — Taker SELL NO @ 39 vs Maker BUY NO @ 39
    await placeOrder(ctx.pool, {
      marketId,
      userId: carol,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 39,
      quantity: 2,
    });
    const txNo2 = await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'SELL',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 39,
      quantity: 2,
    });
    expect(txNo2.trades).toHaveLength(1);
    expect(txNo2.trades[0]!.tradeType).toBe('TRANSFER_NO');
    expect(txNo2.trades[0]!.canonicalPrice).toBe(61);
    expect(await getPosition(marketId, carol)).toMatchObject({ yes_shares: 10, no_shares: 2 });
    expect(await getPosition(marketId, bob)).toMatchObject({ yes_shares: 3, no_shares: 8 });

    // Case 7: MERGE — Taker SELL YES @ 60 vs Maker SELL NO @ 40 (canonical bid @ 60)
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'SELL',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 40,
      quantity: 4,
    });
    const merge1 = await placeOrder(ctx.pool, {
      marketId,
      userId: carol,
      side: 'SELL',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 60,
      quantity: 4,
    });
    expect(merge1.trades).toHaveLength(1);
    expect(merge1.trades[0]!.tradeType).toBe('MERGE');
    expect(merge1.trades[0]!.canonicalPrice).toBe(60);

    // Case 8: MERGE — Taker SELL NO @ 45 vs Maker SELL YES @ 55 (canonical ask @ 55)
    await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'SELL',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 55,
      quantity: 3,
    });
    const merge2 = await placeOrder(ctx.pool, {
      marketId,
      userId: dave,
      side: 'SELL',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 45,
      quantity: 3,
    });
    expect(merge2.trades).toHaveLength(1);
    expect(merge2.trades[0]!.tradeType).toBe('MERGE');
    expect(merge2.trades[0]!.canonicalPrice).toBe(55);

    // Initial mints: 10 + 8 = 18 pairs; merges: 4 + 3 = 7 pairs => 11 pairs = 1,100c escrow
    const audit = await withTransaction(ctx.pool, (client) =>
      getMarketLedgerAudit(client, marketId),
    );
    expect(audit?.totalYesShares).toBe(11);
    expect(audit?.totalNoShares).toBe(11);
    expect(audit?.escrowBalanceCents).toBe(11 * VC_CENTS);
    expect(audit?.invariantBalanced).toBe(true);

    await assertAllInvariants();
  });

  it('refunds LIMIT BUY price improvement and preserves held_cents === price_cents * remaining_quantity', async () => {
    const maker = await createUser('maker');
    const taker = await createUser('taker');
    const marketId = await createMarket(maker);

    // Maker posts BUY NO @ 40c (equivalent to YES ASK @ 60c) for 4 shares
    await placeOrder(ctx.pool, {
      marketId,
      userId: maker,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 40,
      quantity: 4,
    });

    // Taker posts LIMIT BUY YES @ 75c for 10 shares:
    // - 4 shares fill at maker's 60c (saving 15c * 4 = 60c refunded to available)
    // - 6 shares rest at 75c -> held_cents must equal 75 * 6 = 450c
    const res = await placeOrder(ctx.pool, {
      marketId,
      userId: taker,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 75,
      quantity: 10,
    });

    expect(res.order.status).toBe('PARTIALLY_FILLED');
    expect(res.order.filledQuantity).toBe(4);
    expect(res.order.remainingQuantity).toBe(6);
    expect(res.order.heldCents).toBe(75 * 6);
    expect(res.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 60 * 4 - 75 * 6);
    expect(res.heldBalanceCents).toBe(75 * 6);

    await assertAllInvariants();
  });

  it('handles MARKET (IOC) partial fills and rolls back 0-fill MARKET orders with 422', async () => {
    const maker = await createUser('maker');
    const taker = await createUser('taker', 500);
    const brokeUser = await createUser('broke', 30);
    const marketId = await createMarket(maker);

    // No liquidity at all -> 422 NO_LIQUIDITY
    await expect(
      placeOrder(ctx.pool, {
        marketId,
        userId: taker,
        side: 'BUY',
        outcome: 'YES',
        orderType: 'MARKET',
        priceCents: null,
        quantity: 5,
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'NO_LIQUIDITY',
    });

    // Maker provides 3 YES @ 60c (BUY NO @ 40c)
    await placeOrder(ctx.pool, {
      marketId,
      userId: maker,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 40,
      quantity: 3,
    });

    // Broke user with 30c cannot afford 1 share @ 60c -> 422 INSUFFICIENT_BALANCE + 0 rows inserted
    await expect(
      placeOrder(ctx.pool, {
        marketId,
        userId: brokeUser,
        side: 'BUY',
        outcome: 'YES',
        orderType: 'MARKET',
        priceCents: null,
        quantity: 2,
      }),
    ).rejects.toBeInstanceOf(OrderUnprocessableError);

    const brokeOrders = await ctx.pool.query(
      `SELECT COUNT(*) AS cnt FROM orders WHERE user_id = $1`,
      [brokeUser],
    );
    expect(Number(brokeOrders.rows[0]!.cnt)).toBe(0);

    // Taker submits MARKET BUY YES qty 10 -> fills 3 @ 60c = 180c, cancels remaining 7 as IOC_PARTIAL_FILL
    const partialRes = await placeOrder(ctx.pool, {
      marketId,
      userId: taker,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'MARKET',
      priceCents: null,
      quantity: 10,
    });
    expect(partialRes.order.status).toBe('CANCELLED');
    expect(partialRes.order.cancelReason).toBe('IOC_PARTIAL_FILL');
    expect(partialRes.order.filledQuantity).toBe(3);
    expect(partialRes.order.remainingQuantity).toBe(0);
    expect(partialRes.order.heldCents).toBe(0);
    expect(partialRes.availableBalanceCents).toBe(500 - 180);
    expect(partialRes.heldBalanceCents).toBe(0);

    // MARKET SELL with 0 shares -> 422 INSUFFICIENT_SHARES
    await placeOrder(ctx.pool, {
      marketId,
      userId: maker,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 50,
      quantity: 2,
    });
    await expect(
      placeOrder(ctx.pool, {
        marketId,
        userId: brokeUser,
        side: 'SELL',
        outcome: 'YES',
        orderType: 'MARKET',
        priceCents: null,
        quantity: 1,
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'INSUFFICIENT_SHARES',
    });

    await assertAllInvariants();
  });

  it('prevents self-trades with 409 SELF_TRADE_PREVENTED and rolls back earlier fills atomically', async () => {
    const other = await createUser('other');
    const trader = await createUser('trader');
    const marketId = await createMarket(other);

    // Best ask @ 50c from other (BUY NO @ 50c)
    await placeOrder(ctx.pool, {
      marketId,
      userId: other,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 50,
      quantity: 2,
    });

    // Second ask @ 60c from trader themselves (BUY NO @ 40c)
    await placeOrder(ctx.pool, {
      marketId,
      userId: trader,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 40,
      quantity: 5,
    });

    const beforeCashTrader = await withTransaction(ctx.pool, (c) =>
      getUserCashBalances(c, trader),
    );
    const beforeCashOther = await withTransaction(ctx.pool, (c) =>
      getUserCashBalances(c, other),
    );

    // Trader attempts BUY YES @ 65c for 5 shares -> crosses other (2) and self (3) -> must roll back ALL
    await expect(
      placeOrder(ctx.pool, {
        marketId,
        userId: trader,
        side: 'BUY',
        outcome: 'YES',
        orderType: 'LIMIT',
        priceCents: 65,
        quantity: 5,
      }),
    ).rejects.toBeInstanceOf(SelfTradeError);

    const afterCashTrader = await withTransaction(ctx.pool, (c) =>
      getUserCashBalances(c, trader),
    );
    const afterCashOther = await withTransaction(ctx.pool, (c) =>
      getUserCashBalances(c, other),
    );

    expect(afterCashTrader).toEqual(beforeCashTrader);
    expect(afterCashOther).toEqual(beforeCashOther);

    const tradeCountRes = await ctx.pool.query(
      `SELECT COUNT(*) AS cnt FROM trades WHERE market_id = $1`,
      [marketId],
    );
    expect(Number(tradeCountRes.rows[0]!.cnt)).toBe(0);

    await assertAllInvariants();
  });

  it('rejects orders with 409 MARKET_CLOSED when closes_at is in the past', async () => {
    const trader = await createUser('trader');
    const expiredMarketId = await createMarket(trader, -60);

    await expect(
      placeOrder(ctx.pool, {
        marketId: expiredMarketId,
        userId: trader,
        side: 'BUY',
        outcome: 'YES',
        orderType: 'LIMIT',
        priceCents: 50,
        quantity: 5,
      }),
    ).rejects.toBeInstanceOf(MarketClosedError);

    await assertAllInvariants();
  });

  it('releases cash and share holds on cancelOrder and enforces ownership & status checks', async () => {
    const alice = await createUser('alice');
    const bob = await createUser('bob');
    const marketId = await createMarket(alice);

    // Mint 5 YES to Alice, 5 NO to Bob
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 40,
      quantity: 5,
    });
    const aliceBuy = await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 60,
      quantity: 5,
    });

    // Filled order cannot be cancelled
    await expect(
      cancelOrder(ctx.pool, {
        orderId: aliceBuy.order.id,
        actorUserId: alice,
        actorRole: 'TRADER',
      }),
    ).rejects.toBeInstanceOf(OrderConflictError);

    // Alice places resting BUY YES @ 45c x 4 (180c held) and resting SELL YES @ 80c x 3 (3 held_yes_shares)
    const restingBuy = await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 45,
      quantity: 4,
    });
    const restingSell = await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'SELL',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 80,
      quantity: 3,
    });

    // Bob cannot cancel Alice's order
    await expect(
      cancelOrder(ctx.pool, {
        orderId: restingBuy.order.id,
        actorUserId: bob,
        actorRole: 'TRADER',
      }),
    ).rejects.toBeInstanceOf(OrderForbiddenError);

    // Alice cancels restingBuy -> releases 180c
    const cancelBuy = await cancelOrder(ctx.pool, {
      orderId: restingBuy.order.id,
      actorUserId: alice,
      actorRole: 'TRADER',
    });
    expect(cancelBuy.order.status).toBe('CANCELLED');
    expect(cancelBuy.order.remainingQuantity).toBe(0);
    expect(cancelBuy.order.heldCents).toBe(0);
    expect(cancelBuy.heldBalanceCents).toBe(0);
    expect(cancelBuy.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 300);

    // Admin can cancel Alice's restingSell -> releases 3 held_yes_shares
    const admin = await createUser('admin');
    const cancelSell = await cancelOrder(ctx.pool, {
      orderId: restingSell.order.id,
      actorUserId: admin,
      actorRole: 'ADMIN',
    });
    expect(cancelSell.order.status).toBe('CANCELLED');
    expect(await getPosition(marketId, alice)).toMatchObject({
      yes_shares: 5,
      held_yes_shares: 0,
    });

    await assertAllInvariants();
  });
});
