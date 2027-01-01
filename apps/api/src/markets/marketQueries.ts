import {
  SIGNUP_GRANT_CENTS,
  VC_CENTS,
  computeMarkPriceCents,
  computeNetEquityCents,
  computeNetPnlCents,
  computePositionValueCents,
  type CanonicalSide,
  type DisputeDto,
  type DisputeStatus,
  type LeaderboardEntryDto,
  type MarketDetail,
  type MarketListQuery,
  type MarketOutcome,
  type MarketStatus,
  type MarketSummary,
  type OrderBook,
  type OrderBookLevel,
  type OrderDto,
  type OrderOutcome,
  type OrderSide,
  type OrderStatus,
  type OrderType,
  type PortfolioResponse,
  type PositionDto,
  type PriceHistoryPoint,
  type TradeDto,
  type TradeType,
  type UserRole,
} from '@pulsebook/shared';
import { toSafeInt, type DbClient, type DbPool } from '../db/pool.js';
import { getUserCashBalances } from '../ledger/ledgerService.js';

type Queryable = DbPool | DbClient;

export interface OrderBookWithLastPrice {
  orderBook: OrderBook;
  lastPriceCents: number | null;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function mapOrderRow(row: {
  id: string;
  market_id: string;
  user_id: string;
  side: OrderSide;
  outcome: OrderOutcome;
  order_type: OrderType;
  price_cents: number | null;
  canonical_side: CanonicalSide;
  canonical_price: number | null;
  quantity: number;
  filled_quantity: number;
  remaining_quantity: number;
  held_cents: number;
  status: OrderStatus;
  cancel_reason: string | null;
  created_at: Date;
  updated_at: Date;
}): OrderDto {
  return {
    id: row.id,
    marketId: row.market_id,
    userId: row.user_id,
    side: row.side,
    outcome: row.outcome,
    orderType: row.order_type,
    priceCents: row.price_cents,
    canonicalSide: row.canonical_side,
    canonicalPrice: row.canonical_price,
    quantity: toSafeInt(row.quantity, 'quantity'),
    filledQuantity: toSafeInt(row.filled_quantity, 'filled_quantity'),
    remainingQuantity: toSafeInt(row.remaining_quantity, 'remaining_quantity'),
    heldCents: toSafeInt(row.held_cents, 'held_cents'),
    status: row.status,
    cancelReason: row.cancel_reason,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function buildOrderBookSnapshot(
  db: Queryable,
  marketId: string,
): Promise<OrderBookWithLastPrice> {
  const levelsRes = await db.query<{
    canonical_side: CanonicalSide;
    canonical_price: number;
    total_qty: number;
    order_count: number;
  }>(
    `SELECT
       canonical_side,
       canonical_price,
       SUM(remaining_quantity) AS total_qty,
       COUNT(*) AS order_count
     FROM orders
     WHERE market_id = $1
       AND status IN ('OPEN', 'PARTIALLY_FILLED')
       AND canonical_price IS NOT NULL
     GROUP BY canonical_side, canonical_price`,
    [marketId],
  );

  const yesBids: OrderBookLevel[] = [];
  const yesAsks: OrderBookLevel[] = [];

  for (const row of levelsRes.rows) {
    const level: OrderBookLevel = {
      priceCents: toSafeInt(row.canonical_price, 'canonical_price'),
      totalQuantity: toSafeInt(row.total_qty, 'total_qty'),
      orderCount: toSafeInt(row.order_count, 'order_count'),
    };
    if (row.canonical_side === 'BID') {
      yesBids.push(level);
    } else {
      yesAsks.push(level);
    }
  }

  yesBids.sort((a, b) => b.priceCents - a.priceCents);
  yesAsks.sort((a, b) => a.priceCents - b.priceCents);

  const noBids: OrderBookLevel[] = yesAsks
    .map((lvl) => ({
      priceCents: VC_CENTS - lvl.priceCents,
      totalQuantity: lvl.totalQuantity,
      orderCount: lvl.orderCount,
    }))
    .sort((a, b) => b.priceCents - a.priceCents);

  const noAsks: OrderBookLevel[] = yesBids
    .map((lvl) => ({
      priceCents: VC_CENTS - lvl.priceCents,
      totalQuantity: lvl.totalQuantity,
      orderCount: lvl.orderCount,
    }))
    .sort((a, b) => a.priceCents - b.priceCents);

  const lastTradeRes = await db.query<{ canonical_price: number }>(
    `SELECT canonical_price
     FROM trades
     WHERE market_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [marketId],
  );

  const lastPriceCents =
    lastTradeRes.rows[0] !== undefined
      ? toSafeInt(lastTradeRes.rows[0].canonical_price, 'lastPriceCents')
      : null;

  return {
    orderBook: {
      yesBids,
      yesAsks,
      noBids,
      noAsks,
      bestYesBidCents: yesBids[0]?.priceCents ?? null,
      bestYesAskCents: yesAsks[0]?.priceCents ?? null,
      bestNoBidCents: noBids[0]?.priceCents ?? null,
      bestNoAskCents: noAsks[0]?.priceCents ?? null,
    },
    lastPriceCents,
  };
}

interface MarketAggregateRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  category: string;
  creator_id: string;
  creator_username: string;
  status: MarketStatus;
  proposed_outcome: MarketOutcome | null;
  resolved_outcome: MarketOutcome | null;
  closes_at: Date;
  created_at: Date;
  last_price_cents: number | null;
  best_yes_bid_cents: number | null;
  best_yes_ask_cents: number | null;
  volume_24h_shares: number;
  escrow_balance_cents: number | null;
}

function mapAggregateToSummary(row: MarketAggregateRow): MarketSummary {
  const lastPriceCents =
    row.last_price_cents !== null
      ? toSafeInt(row.last_price_cents, 'last_price_cents')
      : null;
  const bestYesBidCents =
    row.best_yes_bid_cents !== null
      ? toSafeInt(row.best_yes_bid_cents, 'best_yes_bid_cents')
      : null;
  const bestYesAskCents =
    row.best_yes_ask_cents !== null
      ? toSafeInt(row.best_yes_ask_cents, 'best_yes_ask_cents')
      : null;
  const escrowBalanceCents =
    row.escrow_balance_cents !== null
      ? toSafeInt(row.escrow_balance_cents, 'escrow_balance_cents')
      : 0;

  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    category: row.category,
    creatorId: row.creator_id,
    creatorUsername: row.creator_username,
    status: row.status,
    proposedOutcome: row.proposed_outcome,
    resolvedOutcome: row.resolved_outcome,
    closesAt: row.closes_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    lastPriceCents,
    markPriceCents: computeMarkPriceCents({
      status: row.status,
      resolvedOutcome: row.resolved_outcome,
      lastTradeCanonicalPrice: lastPriceCents,
      bestBidCents: bestYesBidCents,
      bestAskCents: bestYesAskCents,
    }),
    bestYesBidCents,
    bestYesAskCents,
    volume24hShares: toSafeInt(row.volume_24h_shares, 'volume_24h_shares'),
    openInterestShares: Math.floor(escrowBalanceCents / VC_CENTS),
  };
}

export async function getMarketSummaries(
  db: Queryable,
  query: MarketListQuery,
): Promise<MarketSummary[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (query.status) {
    params.push(query.status);
    conditions.push(`m.status = $${params.length}`);
  }
  if (query.category) {
    params.push(query.category);
    conditions.push(`m.category = $${params.length}`);
  }
  if (query.search) {
    const escaped = query.search.replace(/[%_\\]/g, '\\$&');
    params.push(`%${escaped}%`);
    conditions.push(
      `(m.title ILIKE $${params.length} ESCAPE '\\' OR m.description ILIKE $${params.length} ESCAPE '\\')`,
    );
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  let orderBy = 'm.created_at DESC';
  if (query.sort === 'closing_soon') {
    orderBy = 'm.closes_at ASC, m.created_at DESC';
  } else if (query.sort === 'volume') {
    orderBy = 'volume_24h_shares DESC, m.created_at DESC';
  } else if (query.sort === 'activity') {
    orderBy = 'last_trade_at DESC NULLS LAST, m.created_at DESC';
  }

  const sql = `
    SELECT
      m.id,
      m.slug,
      m.title,
      m.description,
      m.category,
      m.creator_id,
      u.username AS creator_username,
      m.status,
      m.proposed_outcome,
      m.resolved_outcome,
      m.closes_at,
      m.created_at,
      lt.canonical_price AS last_price_cents,
      lt.created_at AS last_trade_at,
      ob.best_yes_bid_cents,
      ob.best_yes_ask_cents,
      COALESCE(vol.volume_24h_shares, 0) AS volume_24h_shares,
      la.balance AS escrow_balance_cents
    FROM markets m
    JOIN users u ON u.id = m.creator_id
    LEFT JOIN ledger_accounts la
      ON la.market_id = m.id AND la.account_type = 'MARKET_ESCROW'
    LEFT JOIN LATERAL (
      SELECT t.canonical_price, t.created_at
      FROM trades t
      WHERE t.market_id = m.id
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT 1
    ) lt ON true
    LEFT JOIN LATERAL (
      SELECT
        MAX(CASE WHEN o.canonical_side = 'BID' THEN o.canonical_price END) AS best_yes_bid_cents,
        MIN(CASE WHEN o.canonical_side = 'ASK' THEN o.canonical_price END) AS best_yes_ask_cents
      FROM orders o
      WHERE o.market_id = m.id
        AND o.status IN ('OPEN', 'PARTIALLY_FILLED')
    ) ob ON true
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(t.quantity), 0) AS volume_24h_shares
      FROM trades t
      WHERE t.market_id = m.id
        AND t.created_at >= NOW() - INTERVAL '24 hours'
    ) vol ON true
    ${whereClause}
    ORDER BY ${orderBy}`;

  const res = await db.query<MarketAggregateRow>(sql, params);
  return res.rows.map(mapAggregateToSummary);
}

export async function getMarketDetail(
  db: Queryable,
  marketIdOrSlug: string,
  currentUserId: string | null,
): Promise<MarketDetail | null> {
  const matchById = isUuid(marketIdOrSlug);
  const marketRes = await db.query<
    MarketAggregateRow & {
      resolution_notes: string | null;
      resolution_evidence_url: string | null;
      proposed_by: string | null;
      proposed_at: Date | null;
      dispute_deadline: Date | null;
      resolved_by: string | null;
      resolved_at: Date | null;
    }
  >(
    `SELECT
       m.id,
       m.slug,
       m.title,
       m.description,
       m.category,
       m.creator_id,
       u.username AS creator_username,
       m.status,
       m.proposed_outcome,
       m.resolved_outcome,
       m.resolution_notes,
       m.resolution_evidence_url,
       m.proposed_by,
       m.proposed_at,
       m.dispute_deadline,
       m.resolved_by,
       m.resolved_at,
       m.closes_at,
       m.created_at,
       NULL::int AS last_price_cents,
       NULL::int AS best_yes_bid_cents,
       NULL::int AS best_yes_ask_cents,
       COALESCE((
         SELECT SUM(t.quantity)
         FROM trades t
         WHERE t.market_id = m.id
           AND t.created_at >= NOW() - INTERVAL '24 hours'
       ), 0) AS volume_24h_shares,
       la.balance AS escrow_balance_cents
     FROM markets m
     JOIN users u ON u.id = m.creator_id
     LEFT JOIN ledger_accounts la
       ON la.market_id = m.id AND la.account_type = 'MARKET_ESCROW'
     WHERE ${matchById ? 'm.id = $1' : 'm.slug = $1'}`,
    [marketIdOrSlug],
  );

  const row = marketRes.rows[0];
  if (!row) {
    return null;
  }

  const { orderBook, lastPriceCents } = await buildOrderBookSnapshot(db, row.id);

  const tradesRes = await db.query<{
    id: string;
    market_id: string;
    maker_order_id: string;
    taker_order_id: string;
    trade_type: TradeType;
    canonical_price: number;
    quantity: number;
    ledger_transaction_id: string;
    created_at: Date;
  }>(
    `SELECT id, market_id, maker_order_id, taker_order_id,
            trade_type, canonical_price, quantity, ledger_transaction_id, created_at
     FROM trades
     WHERE market_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 50`,
    [row.id],
  );

  const recentTrades: TradeDto[] = tradesRes.rows.map((t) => ({
    id: t.id,
    marketId: t.market_id,
    makerOrderId: t.maker_order_id,
    takerOrderId: t.taker_order_id,
    tradeType: t.trade_type,
    canonicalPrice: toSafeInt(t.canonical_price, 'canonical_price'),
    quantity: toSafeInt(t.quantity, 'quantity'),
    ledgerTransactionId: t.ledger_transaction_id,
    createdAt: t.created_at.toISOString(),
  }));

  const priceHistory: PriceHistoryPoint[] = [...recentTrades]
    .reverse()
    .map((t) => ({
      timestamp: t.createdAt,
      priceCents: t.canonicalPrice,
      volume: t.quantity,
    }));

  const disputesRes = await db.query<{
    id: string;
    market_id: string;
    disputer_id: string;
    disputer_username: string;
    reason: string;
    evidence_url: string | null;
    status: DisputeStatus;
    reviewer_id: string | null;
    resolution_comment: string | null;
    created_at: Date;
    reviewed_at: Date | null;
  }>(
    `SELECT
       d.id,
       d.market_id,
       d.disputer_id,
       u.username AS disputer_username,
       d.reason,
       d.evidence_url,
       d.status,
       d.reviewer_id,
       d.resolution_comment,
       d.created_at,
       d.reviewed_at
     FROM market_disputes d
     JOIN users u ON u.id = d.disputer_id
     WHERE d.market_id = $1
     ORDER BY d.created_at DESC`,
    [row.id],
  );

  const disputes: DisputeDto[] = disputesRes.rows.map((d) => ({
    id: d.id,
    marketId: d.market_id,
    disputerId: d.disputer_id,
    disputerUsername: d.disputer_username,
    reason: d.reason,
    evidenceUrl: d.evidence_url,
    status: d.status,
    reviewerId: d.reviewer_id,
    resolutionComment: d.resolution_comment,
    createdAt: d.created_at.toISOString(),
    reviewedAt: d.reviewed_at ? d.reviewed_at.toISOString() : null,
  }));

  const yesMarkCents = computeMarkPriceCents({
    status: row.status,
    resolvedOutcome: row.resolved_outcome,
    lastTradeCanonicalPrice: lastPriceCents,
    bestBidCents: orderBook.bestYesBidCents,
    bestAskCents: orderBook.bestYesAskCents,
  });

  let userPosition: PositionDto | null = null;
  let userOpenOrders: OrderDto[] = [];

  if (currentUserId) {
    const posRes = await db.query<{
      yes_shares: number;
      held_yes_shares: number;
      no_shares: number;
      held_no_shares: number;
    }>(
      `SELECT yes_shares, held_yes_shares, no_shares, held_no_shares
       FROM market_positions
       WHERE market_id = $1 AND user_id = $2`,
      [row.id, currentUserId],
    );

    const p = posRes.rows[0];
    if (p) {
      const yesShares = toSafeInt(p.yes_shares, 'yes_shares');
      const heldYesShares = toSafeInt(p.held_yes_shares, 'held_yes_shares');
      const noShares = toSafeInt(p.no_shares, 'no_shares');
      const heldNoShares = toSafeInt(p.held_no_shares, 'held_no_shares');
      userPosition = {
        marketId: row.id,
        marketSlug: row.slug,
        marketTitle: row.title,
        marketStatus: row.status,
        resolvedOutcome: row.resolved_outcome,
        yesShares,
        heldYesShares,
        noShares,
        heldNoShares,
        yesMarkCents,
        markValueCents: computePositionValueCents(
          { yesShares, heldYesShares, noShares, heldNoShares },
          yesMarkCents,
        ),
      };
    }

    const openOrdersRes = await db.query<{
      id: string;
      market_id: string;
      user_id: string;
      side: OrderSide;
      outcome: OrderOutcome;
      order_type: OrderType;
      price_cents: number | null;
      canonical_side: CanonicalSide;
      canonical_price: number | null;
      quantity: number;
      filled_quantity: number;
      remaining_quantity: number;
      held_cents: number;
      status: OrderStatus;
      cancel_reason: string | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT *
       FROM orders
       WHERE market_id = $1
         AND user_id = $2
         AND status IN ('OPEN', 'PARTIALLY_FILLED')
       ORDER BY created_at DESC`,
      [row.id, currentUserId],
    );
    userOpenOrders = openOrdersRes.rows.map(mapOrderRow);
  }

  const summary = mapAggregateToSummary({
    ...row,
    last_price_cents: lastPriceCents,
    best_yes_bid_cents: orderBook.bestYesBidCents,
    best_yes_ask_cents: orderBook.bestYesAskCents,
  });

  return {
    ...summary,
    resolutionNotes: row.resolution_notes,
    resolutionEvidenceUrl: row.resolution_evidence_url,
    proposedBy: row.proposed_by,
    proposedAt: row.proposed_at ? row.proposed_at.toISOString() : null,
    disputeDeadline: row.dispute_deadline ? row.dispute_deadline.toISOString() : null,
    resolvedBy: row.resolved_by,
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
    orderBook,
    recentTrades,
    priceHistory,
    disputes,
    userPosition,
    userOpenOrders,
  };
}

export async function getPortfolioForUser(
  db: DbPool,
  userId: string,
): Promise<PortfolioResponse> {
  const client = await db.connect();
  try {
    const cash = await getUserCashBalances(client, userId);

    const grantRes = await client.query<{ total_grants: number }>(
      `SELECT COALESCE(SUM(le.amount), 0) AS total_grants
       FROM ledger_entries le
       JOIN ledger_transactions lt ON lt.id = le.transaction_id
       JOIN ledger_accounts la ON la.id = le.account_id
       WHERE la.user_id = $1
         AND la.account_type = 'USER_AVAILABLE'
         AND lt.tx_type = 'SIGNUP_GRANT'`,
      [userId],
    );
    const totalGrants = toSafeInt(
      grantRes.rows[0]?.total_grants ?? SIGNUP_GRANT_CENTS,
      'totalGrants',
    );

    const posRes = await client.query<{
      market_id: string;
      market_slug: string;
      market_title: string;
      market_status: MarketStatus;
      resolved_outcome: MarketOutcome | null;
      yes_shares: number;
      held_yes_shares: number;
      no_shares: number;
      held_no_shares: number;
      last_price_cents: number | null;
      best_yes_bid_cents: number | null;
      best_yes_ask_cents: number | null;
    }>(
      `SELECT
         mp.market_id,
         m.slug AS market_slug,
         m.title AS market_title,
         m.status AS market_status,
         m.resolved_outcome,
         mp.yes_shares,
         mp.held_yes_shares,
         mp.no_shares,
         mp.held_no_shares,
         lt.canonical_price AS last_price_cents,
         ob.best_yes_bid_cents,
         ob.best_yes_ask_cents
       FROM market_positions mp
       JOIN markets m ON m.id = mp.market_id
       LEFT JOIN LATERAL (
         SELECT t.canonical_price
         FROM trades t
         WHERE t.market_id = m.id
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT 1
       ) lt ON true
       LEFT JOIN LATERAL (
         SELECT
           MAX(CASE WHEN o.canonical_side = 'BID' THEN o.canonical_price END) AS best_yes_bid_cents,
           MIN(CASE WHEN o.canonical_side = 'ASK' THEN o.canonical_price END) AS best_yes_ask_cents
         FROM orders o
         WHERE o.market_id = m.id
           AND o.status IN ('OPEN', 'PARTIALLY_FILLED')
       ) ob ON true
       WHERE mp.user_id = $1
         AND (mp.yes_shares + mp.held_yes_shares + mp.no_shares + mp.held_no_shares) > 0
       ORDER BY m.created_at DESC`,
      [userId],
    );

    let markToMarketPositionsCents = 0;
    const positions: PositionDto[] = posRes.rows.map((p) => {
      const yesShares = toSafeInt(p.yes_shares, 'yes_shares');
      const heldYesShares = toSafeInt(p.held_yes_shares, 'held_yes_shares');
      const noShares = toSafeInt(p.no_shares, 'no_shares');
      const heldNoShares = toSafeInt(p.held_no_shares, 'held_no_shares');

      const yesMarkCents = computeMarkPriceCents({
        status: p.market_status,
        resolvedOutcome: p.resolved_outcome,
        lastTradeCanonicalPrice:
          p.last_price_cents !== null ? toSafeInt(p.last_price_cents, 'last_price_cents') : null,
        bestBidCents:
          p.best_yes_bid_cents !== null
            ? toSafeInt(p.best_yes_bid_cents, 'best_yes_bid_cents')
            : null,
        bestAskCents:
          p.best_yes_ask_cents !== null
            ? toSafeInt(p.best_yes_ask_cents, 'best_yes_ask_cents')
            : null,
      });

      const markValueCents = computePositionValueCents(
        { yesShares, heldYesShares, noShares, heldNoShares },
        yesMarkCents,
      );
      markToMarketPositionsCents += markValueCents;

      return {
        marketId: p.market_id,
        marketSlug: p.market_slug,
        marketTitle: p.market_title,
        marketStatus: p.market_status,
        resolvedOutcome: p.resolved_outcome,
        yesShares,
        heldYesShares,
        noShares,
        heldNoShares,
        yesMarkCents,
        markValueCents,
      };
    });

    const openOrdersRes = await client.query<{
      id: string;
      market_id: string;
      user_id: string;
      side: OrderSide;
      outcome: OrderOutcome;
      order_type: OrderType;
      price_cents: number | null;
      canonical_side: CanonicalSide;
      canonical_price: number | null;
      quantity: number;
      filled_quantity: number;
      remaining_quantity: number;
      held_cents: number;
      status: OrderStatus;
      cancel_reason: string | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT *
       FROM orders
       WHERE user_id = $1
         AND status IN ('OPEN', 'PARTIALLY_FILLED')
       ORDER BY created_at DESC`,
      [userId],
    );

    const netEquityCents = computeNetEquityCents(
      cash.availableBalanceCents,
      cash.heldBalanceCents,
      markToMarketPositionsCents,
    );
    const netPnlCents = computeNetPnlCents(netEquityCents, totalGrants);

    return {
      availableBalanceCents: cash.availableBalanceCents,
      heldBalanceCents: cash.heldBalanceCents,
      markToMarketPositionsCents,
      netEquityCents,
      netPnlCents,
      positions,
      openOrders: openOrdersRes.rows.map(mapOrderRow),
    };
  } finally {
    client.release();
  }
}

export async function getLeaderboardEntries(db: Queryable): Promise<LeaderboardEntryDto[]> {
  const usersRes = await db.query<{
    id: string;
    username: string;
    role: UserRole;
    available_balance_cents: number;
    held_balance_cents: number;
    total_grants_cents: number;
    trade_count: number;
  }>(
    `SELECT
       u.id,
       u.username,
       u.role,
       COALESCE(avail.balance, 0) AS available_balance_cents,
       COALESCE(hold.balance, 0) AS held_balance_cents,
       COALESCE(grants.total_grants_cents, 0) AS total_grants_cents,
       COALESCE(tc.trade_count, 0) AS trade_count
     FROM users u
     LEFT JOIN ledger_accounts avail
       ON avail.user_id = u.id AND avail.account_type = 'USER_AVAILABLE'
     LEFT JOIN ledger_accounts hold
       ON hold.user_id = u.id AND hold.account_type = 'USER_HOLD'
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(le.amount), 0) AS total_grants_cents
       FROM ledger_entries le
       JOIN ledger_transactions lt ON lt.id = le.transaction_id
       WHERE le.account_id = avail.id AND lt.tx_type = 'SIGNUP_GRANT'
     ) grants ON true
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS trade_count
       FROM trades t
       WHERE t.maker_user_id = u.id OR t.taker_user_id = u.id
     ) tc ON true`,
  );

  const posRes = await db.query<{
    user_id: string;
    market_status: MarketStatus;
    resolved_outcome: MarketOutcome | null;
    yes_shares: number;
    held_yes_shares: number;
    no_shares: number;
    held_no_shares: number;
    last_price_cents: number | null;
    best_yes_bid_cents: number | null;
    best_yes_ask_cents: number | null;
  }>(
    `SELECT
       mp.user_id,
       m.status AS market_status,
       m.resolved_outcome,
       mp.yes_shares,
       mp.held_yes_shares,
       mp.no_shares,
       mp.held_no_shares,
       lt.canonical_price AS last_price_cents,
       ob.best_yes_bid_cents,
       ob.best_yes_ask_cents
     FROM market_positions mp
     JOIN markets m ON m.id = mp.market_id
     LEFT JOIN LATERAL (
       SELECT t.canonical_price
       FROM trades t
       WHERE t.market_id = m.id
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT 1
     ) lt ON true
     LEFT JOIN LATERAL (
       SELECT
         MAX(CASE WHEN o.canonical_side = 'BID' THEN o.canonical_price END) AS best_yes_bid_cents,
         MIN(CASE WHEN o.canonical_side = 'ASK' THEN o.canonical_price END) AS best_yes_ask_cents
       FROM orders o
       WHERE o.market_id = m.id
         AND o.status IN ('OPEN', 'PARTIALLY_FILLED')
     ) ob ON true
     WHERE (mp.yes_shares + mp.held_yes_shares + mp.no_shares + mp.held_no_shares) > 0`,
  );

  const markByUser = new Map<string, number>();
  for (const p of posRes.rows) {
    const yesMarkCents = computeMarkPriceCents({
      status: p.market_status,
      resolvedOutcome: p.resolved_outcome,
      lastTradeCanonicalPrice:
        p.last_price_cents !== null ? toSafeInt(p.last_price_cents, 'last_price_cents') : null,
      bestBidCents:
        p.best_yes_bid_cents !== null
          ? toSafeInt(p.best_yes_bid_cents, 'best_yes_bid_cents')
          : null,
      bestAskCents:
        p.best_yes_ask_cents !== null
          ? toSafeInt(p.best_yes_ask_cents, 'best_yes_ask_cents')
          : null,
    });

    const value = computePositionValueCents(
      {
        yesShares: toSafeInt(p.yes_shares, 'yes_shares'),
        heldYesShares: toSafeInt(p.held_yes_shares, 'held_yes_shares'),
        noShares: toSafeInt(p.no_shares, 'no_shares'),
        heldNoShares: toSafeInt(p.held_no_shares, 'held_no_shares'),
      },
      yesMarkCents,
    );
    markByUser.set(p.user_id, (markByUser.get(p.user_id) ?? 0) + value);
  }

  const rawEntries = usersRes.rows.map((u) => {
    const availableBalanceCents = toSafeInt(u.available_balance_cents, 'available_balance_cents');
    const heldBalanceCents = toSafeInt(u.held_balance_cents, 'held_balance_cents');
    const markToMarketPositionsCents = markByUser.get(u.id) ?? 0;
    const totalGrants = toSafeInt(u.total_grants_cents, 'total_grants_cents');
    const netEquityCents = computeNetEquityCents(
      availableBalanceCents,
      heldBalanceCents,
      markToMarketPositionsCents,
    );
    const netPnlCents = computeNetPnlCents(netEquityCents, totalGrants);

    return {
      userId: u.id,
      username: u.username,
      role: u.role,
      availableBalanceCents,
      heldBalanceCents,
      markToMarketPositionsCents,
      netEquityCents,
      netPnlCents,
      tradeCount: toSafeInt(u.trade_count, 'trade_count'),
    };
  });

  rawEntries.sort(
    (a, b) =>
      b.netEquityCents - a.netEquityCents ||
      b.netPnlCents - a.netPnlCents ||
      a.username.localeCompare(b.username),
  );

  return rawEntries.map((entry, idx) => ({
    rank: idx + 1,
    ...entry,
  }));
}
