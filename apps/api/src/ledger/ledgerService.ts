import { randomUUID } from 'node:crypto';
import {
  SIGNUP_GRANT_CENTS,
  VC_CENTS,
  type LedgerAccountType,
  type LedgerReferenceType,
  type LedgerTxType,
  type MarketLedgerAudit,
  type MarketStatus,
  type SystemInvariants,
} from '@pulsebook/shared';
import {
  lockLedgerAccountsSorted,
  toSafeInt,
  type DbClient,
  type LockedLedgerAccountRow,
} from '../db/pool.js';

export class LedgerInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerInvariantError';
  }
}

export class LedgerAccountNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerAccountNotFoundError';
  }
}

export class InsufficientFundsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InsufficientFundsError';
  }
}

export interface LedgerPostingInput {
  accountId: string;
  amountCents: number;
}

export interface PostLedgerTransactionInput {
  txType: LedgerTxType;
  referenceType: LedgerReferenceType;
  referenceId: string;
  description: string;
  postings: LedgerPostingInput[];
  lockedAccounts?: Map<string, LockedLedgerAccountRow>;
}

export interface PostedLedgerEntry {
  id: string;
  accountId: string;
  amountCents: number;
  balanceAfterCents: number;
}

export interface PostLedgerTransactionResult {
  transactionId: string;
  entries: PostedLedgerEntry[];
}

export async function ensureTreasuryAccount(client: DbClient): Promise<string> {
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM ledger_accounts WHERE account_type = 'TREASURY_ISSUANCE'`,
  );
  if (existing.rows[0]) {
    return existing.rows[0].id;
  }

  const id = randomUUID();
  await client.query(
    `INSERT INTO ledger_accounts (id, account_type, user_id, market_id, balance)
     VALUES ($1, 'TREASURY_ISSUANCE', NULL, NULL, 0)
     ON CONFLICT (account_type) WHERE account_type = 'TREASURY_ISSUANCE' DO NOTHING`,
    [id],
  );

  const resolved = await client.query<{ id: string }>(
    `SELECT id FROM ledger_accounts WHERE account_type = 'TREASURY_ISSUANCE'`,
  );
  if (!resolved.rows[0]) {
    throw new LedgerInvariantError('Failed to create or locate TREASURY_ISSUANCE account');
  }
  return resolved.rows[0].id;
}

export async function createUserAccountsAndGrant(
  client: DbClient,
  userId: string,
  grantCents: number = SIGNUP_GRANT_CENTS,
): Promise<{
  availableAccountId: string;
  holdAccountId: string;
  grantTransactionId: string | null;
}> {
  if (!Number.isSafeInteger(grantCents) || grantCents < 0) {
    throw new RangeError(`grantCents must be a non-negative safe integer, got ${grantCents}`);
  }

  const treasuryId = await ensureTreasuryAccount(client);

  await client.query(
    `INSERT INTO ledger_accounts (id, account_type, user_id, market_id, balance)
     VALUES ($1, 'USER_AVAILABLE', $2, NULL, 0),
            ($3, 'USER_HOLD', $2, NULL, 0)
     ON CONFLICT (account_type, user_id) WHERE user_id IS NOT NULL DO NOTHING`,
    [randomUUID(), userId, randomUUID()],
  );

  const { availableAccountId, holdAccountId } = await getUserLedgerAccountIds(client, userId);

  if (grantCents === 0) {
    return {
      availableAccountId,
      holdAccountId,
      grantTransactionId: null,
    };
  }

  const result = await postLedgerTransaction(client, {
    txType: 'SIGNUP_GRANT',
    referenceType: 'USER',
    referenceId: userId,
    description: `Initial virtual credit grant (${grantCents} cents)`,
    postings: [
      { accountId: treasuryId, amountCents: -grantCents },
      { accountId: availableAccountId, amountCents: grantCents },
    ],
  });

  return {
    availableAccountId,
    holdAccountId,
    grantTransactionId: result ? result.transactionId : null,
  };
}

export async function createMarketEscrowAccount(
  client: DbClient,
  marketId: string,
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO ledger_accounts (id, account_type, user_id, market_id, balance)
     VALUES ($1, 'MARKET_ESCROW', NULL, $2, 0)
     ON CONFLICT (account_type, market_id) WHERE market_id IS NOT NULL DO NOTHING`,
    [id, marketId],
  );

  return getMarketEscrowAccountId(client, marketId);
}

export async function getUserLedgerAccountIds(
  client: DbClient,
  userId: string,
): Promise<{ availableAccountId: string; holdAccountId: string }> {
  const res = await client.query<{ id: string; account_type: 'USER_AVAILABLE' | 'USER_HOLD' }>(
    `SELECT id, account_type
     FROM ledger_accounts
     WHERE user_id = $1 AND account_type IN ('USER_AVAILABLE', 'USER_HOLD')`,
    [userId],
  );

  const available = res.rows.find((r) => r.account_type === 'USER_AVAILABLE');
  const hold = res.rows.find((r) => r.account_type === 'USER_HOLD');

  if (!available || !hold) {
    throw new LedgerAccountNotFoundError(`Missing ledger accounts for user ${userId}`);
  }

  return {
    availableAccountId: available.id,
    holdAccountId: hold.id,
  };
}

export async function getUserCashBalances(
  client: DbClient,
  userId: string,
): Promise<{ availableBalanceCents: number; heldBalanceCents: number }> {
  const res = await client.query<{
    account_type: 'USER_AVAILABLE' | 'USER_HOLD';
    balance: number;
  }>(
    `SELECT account_type, balance
     FROM ledger_accounts
     WHERE user_id = $1 AND account_type IN ('USER_AVAILABLE', 'USER_HOLD')`,
    [userId],
  );

  const available = res.rows.find((r) => r.account_type === 'USER_AVAILABLE');
  const hold = res.rows.find((r) => r.account_type === 'USER_HOLD');

  return {
    availableBalanceCents: available ? toSafeInt(available.balance, 'availableBalance') : 0,
    heldBalanceCents: hold ? toSafeInt(hold.balance, 'heldBalance') : 0,
  };
}

export async function getMarketEscrowAccountId(
  client: DbClient,
  marketId: string,
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `SELECT id
     FROM ledger_accounts
     WHERE market_id = $1 AND account_type = 'MARKET_ESCROW'`,
    [marketId],
  );
  if (!res.rows[0]) {
    throw new LedgerAccountNotFoundError(`Missing MARKET_ESCROW account for market ${marketId}`);
  }
  return res.rows[0].id;
}

export async function postLedgerTransaction(
  client: DbClient,
  input: PostLedgerTransactionInput,
): Promise<PostLedgerTransactionResult | null> {
  const nonZeroPostings: LedgerPostingInput[] = [];
  let sum = 0;

  for (const posting of input.postings) {
    if (!Number.isSafeInteger(posting.amountCents)) {
      throw new LedgerInvariantError(
        `Posting amountCents must be a safe integer, got ${posting.amountCents}`,
      );
    }
    if (posting.amountCents === 0) {
      continue;
    }
    nonZeroPostings.push(posting);
    sum += posting.amountCents;
  }

  if (nonZeroPostings.length === 0) {
    return null;
  }

  if (sum !== 0) {
    throw new LedgerInvariantError(
      `Refusing to post unbalanced ledger transaction (${input.txType}): sum(amountCents) = ${sum}`,
    );
  }

  if (nonZeroPostings.length < 2) {
    throw new LedgerInvariantError(
      `Double-entry transaction (${input.txType}) must have at least 2 non-zero postings`,
    );
  }

  const requiredAccountIds = [...new Set(nonZeroPostings.map((p) => p.accountId))].sort();
  let accountsMap = input.lockedAccounts;

  const hasAllPreLocked =
    accountsMap !== undefined && requiredAccountIds.every((id) => accountsMap!.has(id));

  if (!hasAllPreLocked) {
    accountsMap = await lockLedgerAccountsSorted(client, requiredAccountIds);
  }

  for (const id of requiredAccountIds) {
    if (!accountsMap!.has(id)) {
      throw new LedgerAccountNotFoundError(`Ledger account ${id} not found`);
    }
  }

  const stagedEntries: PostedLedgerEntry[] = [];
  const modifiedAccountIds = new Set<string>();

  for (const posting of nonZeroPostings) {
    const account = accountsMap!.get(posting.accountId)!;
    const currentBalance = toSafeInt(account.balance, 'account.balance');
    const nextBalance = currentBalance + posting.amountCents;

    if (!Number.isSafeInteger(nextBalance)) {
      throw new LedgerInvariantError(`Account ${account.id} balance overflow`);
    }

    if (account.account_type !== 'TREASURY_ISSUANCE' && nextBalance < 0) {
      throw new InsufficientFundsError(
        `Account ${account.id} (${account.account_type}) would become negative (${nextBalance} cents)`,
      );
    }

    account.balance = nextBalance;
    modifiedAccountIds.add(account.id);

    stagedEntries.push({
      id: randomUUID(),
      accountId: account.id,
      amountCents: posting.amountCents,
      balanceAfterCents: nextBalance,
    });
  }

  const transactionId = randomUUID();
  await client.query(
    `INSERT INTO ledger_transactions (id, tx_type, reference_type, reference_id, description)
     VALUES ($1, $2, $3, $4, $5)`,
    [transactionId, input.txType, input.referenceType, input.referenceId, input.description],
  );

  const sortedModifiedIds = [...modifiedAccountIds].sort();
  const updatedBalances = sortedModifiedIds.map((id) => accountsMap!.get(id)!.balance);

  await client.query(
    `UPDATE ledger_accounts AS la
     SET balance = v.balance
     FROM UNNEST($1::uuid[], $2::bigint[]) AS v(id, balance)
     WHERE la.id = v.id`,
    [sortedModifiedIds, updatedBalances],
  );

  const entryIds = stagedEntries.map((e) => e.id);
  const entryTxIds = stagedEntries.map(() => transactionId);
  const entryAccountIds = stagedEntries.map((e) => e.accountId);
  const entryAmounts = stagedEntries.map((e) => e.amountCents);
  const entryBalancesAfter = stagedEntries.map((e) => e.balanceAfterCents);

  await client.query(
    `INSERT INTO ledger_entries (id, transaction_id, account_id, amount, balance_after)
     SELECT * FROM UNNEST($1::uuid[], $2::uuid[], $3::uuid[], $4::bigint[], $5::bigint[])`,
    [entryIds, entryTxIds, entryAccountIds, entryAmounts, entryBalancesAfter],
  );

  return {
    transactionId,
    entries: stagedEntries,
  };
}

export async function verifySystemInvariants(client: DbClient): Promise<SystemInvariants> {
  const sumRes = await client.query<{ total: number }>(
    `SELECT COALESCE(SUM(balance), 0) AS total FROM ledger_accounts`,
  );
  const ledgerBalanceSumCents = toSafeInt(sumRes.rows[0]?.total ?? 0, 'ledgerBalanceSumCents');

  const negRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM ledger_accounts
     WHERE account_type <> 'TREASURY_ISSUANCE' AND balance < 0`,
  );
  const negativeNonTreasuryCount = toSafeInt(
    negRes.rows[0]?.cnt ?? 0,
    'negativeNonTreasuryCount',
  );

  const unbalRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM (
       SELECT transaction_id
       FROM ledger_entries
       GROUP BY transaction_id
       HAVING SUM(amount) <> 0
     ) unbalanced`,
  );
  const unbalancedTransactionCount = toSafeInt(
    unbalRes.rows[0]?.cnt ?? 0,
    'unbalancedTransactionCount',
  );

  const escrowRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM (
       SELECT
         m.id,
         m.status,
         COALESCE(la.balance, -1) AS escrow_balance,
         COALESCE(SUM(mp.yes_shares + mp.held_yes_shares), 0) AS total_yes,
         COALESCE(SUM(mp.no_shares + mp.held_no_shares), 0) AS total_no
       FROM markets m
       LEFT JOIN ledger_accounts la
         ON la.market_id = m.id AND la.account_type = 'MARKET_ESCROW'
       LEFT JOIN market_positions mp
         ON mp.market_id = m.id
       GROUP BY m.id, m.status, la.balance
       HAVING
         la.balance IS NULL
         OR COALESCE(la.balance, 0) <> $1 * COALESCE(SUM(mp.yes_shares + mp.held_yes_shares), 0)
         OR COALESCE(la.balance, 0) <> $1 * COALESCE(SUM(mp.no_shares + mp.held_no_shares), 0)
         OR (m.status IN ('SETTLED', 'VOIDED') AND COALESCE(la.balance, 0) <> 0)
     ) mismatches`,
    [VC_CENTS],
  );
  const escrowMismatchCount = toSafeInt(escrowRes.rows[0]?.cnt ?? 0, 'escrowMismatchCount');

  const allInvariantsHold =
    ledgerBalanceSumCents === 0 &&
    negativeNonTreasuryCount === 0 &&
    unbalancedTransactionCount === 0 &&
    escrowMismatchCount === 0;

  return {
    ledgerBalanceSumCents,
    negativeNonTreasuryCount,
    unbalancedTransactionCount,
    escrowMismatchCount,
    allInvariantsHold,
    checkedAt: new Date().toISOString(),
  };
}

export async function getMarketLedgerAudit(
  client: DbClient,
  marketId: string,
): Promise<MarketLedgerAudit | null> {
  const marketRes = await client.query<{
    id: string;
    status: MarketStatus;
    escrow_balance: number | null;
    total_yes_shares: number;
    total_no_shares: number;
  }>(
    `SELECT
       m.id,
       m.status,
       la.balance AS escrow_balance,
       COALESCE(SUM(mp.yes_shares + mp.held_yes_shares), 0) AS total_yes_shares,
       COALESCE(SUM(mp.no_shares + mp.held_no_shares), 0) AS total_no_shares
     FROM markets m
     LEFT JOIN ledger_accounts la
       ON la.market_id = m.id AND la.account_type = 'MARKET_ESCROW'
     LEFT JOIN market_positions mp
       ON mp.market_id = m.id
     WHERE m.id = $1
     GROUP BY m.id, m.status, la.balance`,
    [marketId],
  );

  const row = marketRes.rows[0];
  if (!row) {
    return null;
  }

  const escrowBalanceCents = toSafeInt(row.escrow_balance ?? 0, 'escrowBalanceCents');
  const totalYesShares = toSafeInt(row.total_yes_shares, 'totalYesShares');
  const totalNoShares = toSafeInt(row.total_no_shares, 'totalNoShares');
  const invariantBalanced =
    row.escrow_balance !== null &&
    escrowBalanceCents === VC_CENTS * totalYesShares &&
    escrowBalanceCents === VC_CENTS * totalNoShares &&
    (!['SETTLED', 'VOIDED'].includes(row.status) || escrowBalanceCents === 0);

  const txRes = await client.query<{
    transaction_id: string;
    tx_type: LedgerTxType;
    reference_type: LedgerReferenceType;
    reference_id: string;
    description: string;
    tx_created_at: Date;
    account_type: LedgerAccountType;
    amount: number;
    balance_after: number;
  }>(
    `SELECT
       lt.id AS transaction_id,
       lt.tx_type,
       lt.reference_type,
       lt.reference_id,
       lt.description,
       lt.created_at AS tx_created_at,
       la.account_type,
       le.amount,
       le.balance_after
     FROM ledger_transactions lt
     JOIN ledger_entries le ON le.transaction_id = lt.id
     JOIN ledger_accounts la ON la.id = le.account_id
     WHERE lt.id IN (
       SELECT DISTINCT le2.transaction_id
       FROM ledger_entries le2
       JOIN ledger_accounts la2 ON la2.id = le2.account_id
       WHERE la2.market_id = $1 AND la2.account_type = 'MARKET_ESCROW'
       UNION
       SELECT lt2.id
       FROM ledger_transactions lt2
       WHERE lt2.reference_type = 'MARKET' AND lt2.reference_id = $1
     )
     ORDER BY lt.created_at DESC, lt.id, le.id`,
    [marketId],
  );

  const txMap = new Map<
    string,
    MarketLedgerAudit['recentTransactions'][number]
  >();

  for (const r of txRes.rows) {
    let tx = txMap.get(r.transaction_id);
    if (!tx) {
      if (txMap.size >= 25) {
        continue;
      }
      tx = {
        transactionId: r.transaction_id,
        txType: r.tx_type,
        referenceType: r.reference_type,
        referenceId: r.reference_id,
        description: r.description,
        createdAt: r.tx_created_at.toISOString(),
        entries: [],
      };
      txMap.set(r.transaction_id, tx);
    }
    tx.entries.push({
      accountType: r.account_type,
      amountCents: toSafeInt(r.amount, 'amount'),
      balanceAfterCents: toSafeInt(r.balance_after, 'balanceAfter'),
    });
  }

  return {
    marketId: row.id,
    status: row.status,
    escrowBalanceCents,
    totalYesShares,
    totalNoShares,
    invariantBalanced,
    recentTransactions: [...txMap.values()],
  };
}
