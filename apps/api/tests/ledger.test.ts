import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SIGNUP_GRANT_CENTS,
  computeMarkPriceCents,
  computeMarketOrderAffordableQty,
  formatVC,
  fromCanonicalPrice,
  toCanonicalOrder,
} from '@pulsebook/shared';
import { runMigrations } from '../src/db/migrate.js';
import { ensureAndLockMarketPositions, withTransaction } from '../src/db/pool.js';
import {
  InsufficientFundsError,
  LedgerInvariantError,
  createMarketEscrowAccount,
  createUserAccountsAndGrant,
  ensureTreasuryAccount,
  getMarketLedgerAudit,
  getUserCashBalances,
  getUserLedgerAccountIds,
  postLedgerTransaction,
  verifySystemInvariants,
} from '../src/ledger/ledgerService.js';
import { createTestDb, type TestDbContext } from './helpers/test-db.js';

describe('M1 Foundation: Schema, Double-Entry Ledger & Shared Math', () => {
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

  async function insertUser(username: string, role: 'TRADER' | 'MODERATOR' | 'ADMIN' = 'TRADER') {
    const id = randomUUID();
    await ctx.pool.query(
      `INSERT INTO users (id, email, username, password_hash, role, is_sandbox)
       VALUES ($1, $2, $3, 'scrypt:test:hash', $4, false)`,
      [id, `${username}@example.test`, username, role],
    );
    return id;
  }

  async function insertMarket(creatorId: string, slug = `market-${randomUUID().slice(0, 8)}`) {
    const id = randomUUID();
    await ctx.pool.query(
      `INSERT INTO markets (id, slug, title, description, category, creator_id, status, closes_at)
       VALUES ($1, $2, 'Test Market', 'A test prediction market description.', 'Technology', $3, 'OPEN', NOW() + INTERVAL '7 days')`,
      [id, slug, creatorId],
    );
    return id;
  }

  it('runs migrations idempotently without re-applying existing files', async () => {
    const appliedSecondTime = await runMigrations(ctx.pool);
    expect(appliedSecondTime).toEqual([]);

    const res = await ctx.pool.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations ORDER BY filename ASC',
    );
    expect(res.rows.map((r) => r.filename)).toContain('001_initial_schema.sql');
  });

  it('enforces single TREASURY_ISSUANCE account via uq_treasury_account', async () => {
    const treasuryId = await withTransaction(ctx.pool, async (client) => {
      const id1 = await ensureTreasuryAccount(client);
      const id2 = await ensureTreasuryAccount(client);
      expect(id2).toBe(id1);
      return id1;
    });
    expect(treasuryId).toBeTruthy();

    await expect(
      ctx.pool.query(
        `INSERT INTO ledger_accounts (id, account_type, user_id, market_id, balance)
         VALUES ($1, 'TREASURY_ISSUANCE', NULL, NULL, 0)`,
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('creates user accounts and balanced SIGNUP_GRANT double-entry transaction', async () => {
    const userId = await insertUser('alice');

    await withTransaction(ctx.pool, async (client) => {
      const res = await createUserAccountsAndGrant(client, userId, SIGNUP_GRANT_CENTS);
      expect(res.grantTransactionId).toBeTruthy();

      const cash = await getUserCashBalances(client, userId);
      expect(cash.availableBalanceCents).toBe(SIGNUP_GRANT_CENTS);
      expect(cash.heldBalanceCents).toBe(0);

      const invariants = await verifySystemInvariants(client);
      expect(invariants.allInvariantsHold).toBe(true);
      expect(invariants.ledgerBalanceSumCents).toBe(0);
      expect(invariants.negativeNonTreasuryCount).toBe(0);
      expect(invariants.unbalancedTransactionCount).toBe(0);
      expect(invariants.escrowMismatchCount).toBe(0);
    });
  });

  it('rejects unbalanced raw ledger_entries at COMMIT via DEFERRABLE trigger', async () => {
    const userId = await insertUser('bob');
    const { availableAccountId } = await withTransaction(ctx.pool, async (client) => {
      return createUserAccountsAndGrant(client, userId, SIGNUP_GRANT_CENTS);
    });
    const treasuryId = await withTransaction(ctx.pool, (client) => ensureTreasuryAccount(client));

    // Case 1: Single unbalanced entry
    const client1 = await ctx.pool.connect();
    try {
      await client1.query('BEGIN');
      const txId = randomUUID();
      await client1.query(
        `INSERT INTO ledger_transactions (id, tx_type, reference_type, reference_id, description)
         VALUES ($1, 'ORDER_HOLD', 'ORDER', $2, 'Unbalanced test')`,
        [txId, randomUUID()],
      );
      // Succeeds until COMMIT because trigger is DEFERRABLE INITIALLY DEFERRED
      await client1.query(
        `INSERT INTO ledger_entries (id, transaction_id, account_id, amount, balance_after)
         VALUES ($1, $2, $3, 500, 1000500)`,
        [randomUUID(), txId, availableAccountId],
      );
      await expect(client1.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
    } finally {
      await client1.query('ROLLBACK').catch(() => undefined);
      client1.release();
    }

    // Case 2: Two entries summing to -100 instead of 0
    const client2 = await ctx.pool.connect();
    try {
      await client2.query('BEGIN');
      const txId = randomUUID();
      await client2.query(
        `INSERT INTO ledger_transactions (id, tx_type, reference_type, reference_id, description)
         VALUES ($1, 'SIGNUP_GRANT', 'USER', $2, 'Off-by-100 test')`,
        [txId, userId],
      );
      await client2.query(
        `INSERT INTO ledger_entries (id, transaction_id, account_id, amount, balance_after)
         VALUES ($1, $2, $3, -500, -1000500), ($4, $2, $5, 400, 1000400)`,
        [randomUUID(), txId, treasuryId, randomUUID(), availableAccountId],
      );
      await expect(client2.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
    } finally {
      await client2.query('ROLLBACK').catch(() => undefined);
      client2.release();
    }
  });

  it('rejects negative non-treasury balances via CHECK constraint and InsufficientFundsError', async () => {
    const userId = await insertUser('carol');
    const { availableAccountId, holdAccountId } = await withTransaction(ctx.pool, (client) =>
      createUserAccountsAndGrant(client, userId, 1_000),
    );

    // Direct SQL CHECK constraint test
    await expect(
      ctx.pool.query(`UPDATE ledger_accounts SET balance = -1 WHERE id = $1`, [availableAccountId]),
    ).rejects.toMatchObject({ code: '23514' });

    // Service-level InsufficientFundsError test
    await expect(
      withTransaction(ctx.pool, (client) =>
        postLedgerTransaction(client, {
          txType: 'ORDER_HOLD',
          referenceType: 'ORDER',
          referenceId: randomUUID(),
          description: 'Overdraft attempt',
          postings: [
            { accountId: availableAccountId, amountCents: -1_001 },
            { accountId: holdAccountId, amountCents: 1_001 },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(InsufficientFundsError);

    // Confirm balance untouched after rollback
    const cash = await withTransaction(ctx.pool, (client) => getUserCashBalances(client, userId));
    expect(cash).toEqual({ availableBalanceCents: 1_000, heldBalanceCents: 0 });
  });

  it('supports ORDER_HOLD, ORDER_RELEASE, and zero-amount posting skipping cleanly', async () => {
    const userId = await insertUser('dave');
    const orderId = randomUUID();

    await withTransaction(ctx.pool, async (client) => {
      const { availableAccountId, holdAccountId } = await createUserAccountsAndGrant(
        client,
        userId,
        SIGNUP_GRANT_CENTS,
      );

      // Hold 5,000 cents + a 0-cent no-op entry
      const holdTx = await postLedgerTransaction(client, {
        txType: 'ORDER_HOLD',
        referenceType: 'ORDER',
        referenceId: orderId,
        description: 'Limit buy order hold',
        postings: [
          { accountId: availableAccountId, amountCents: -5_000 },
          { accountId: holdAccountId, amountCents: 5_000 },
          { accountId: availableAccountId, amountCents: 0 },
        ],
      });
      expect(holdTx?.entries).toHaveLength(2);

      // All-zero postings return null without inserting transaction
      const noopTx = await postLedgerTransaction(client, {
        txType: 'ORDER_RELEASE',
        referenceType: 'ORDER',
        referenceId: orderId,
        description: 'No-op release',
        postings: [{ accountId: holdAccountId, amountCents: 0 }],
      });
      expect(noopTx).toBeNull();

      let cash = await getUserCashBalances(client, userId);
      expect(cash).toEqual({ availableBalanceCents: 995_000, heldBalanceCents: 5_000 });

      // Release 5,000 cents back
      await postLedgerTransaction(client, {
        txType: 'ORDER_RELEASE',
        referenceType: 'ORDER',
        referenceId: orderId,
        description: 'Cancel limit order release',
        postings: [
          { accountId: holdAccountId, amountCents: -5_000 },
          { accountId: availableAccountId, amountCents: 5_000 },
        ],
      });

      cash = await getUserCashBalances(client, userId);
      expect(cash).toEqual({ availableBalanceCents: 1_000_000, heldBalanceCents: 0 });
    });

    // Reject unbalanced in-memory postings before touching DB
    const { availableAccountId, holdAccountId } = await withTransaction(ctx.pool, (client) =>
      getUserLedgerAccountIds(client, userId),
    );
    await expect(
      withTransaction(ctx.pool, (client) =>
        postLedgerTransaction(client, {
          txType: 'ORDER_HOLD',
          referenceType: 'ORDER',
          referenceId: orderId,
          description: 'Bad sum',
          postings: [
            { accountId: availableAccountId, amountCents: -500 },
            { accountId: holdAccountId, amountCents: 499 },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(LedgerInvariantError);
  });

  it('verifies MARKET_ESCROW conservation invariant across shares and detects mismatches', async () => {
    const yesBuyer = await insertUser('yes_buyer');
    const noBuyer = await insertUser('no_buyer');
    const marketId = await insertMarket(yesBuyer);

    await withTransaction(ctx.pool, async (client) => {
      const yesAccounts = await createUserAccountsAndGrant(client, yesBuyer, SIGNUP_GRANT_CENTS);
      const noAccounts = await createUserAccountsAndGrant(client, noBuyer, SIGNUP_GRANT_CENTS);
      const escrowId = await createMarketEscrowAccount(client, marketId);

      // Simulate MINT of 100 YES @ 60c + 100 NO @ 40c => 10,000c into MARKET_ESCROW
      await postLedgerTransaction(client, {
        txType: 'TRADE_MINT',
        referenceType: 'TRADE',
        referenceId: randomUUID(),
        description: 'Mint 100 YES/NO pairs at 60c',
        postings: [
          { accountId: yesAccounts.availableAccountId, amountCents: -6_000 },
          { accountId: noAccounts.availableAccountId, amountCents: -4_000 },
          { accountId: escrowId, amountCents: 10_000 },
        ],
      });

      await ensureAndLockMarketPositions(client, marketId, [yesBuyer, noBuyer]);
      await client.query(
        `UPDATE market_positions SET yes_shares = 100 WHERE market_id = $1 AND user_id = $2`,
        [marketId, yesBuyer],
      );
      await client.query(
        `UPDATE market_positions SET no_shares = 100 WHERE market_id = $1 AND user_id = $2`,
        [marketId, noBuyer],
      );

      const invariants = await verifySystemInvariants(client);
      expect(invariants.allInvariantsHold).toBe(true);

      const audit = await getMarketLedgerAudit(client, marketId);
      expect(audit).not.toBeNull();
      expect(audit!.escrowBalanceCents).toBe(10_000);
      expect(audit!.totalYesShares).toBe(100);
      expect(audit!.totalNoShares).toBe(100);
      expect(audit!.invariantBalanced).toBe(true);
      expect(audit!.recentTransactions).toHaveLength(1);
    });

    // Inject artificial share mismatch and confirm verifySystemInvariants catches it
    await ctx.pool.query(
      `UPDATE market_positions SET yes_shares = 101 WHERE market_id = $1 AND user_id = $2`,
      [marketId, yesBuyer],
    );
    const broken = await withTransaction(ctx.pool, (client) => verifySystemInvariants(client));
    expect(broken.allInvariantsHold).toBe(false);
    expect(broken.escrowMismatchCount).toBe(1);
  });

  it('computes canonical YES/NO conversions, affordable qty, mark prices, and VC formatting purely in integers', () => {
    expect(toCanonicalOrder('BUY', 'YES', 63)).toEqual({ canonicalSide: 'BID', canonicalPrice: 63 });
    expect(toCanonicalOrder('SELL', 'NO', 37)).toEqual({ canonicalSide: 'BID', canonicalPrice: 63 });
    expect(toCanonicalOrder('SELL', 'YES', 65)).toEqual({ canonicalSide: 'ASK', canonicalPrice: 65 });
    expect(toCanonicalOrder('BUY', 'NO', 35)).toEqual({ canonicalSide: 'ASK', canonicalPrice: 65 });
    expect(toCanonicalOrder('BUY', 'NO', null)).toEqual({ canonicalSide: 'ASK', canonicalPrice: null });

    expect(fromCanonicalPrice('YES', 63)).toBe(63);
    expect(fromCanonicalPrice('NO', 63)).toBe(37);

    expect(computeMarketOrderAffordableQty(1_000, 33)).toBe(30);
    expect(computeMarkPriceCents({
      status: 'OPEN',
      resolvedOutcome: null,
      lastTradeCanonicalPrice: null,
      bestBidCents: 60,
      bestAskCents: 65,
    })).toBe(63);
    expect(computeMarkPriceCents({
      status: 'SETTLED',
      resolvedOutcome: 'YES',
      lastTradeCanonicalPrice: 40,
      bestBidCents: null,
      bestAskCents: null,
    })).toBe(100);
    expect(computeMarkPriceCents({
      status: 'VOIDED',
      resolvedOutcome: 'VOID',
      lastTradeCanonicalPrice: 80,
      bestBidCents: null,
      bestAskCents: null,
    })).toBe(50);

    expect(formatVC(1_000_000)).toBe('10,000.00 VC');
    expect(formatVC(-505, { showSign: true })).toBe('-5.05 VC');
    expect(formatVC(250, { showSign: true, includeUnit: false })).toBe('+2.50');
  });
});
