import pg from 'pg';

const { Pool, types } = pg;

// Parse PostgreSQL int8 (BIGINT, OID 20) as safe JS integers
types.setTypeParser(20, (val: string) => {
  const num = Number(val);
  if (!Number.isSafeInteger(num)) {
    throw new RangeError(`PostgreSQL BIGINT value exceeds JS safe integer range: ${val}`);
  }
  return num;
});

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export interface LockedMarketRow {
  id: string;
  slug: string;
  title: string;
  status: string;
  proposed_outcome: string | null;
  resolved_outcome: string | null;
  proposed_by: string | null;
  closes_at: Date;
}

export interface LockedOrderRow {
  id: string;
  market_id: string;
  user_id: string;
  side: 'BUY' | 'SELL';
  outcome: 'YES' | 'NO';
  order_type: 'LIMIT' | 'MARKET';
  price_cents: number | null;
  canonical_side: 'BID' | 'ASK';
  canonical_price: number | null;
  quantity: number;
  filled_quantity: number;
  remaining_quantity: number;
  held_cents: number;
  status: 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED';
}

export interface LockedLedgerAccountRow {
  id: string;
  account_type: 'TREASURY_ISSUANCE' | 'USER_AVAILABLE' | 'USER_HOLD' | 'MARKET_ESCROW';
  user_id: string | null;
  market_id: string | null;
  balance: number;
}

export interface LockedMarketPositionRow {
  market_id: string;
  user_id: string;
  yes_shares: number;
  held_yes_shares: number;
  no_shares: number;
  held_no_shares: number;
}

export function toSafeInt(value: string | number, label = 'integer'): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(num)) {
    throw new RangeError(`${label} is not a safe integer: ${String(value)}`);
  }
  return num;
}

export function createPool(connectionString: string, max = 20): DbPool {
  const isLocal =
    connectionString.includes('127.0.0.1') || connectionString.includes('localhost');

  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: isLocal ? false : undefined,
  });

  pool.on('error', (err) => {
    console.error('[db:pool] Unexpected idle client error:', err.message);
  });

  return pool;
}

export async function withTransaction<T>(
  pool: DbPool,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('[db:tx] Rollback failed:', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Level 1 canonical lock: lock a single market row first.
 */
export async function lockMarketForUpdate(
  client: DbClient,
  marketId: string,
): Promise<LockedMarketRow | null> {
  const res = await client.query<LockedMarketRow>(
    `SELECT id, slug, title, status, proposed_outcome, resolved_outcome, proposed_by, closes_at
     FROM markets
     WHERE id = $1
     FOR UPDATE`,
    [marketId],
  );
  return res.rows[0] ?? null;
}

/**
 * Level 2 canonical lock: lock specific orders for an already-locked market, ordered by id ASC.
 */
export async function lockOrdersForMarketByIds(
  client: DbClient,
  marketId: string,
  orderIds: string[],
): Promise<Map<string, LockedOrderRow>> {
  const uniqueSorted = [...new Set(orderIds)].sort();
  const map = new Map<string, LockedOrderRow>();
  if (uniqueSorted.length === 0) {
    return map;
  }

  const res = await client.query<LockedOrderRow>(
    `SELECT id, market_id, user_id, side, outcome, order_type, price_cents,
            canonical_side, canonical_price, quantity, filled_quantity,
            remaining_quantity, held_cents, status
     FROM orders
     WHERE market_id = $1 AND id = ANY($2::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [marketId, uniqueSorted],
  );
  for (const row of res.rows) {
    map.set(row.id, row);
  }
  return map;
}

/**
 * Level 3 canonical lock: lock ledger_accounts strictly sorted by id ASC.
 */
export async function lockLedgerAccountsSorted(
  client: DbClient,
  accountIds: string[],
): Promise<Map<string, LockedLedgerAccountRow>> {
  const uniqueSorted = [...new Set(accountIds)].sort();
  const map = new Map<string, LockedLedgerAccountRow>();
  if (uniqueSorted.length === 0) {
    return map;
  }

  const res = await client.query<LockedLedgerAccountRow>(
    `SELECT id, account_type, user_id, market_id, balance
     FROM ledger_accounts
     WHERE id = ANY($1::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [uniqueSorted],
  );
  for (const row of res.rows) {
    map.set(row.id, row);
  }
  return map;
}

/**
 * Level 4 canonical lock: upsert missing market_positions rows first, then lock sorted by user_id ASC.
 */
export async function ensureAndLockMarketPositions(
  client: DbClient,
  marketId: string,
  userIds: string[],
): Promise<Map<string, LockedMarketPositionRow>> {
  const uniqueSorted = [...new Set(userIds)].sort();
  const map = new Map<string, LockedMarketPositionRow>();
  if (uniqueSorted.length === 0) {
    return map;
  }

  await client.query(
    `INSERT INTO market_positions (market_id, user_id)
     SELECT $1::uuid, u_id
     FROM UNNEST($2::uuid[]) AS u_id
     ON CONFLICT (market_id, user_id) DO NOTHING`,
    [marketId, uniqueSorted],
  );

  const res = await client.query<LockedMarketPositionRow>(
    `SELECT market_id, user_id, yes_shares, held_yes_shares, no_shares, held_no_shares
     FROM market_positions
     WHERE market_id = $1 AND user_id = ANY($2::uuid[])
     ORDER BY user_id ASC
     FOR UPDATE`,
    [marketId, uniqueSorted],
  );
  for (const row of res.rows) {
    map.set(row.user_id, row);
  }
  return map;
}
