import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SIGNUP_GRANT_CENTS } from '@pulsebook/shared';
import { withTransaction } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import {
  createMarketEscrowAccount,
  createUserAccountsAndGrant,
  getUserCashBalances,
  verifySystemInvariants,
} from '../src/ledger/ledgerService.js';
import { placeOrder } from '../src/matching/matchingEngine.js';
import {
  ResolutionError,
  closeMarket,
  fileDispute,
  proposeResolution,
  resolveMarket,
} from '../src/resolution/resolutionService.js';
import { createTestDb, type TestDbContext } from './helpers/test-db.js';

describe('M2 Resolution Service, Disputes, Atomic Settlement & Seeding', () => {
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

  async function createUser(
    username: string,
    role: 'TRADER' | 'MODERATOR' | 'ADMIN' = 'TRADER',
  ): Promise<string> {
    const id = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO users (id, email, username, password_hash, role, is_sandbox)
         VALUES ($1, $2, $3, 'scrypt:test:hash', $4, false)`,
        [id, `${username}@pulsebook.test`, username, role],
      );
      await createUserAccountsAndGrant(client, id, SIGNUP_GRANT_CENTS);
    });
    return id;
  }

  async function createMarket(creatorId: string): Promise<string> {
    const id = randomUUID();
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO markets (id, slug, title, description, category, creator_id, status, closes_at)
         VALUES ($1, $2, 'Resolution Test Market', 'Resolution description for tests.', 'Finance', $3, 'OPEN', NOW() + INTERVAL '7 days')`,
        [id, `res-${id.slice(0, 8)}`, creatorId],
      );
      await createMarketEscrowAccount(client, id);
    });
    return id;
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

  it('closes a market, releases open cash & share holds, and writes audit_logs', async () => {
    const moderator = await createUser('mod', 'MODERATOR');
    const alice = await createUser('alice');
    const bob = await createUser('bob');
    const marketId = await createMarket(moderator);

    // Mint 5 YES to Alice, 5 NO to Bob
    await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 60,
      quantity: 5,
    });
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 40,
      quantity: 5,
    });

    // Resting orders from both Alice (sell YES) and Bob (buy NO)
    await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'SELL',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 80,
      quantity: 3,
    });
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 30,
      quantity: 4,
    });

    const closeRes = await closeMarket(ctx.pool, {
      marketId,
      actorId: moderator,
    });
    expect(closeRes.status).toBe('CLOSED');
    expect(closeRes.cancelledOrderCount).toBe(2);

    const bobCash = await withTransaction(ctx.pool, (c) => getUserCashBalances(c, bob));
    expect(bobCash.heldBalanceCents).toBe(0);
    expect(bobCash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 200);

    const auditRes = await ctx.pool.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE target_id = $1`,
      [marketId],
    );
    expect(auditRes.rows.map((r) => r.action)).toContain('MARKET_CLOSE');

    await assertAllInvariants();
  });

  it('handles proposeResolution, dispute rules (403 self-dispute, 409 duplicate), and REJECTED dispute on YES resolve', async () => {
    const moderator = await createUser('mod', 'MODERATOR');
    const alice = await createUser('alice');
    const bob = await createUser('bob');
    const marketId = await createMarket(moderator);

    // Mint 10 pairs at 70c/30c
    await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 70,
      quantity: 10,
    });
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 30,
      quantity: 10,
    });
    // Add resting order to confirm proposeResolution from OPEN auto-cancels it
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 20,
      quantity: 5,
    });

    const propRes = await proposeResolution(ctx.pool, {
      marketId,
      actorId: moderator,
      outcome: 'YES',
      resolutionNotes: 'Official verification confirmed YES.',
      resolutionEvidenceUrl: 'https://example.com/evidence',
    });
    expect(propRes.status).toBe('PROPOSED_RESOLUTION');
    expect(propRes.proposedOutcome).toBe('YES');
    expect(propRes.cancelledOrderCount).toBe(1);
    await assertAllInvariants();

    // Proposer cannot dispute own proposal (403)
    await expect(
      fileDispute(ctx.pool, {
        marketId,
        disputerId: moderator,
        reason: 'Self dispute attempt',
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'SELF_DISPUTE_FORBIDDEN',
    });

    // Bob files valid dispute
    const dispute1 = await fileDispute(ctx.pool, {
      marketId,
      disputerId: bob,
      reason: 'Source metric had a revision pending.',
      evidenceUrl: 'https://example.com/counter-evidence',
    });
    expect(dispute1.marketStatus).toBe('DISPUTED');
    expect(dispute1.dispute.status).toBe('OPEN');

    // Bob cannot file duplicate OPEN dispute on same market (409)
    await expect(
      fileDispute(ctx.pool, {
        marketId,
        disputerId: bob,
        reason: 'Second dispute attempt from same user',
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'DUPLICATE_DISPUTE',
    });

    // Finalize as YES -> dispute REJECTED, Alice receives 1000c, Bob receives 0c
    const resolved = await resolveMarket(ctx.pool, {
      marketId,
      actorId: moderator,
      outcome: 'YES',
    });
    expect(resolved.status).toBe('SETTLED');
    expect(resolved.resolvedOutcome).toBe('YES');
    expect(resolved.totalPayoutCents).toBe(1000);
    expect(resolved.disputesUpdatedCount).toBe(1);

    const disputeRow = await ctx.pool.query<{ status: string }>(
      `SELECT status FROM market_disputes WHERE id = $1`,
      [dispute1.dispute.id],
    );
    expect(disputeRow.rows[0]!.status).toBe('REJECTED');

    const aliceCash = await withTransaction(ctx.pool, (c) => getUserCashBalances(c, alice));
    const bobCash = await withTransaction(ctx.pool, (c) => getUserCashBalances(c, bob));
    expect(aliceCash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 700 + 1000);
    expect(bobCash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 300);

    await assertAllInvariants();
  });

  it('marks disputes UPHELD when resolveMarket overrides proposed_outcome to NO', async () => {
    const moderator = await createUser('mod', 'MODERATOR');
    const admin = await createUser('admin', 'ADMIN');
    const alice = await createUser('alice');
    const bob = await createUser('bob');
    const marketId = await createMarket(moderator);

    await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 60,
      quantity: 10,
    });
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 40,
      quantity: 10,
    });

    await proposeResolution(ctx.pool, {
      marketId,
      actorId: moderator,
      outcome: 'YES',
      resolutionNotes: 'Initial proposal YES.',
    });

    const dispute = await fileDispute(ctx.pool, {
      marketId,
      disputerId: bob,
      reason: 'Condition actually resolved NO.',
    });

    const resolved = await resolveMarket(ctx.pool, {
      marketId,
      actorId: admin,
      outcome: 'NO',
      resolutionNotes: 'Upheld dispute after audit.',
    });
    expect(resolved.status).toBe('SETTLED');
    expect(resolved.resolvedOutcome).toBe('NO');
    expect(resolved.totalPayoutCents).toBe(1000);

    const disputeRow = await ctx.pool.query<{ status: string }>(
      `SELECT status FROM market_disputes WHERE id = $1`,
      [dispute.dispute.id],
    );
    expect(disputeRow.rows[0]!.status).toBe('UPHELD');

    const aliceCash = await withTransaction(ctx.pool, (c) => getUserCashBalances(c, alice));
    const bobCash = await withTransaction(ctx.pool, (c) => getUserCashBalances(c, bob));
    expect(aliceCash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 600);
    expect(bobCash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 400 + 1000);

    await assertAllInvariants();
  });

  it('settles VOID markets at 50c per YES and 50c per NO even after secondary transfers', async () => {
    const moderator = await createUser('mod', 'MODERATOR');
    const alice = await createUser('alice');
    const bob = await createUser('bob');
    const carol = await createUser('carol');
    const marketId = await createMarket(moderator);

    // Mint 10 pairs: Alice YES @ 80c, Bob NO @ 20c
    await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 80,
      quantity: 10,
    });
    await placeOrder(ctx.pool, {
      marketId,
      userId: bob,
      side: 'BUY',
      outcome: 'NO',
      orderType: 'LIMIT',
      priceCents: 20,
      quantity: 10,
    });

    // Secondary transfer: Alice sells 4 YES to Carol @ 75c
    await placeOrder(ctx.pool, {
      marketId,
      userId: alice,
      side: 'SELL',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 75,
      quantity: 4,
    });
    await placeOrder(ctx.pool, {
      marketId,
      userId: carol,
      side: 'BUY',
      outcome: 'YES',
      orderType: 'LIMIT',
      priceCents: 75,
      quantity: 4,
    });

    await proposeResolution(ctx.pool, {
      marketId,
      actorId: moderator,
      outcome: 'VOID',
      resolutionNotes: 'Event postponed indefinitely.',
    });

    const resolved = await resolveMarket(ctx.pool, {
      marketId,
      actorId: moderator,
      outcome: 'VOID',
    });
    expect(resolved.status).toBe('VOIDED');
    expect(resolved.resolvedOutcome).toBe('VOID');
    expect(resolved.totalPayoutCents).toBe(1000);

    // Alice holds 6 YES -> 300c, Carol holds 4 YES -> 200c, Bob holds 10 NO -> 500c
    const aliceCash = await withTransaction(ctx.pool, (c) => getUserCashBalances(c, alice));
    const carolCash = await withTransaction(ctx.pool, (c) => getUserCashBalances(c, carol));
    const bobCash = await withTransaction(ctx.pool, (c) => getUserCashBalances(c, bob));
    expect(aliceCash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 800 + 300 + 300);
    expect(carolCash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 300 + 200);
    expect(bobCash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS - 200 + 500);

    // Cannot resolve twice
    await expect(
      resolveMarket(ctx.pool, {
        marketId,
        actorId: moderator,
        outcome: 'VOID',
      }),
    ).rejects.toBeInstanceOf(ResolutionError);

    await assertAllInvariants();
  });

  it('seeds demo accounts and 6 markets idempotently while satisfying all system invariants', async () => {
    const first = await seedDatabase(ctx.pool);
    expect(first.seeded).toBe(true);

    const second = await seedDatabase(ctx.pool);
    expect(second.seeded).toBe(false);

    const marketCountRes = await ctx.pool.query<{ status: string; cnt: number }>(
      `SELECT status, COUNT(*) AS cnt FROM markets GROUP BY status`,
    );
    const counts = new Map(marketCountRes.rows.map((r) => [r.status, Number(r.cnt)]));
    expect(counts.get('OPEN')).toBe(4);
    expect(counts.get('PROPOSED_RESOLUTION')).toBe(1);
    expect(counts.get('SETTLED')).toBe(1);

    await assertAllInvariants();
  });
});
