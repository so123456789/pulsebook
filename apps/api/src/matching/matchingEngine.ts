import { randomUUID } from 'node:crypto';
import {
  MAX_ORDER_QTY,
  VC_CENTS,
  assertPositiveSafeInt,
  computeMarketOrderAffordableQty,
  computeOrderHoldCents,
  computeTakerExecPriceCents,
  toCanonicalOrder,
  type CanonicalSide,
  type OrderDto,
  type OrderOutcome,
  type OrderSide,
  type OrderStatus,
  type OrderType,
  type TradeDto,
  type TradeType,
  type UserRole,
} from '@pulsebook/shared';
import {
  ensureAndLockMarketPositions,
  lockLedgerAccountsSorted,
  lockMarketForUpdate,
  lockOrdersForMarketByIds,
  toSafeInt,
  withTransaction,
  type DbClient,
  type DbPool,
  type LockedLedgerAccountRow,
  type LockedMarketPositionRow,
  type LockedOrderRow,
} from '../db/pool.js';
import {
  InsufficientFundsError,
  getMarketEscrowAccountId,
  postLedgerTransaction,
} from '../ledger/ledgerService.js';

export class MatchingEngineError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'MatchingEngineError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class MarketNotFoundError extends MatchingEngineError {
  constructor(marketId: string) {
    super(404, 'MARKET_NOT_FOUND', `Market ${marketId} not found`);
    this.name = 'MarketNotFoundError';
  }
}

export class MarketClosedError extends MatchingEngineError {
  constructor(message = 'Market is not open for trading') {
    super(409, 'MARKET_CLOSED', message);
    this.name = 'MarketClosedError';
  }
}

export class SelfTradeError extends MatchingEngineError {
  constructor(message = 'Self-trade prevented: order crosses your own resting order') {
    super(409, 'SELF_TRADE_PREVENTED', message);
    this.name = 'SelfTradeError';
  }
}

export class OrderNotFoundError extends MatchingEngineError {
  constructor(orderId: string) {
    super(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    this.name = 'OrderNotFoundError';
  }
}

export class OrderForbiddenError extends MatchingEngineError {
  constructor(message = 'You do not have permission to cancel this order') {
    super(403, 'FORBIDDEN', message);
    this.name = 'OrderForbiddenError';
  }
}

export class OrderConflictError extends MatchingEngineError {
  constructor(code: string, message: string) {
    super(409, code, message);
    this.name = 'OrderConflictError';
  }
}

export class OrderUnprocessableError extends MatchingEngineError {
  constructor(
    code: 'NO_LIQUIDITY' | 'INSUFFICIENT_BALANCE' | 'INSUFFICIENT_SHARES',
    message: string,
  ) {
    super(422, code, message);
    this.name = 'OrderUnprocessableError';
  }
}

export interface PlaceOrderInput {
  marketId: string;
  userId: string;
  side: OrderSide;
  outcome: OrderOutcome;
  orderType: OrderType;
  priceCents: number | null;
  quantity: number;
}

export interface PlaceOrderResult {
  order: OrderDto;
  trades: TradeDto[];
  availableBalanceCents: number;
  heldBalanceCents: number;
  affectedUserIds: string[];
}

export interface CancelOrderInput {
  orderId: string;
  actorUserId: string;
  actorRole: UserRole;
  reason?: string;
}

export interface CancelOrderResult {
  order: OrderDto;
  availableBalanceCents: number;
  heldBalanceCents: number;
}

interface OrderRowDb {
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
}

function mapOrderRowToDto(row: OrderRowDb): OrderDto {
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

interface UserAccountPair {
  availableId: string;
  holdId: string;
}

async function fetchUserAccountPairs(
  client: DbClient,
  userIds: string[],
): Promise<Map<string, UserAccountPair>> {
  const uniqueIds = [...new Set(userIds)];
  const map = new Map<string, UserAccountPair>();
  if (uniqueIds.length === 0) {
    return map;
  }

  const res = await client.query<{
    id: string;
    user_id: string;
    account_type: 'USER_AVAILABLE' | 'USER_HOLD';
  }>(
    `SELECT id, user_id, account_type
     FROM ledger_accounts
     WHERE user_id = ANY($1::uuid[])
       AND account_type IN ('USER_AVAILABLE', 'USER_HOLD')`,
    [uniqueIds],
  );

  const partial = new Map<string, { availableId?: string; holdId?: string }>();
  for (const row of res.rows) {
    const entry = partial.get(row.user_id) ?? {};
    if (row.account_type === 'USER_AVAILABLE') {
      entry.availableId = row.id;
    } else {
      entry.holdId = row.id;
    }
    partial.set(row.user_id, entry);
  }

  for (const userId of uniqueIds) {
    const entry = partial.get(userId);
    if (!entry?.availableId || !entry.holdId) {
      throw new MatchingEngineError(
        500,
        'LEDGER_ACCOUNT_MISSING',
        `Missing ledger accounts for user ${userId}`,
      );
    }
    map.set(userId, { availableId: entry.availableId, holdId: entry.holdId });
  }

  return map;
}

function resolveTradeSpec(
  takerSide: OrderSide,
  takerOutcome: OrderOutcome,
  makerSide: OrderSide,
  makerOutcome: OrderOutcome,
): TradeType {
  if (takerSide === 'BUY' && takerOutcome === 'YES' && makerSide === 'SELL' && makerOutcome === 'YES') {
    return 'TRANSFER_YES';
  }
  if (takerSide === 'SELL' && takerOutcome === 'YES' && makerSide === 'BUY' && makerOutcome === 'YES') {
    return 'TRANSFER_YES';
  }
  if (takerSide === 'BUY' && takerOutcome === 'NO' && makerSide === 'SELL' && makerOutcome === 'NO') {
    return 'TRANSFER_NO';
  }
  if (takerSide === 'SELL' && takerOutcome === 'NO' && makerSide === 'BUY' && makerOutcome === 'NO') {
    return 'TRANSFER_NO';
  }
  if (takerSide === 'BUY' && makerSide === 'BUY' && takerOutcome !== makerOutcome) {
    return 'MINT';
  }
  if (takerSide === 'SELL' && makerSide === 'SELL' && takerOutcome !== makerOutcome) {
    return 'MERGE';
  }
  throw new Error(
    `Invalid crossing pair: taker=${takerSide} ${takerOutcome}, maker=${makerSide} ${makerOutcome}`,
  );
}

export async function placeOrder(
  pool: DbPool,
  input: PlaceOrderInput,
): Promise<PlaceOrderResult> {
  assertPositiveSafeInt(input.quantity, 'quantity', MAX_ORDER_QTY);
  const { canonicalSide, canonicalPrice } = toCanonicalOrder(
    input.side,
    input.outcome,
    input.priceCents,
  );

  if (input.orderType === 'LIMIT' && (input.priceCents === null || canonicalPrice === null)) {
    throw new MatchingEngineError(400, 'VALIDATION_ERROR', 'LIMIT orders require priceCents');
  }
  if (input.orderType === 'MARKET' && (input.priceCents !== null || canonicalPrice !== null)) {
    throw new MatchingEngineError(400, 'VALIDATION_ERROR', 'MARKET orders must not specify priceCents');
  }

  return withTransaction(pool, async (client) => {
    // Level 1: Lock market row
    const market = await lockMarketForUpdate(client, input.marketId);
    if (!market) {
      throw new MarketNotFoundError(input.marketId);
    }
    if (market.status !== 'OPEN' || new Date(market.closes_at).getTime() <= Date.now()) {
      throw new MarketClosedError('Market is closed or past its closing timestamp');
    }

    // Query candidate crossing makers in price-time priority
    const opposingCanonicalSide: CanonicalSide = canonicalSide === 'BID' ? 'ASK' : 'BID';
    let candidateQuery: string;
    let candidateParams: unknown[];

    if (canonicalSide === 'BID') {
      if (input.orderType === 'LIMIT') {
        candidateQuery = `
          SELECT id
          FROM orders
          WHERE market_id = $1
            AND canonical_side = $2
            AND status IN ('OPEN', 'PARTIALLY_FILLED')
            AND canonical_price <= $3
          ORDER BY canonical_price ASC, created_at ASC, id ASC`;
        candidateParams = [input.marketId, opposingCanonicalSide, canonicalPrice];
      } else {
        candidateQuery = `
          SELECT id
          FROM orders
          WHERE market_id = $1
            AND canonical_side = $2
            AND status IN ('OPEN', 'PARTIALLY_FILLED')
          ORDER BY canonical_price ASC, created_at ASC, id ASC`;
        candidateParams = [input.marketId, opposingCanonicalSide];
      }
    } else {
      if (input.orderType === 'LIMIT') {
        candidateQuery = `
          SELECT id
          FROM orders
          WHERE market_id = $1
            AND canonical_side = $2
            AND status IN ('OPEN', 'PARTIALLY_FILLED')
            AND canonical_price >= $3
          ORDER BY canonical_price DESC, created_at ASC, id ASC`;
        candidateParams = [input.marketId, opposingCanonicalSide, canonicalPrice];
      } else {
        candidateQuery = `
          SELECT id
          FROM orders
          WHERE market_id = $1
            AND canonical_side = $2
            AND status IN ('OPEN', 'PARTIALLY_FILLED')
          ORDER BY canonical_price DESC, created_at ASC, id ASC`;
        candidateParams = [input.marketId, opposingCanonicalSide];
      }
    }

    const candidateRes = await client.query<{ id: string }>(candidateQuery, candidateParams);
    const orderedMakerIds = candidateRes.rows.map((r) => r.id);

    // Level 2: Lock candidate maker orders sorted by id ASC
    const lockedMakersMap = await lockOrdersForMarketByIds(
      client,
      input.marketId,
      orderedMakerIds,
    );
    const makers: LockedOrderRow[] = orderedMakerIds
      .map((id) => lockedMakersMap.get(id))
      .filter((row): row is LockedOrderRow => row !== undefined && row.remaining_quantity > 0);

    // Gather all involved users & ledger accounts
    const involvedUserIds = [input.userId, ...makers.map((m) => m.user_id)];
    const uniqueUserIds = [...new Set(involvedUserIds)];

    const escrowAccountId = await getMarketEscrowAccountId(client, input.marketId);
    const userAccountPairs = await fetchUserAccountPairs(client, uniqueUserIds);

    const accountIdsToLock = [escrowAccountId];
    for (const pair of userAccountPairs.values()) {
      accountIdsToLock.push(pair.availableId, pair.holdId);
    }

    // Level 3: Lock all ledger_accounts sorted by id ASC
    const lockedAccounts: Map<string, LockedLedgerAccountRow> = await lockLedgerAccountsSorted(
      client,
      accountIdsToLock,
    );

    // Level 4: Upsert & lock all market_positions sorted by user_id ASC
    const lockedPositions: Map<string, LockedMarketPositionRow> =
      await ensureAndLockMarketPositions(client, input.marketId, uniqueUserIds);

    const takerAccounts = userAccountPairs.get(input.userId)!;
    const takerAvailableAcc = lockedAccounts.get(takerAccounts.availableId)!;
    const takerHoldAcc = lockedAccounts.get(takerAccounts.holdId)!;
    const takerPos = lockedPositions.get(input.userId)!;

    const initialHoldCents = computeOrderHoldCents(
      input.side,
      input.orderType,
      input.priceCents,
      input.quantity,
    );

    // Validate LIMIT pre-holds before mutating book
    if (input.orderType === 'LIMIT') {
      if (input.side === 'BUY') {
        if (toSafeInt(takerAvailableAcc.balance, 'takerAvailable') < initialHoldCents) {
          throw new OrderUnprocessableError(
            'INSUFFICIENT_BALANCE',
            `Insufficient available balance: need ${initialHoldCents} cents`,
          );
        }
      } else {
        const availableShares =
          input.outcome === 'YES'
            ? toSafeInt(takerPos.yes_shares, 'yes_shares')
            : toSafeInt(takerPos.no_shares, 'no_shares');
        if (availableShares < input.quantity) {
          throw new OrderUnprocessableError(
            'INSUFFICIENT_SHARES',
            `Insufficient ${input.outcome} shares: need ${input.quantity}, have ${availableShares}`,
          );
        }
        if (input.outcome === 'YES') {
          takerPos.yes_shares -= input.quantity;
          takerPos.held_yes_shares += input.quantity;
        } else {
          takerPos.no_shares -= input.quantity;
          takerPos.held_no_shares += input.quantity;
        }
      }
    }

    // Insert taker order row first so trades FK is satisfied
    const takerOrderId = randomUUID();
    await client.query(
      `INSERT INTO orders (
         id, market_id, user_id, side, outcome, order_type, price_cents,
         canonical_side, canonical_price, quantity, filled_quantity,
         remaining_quantity, held_cents, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $10, $11, 'OPEN')`,
      [
        takerOrderId,
        input.marketId,
        input.userId,
        input.side,
        input.outcome,
        input.orderType,
        input.priceCents,
        canonicalSide,
        canonicalPrice,
        input.quantity,
        initialHoldCents,
      ],
    );

    if (initialHoldCents > 0) {
      try {
        await postLedgerTransaction(client, {
          txType: 'ORDER_HOLD',
          referenceType: 'ORDER',
          referenceId: takerOrderId,
          description: `Order hold for ${input.side} ${input.outcome} ${input.quantity}@${input.priceCents}c`,
          postings: [
            { accountId: takerAccounts.availableId, amountCents: -initialHoldCents },
            { accountId: takerAccounts.holdId, amountCents: initialHoldCents },
          ],
          lockedAccounts,
        });
      } catch (err) {
        if (err instanceof InsufficientFundsError) {
          throw new OrderUnprocessableError('INSUFFICIENT_BALANCE', err.message);
        }
        throw err;
      }
    }

    let takerRemaining = input.quantity;
    let takerFilled = 0;
    let takerHeldCents = initialHoldCents;
    let sawCrossingLiquidity = false;
    let sawInsufficientFundsOrShares = false;

    const trades: TradeDto[] = [];
    const modifiedUserIds = new Set<string>([input.userId]);
    const modifiedMakers: LockedOrderRow[] = [];

    for (const maker of makers) {
      if (takerRemaining === 0) {
        break;
      }
      if (maker.canonical_price === null) {
        throw new MatchingEngineError(
          500,
          'INVALID_MAKER_ORDER',
          `Resting maker order ${maker.id} missing canonical_price`,
        );
      }

      sawCrossingLiquidity = true;

      if (maker.user_id === input.userId) {
        throw new SelfTradeError();
      }

      const m = toSafeInt(maker.canonical_price, 'maker.canonical_price');
      const takerExecPrice = computeTakerExecPriceCents(input.outcome, m);
      const makerExecPrice = computeTakerExecPriceCents(maker.outcome, m);

      let q = Math.min(takerRemaining, toSafeInt(maker.remaining_quantity, 'maker.remaining'));

      if (input.orderType === 'MARKET') {
        if (input.side === 'BUY') {
          const maxAffordable = computeMarketOrderAffordableQty(
            toSafeInt(takerAvailableAcc.balance, 'takerAvailable'),
            takerExecPrice,
          );
          if (maxAffordable === 0) {
            sawInsufficientFundsOrShares = true;
            break;
          }
          q = Math.min(q, maxAffordable);
        } else {
          const availShares =
            input.outcome === 'YES'
              ? toSafeInt(takerPos.yes_shares, 'takerPos.yes_shares')
              : toSafeInt(takerPos.no_shares, 'takerPos.no_shares');
          if (availShares === 0) {
            sawInsufficientFundsOrShares = true;
            break;
          }
          q = Math.min(q, availShares);
        }
      }

      if (q <= 0) {
        break;
      }

      const tradeType = resolveTradeSpec(input.side, input.outcome, maker.side, maker.outcome);
      const makerAccounts = userAccountPairs.get(maker.user_id)!;
      const makerPos = lockedPositions.get(maker.user_id)!;
      modifiedUserIds.add(maker.user_id);

      const tradeId = randomUUID();
      const postings: { accountId: string; amountCents: number }[] = [];

      // Maker leg
      if (maker.side === 'BUY') {
        const makerCost = makerExecPrice * q;
        postings.push({ accountId: makerAccounts.holdId, amountCents: -makerCost });
        maker.held_cents = toSafeInt(maker.held_cents, 'maker.held_cents') - makerCost;
        if (maker.outcome === 'YES') {
          makerPos.yes_shares += q;
        } else {
          makerPos.no_shares += q;
        }
      } else {
        // Maker is LIMIT SELL -> release held shares & credit available
        const makerProceeds = makerExecPrice * q;
        postings.push({ accountId: makerAccounts.availableId, amountCents: makerProceeds });
        if (maker.outcome === 'YES') {
          if (makerPos.held_yes_shares < q) {
            throw new MatchingEngineError(
              500,
              'POSITION_INVARIANT_BROKEN',
              `Maker ${maker.user_id} held_yes_shares < ${q}`,
            );
          }
          makerPos.held_yes_shares -= q;
        } else {
          if (makerPos.held_no_shares < q) {
            throw new MatchingEngineError(
              500,
              'POSITION_INVARIANT_BROKEN',
              `Maker ${maker.user_id} held_no_shares < ${q}`,
            );
          }
          makerPos.held_no_shares -= q;
        }
      }

      // Taker leg
      if (input.side === 'BUY') {
        if (input.orderType === 'LIMIT') {
          const limitTotal = input.priceCents! * q;
          const execTotal = takerExecPrice * q;
          const refund = limitTotal - execTotal;
          postings.push({ accountId: takerAccounts.holdId, amountCents: -limitTotal });
          if (refund > 0) {
            postings.push({ accountId: takerAccounts.availableId, amountCents: refund });
          }
          takerHeldCents -= limitTotal;
        } else {
          const execTotal = takerExecPrice * q;
          postings.push({ accountId: takerAccounts.availableId, amountCents: -execTotal });
        }

        if (input.outcome === 'YES') {
          takerPos.yes_shares += q;
        } else {
          takerPos.no_shares += q;
        }
      } else {
        // Taker is SELL
        const takerProceeds = takerExecPrice * q;
        postings.push({ accountId: takerAccounts.availableId, amountCents: takerProceeds });
        if (input.orderType === 'LIMIT') {
          if (input.outcome === 'YES') {
            takerPos.held_yes_shares -= q;
          } else {
            takerPos.held_no_shares -= q;
          }
        } else {
          if (input.outcome === 'YES') {
            takerPos.yes_shares -= q;
          } else {
            takerPos.no_shares -= q;
          }
        }
      }

      // Escrow delta
      if (tradeType === 'MINT') {
        postings.push({ accountId: escrowAccountId, amountCents: VC_CENTS * q });
      } else if (tradeType === 'MERGE') {
        postings.push({ accountId: escrowAccountId, amountCents: -VC_CENTS * q });
      }

      const txType =
        tradeType === 'MINT'
          ? 'TRADE_MINT'
          : tradeType === 'MERGE'
            ? 'TRADE_MERGE'
            : 'TRADE_TRANSFER';

      let ledgerResult;
      try {
        ledgerResult = await postLedgerTransaction(client, {
          txType,
          referenceType: 'TRADE',
          referenceId: tradeId,
          description: `${tradeType} ${q} @ ${m}c`,
          postings,
          lockedAccounts,
        });
      } catch (err) {
        if (err instanceof InsufficientFundsError) {
          throw new OrderUnprocessableError('INSUFFICIENT_BALANCE', err.message);
        }
        throw err;
      }

      if (!ledgerResult) {
        throw new MatchingEngineError(500, 'LEDGER_TX_EMPTY', 'Trade produced empty ledger transaction');
      }

      const tradeRes = await client.query<{ created_at: Date }>(
        `INSERT INTO trades (
           id, market_id, maker_order_id, taker_order_id,
           maker_user_id, taker_user_id, trade_type, canonical_price,
           quantity, ledger_transaction_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING created_at`,
        [
          tradeId,
          input.marketId,
          maker.id,
          takerOrderId,
          maker.user_id,
          input.userId,
          tradeType,
          m,
          q,
          ledgerResult.transactionId,
        ],
      );

      trades.push({
        id: tradeId,
        marketId: input.marketId,
        makerOrderId: maker.id,
        takerOrderId,
        tradeType,
        canonicalPrice: m,
        quantity: q,
        ledgerTransactionId: ledgerResult.transactionId,
        createdAt: tradeRes.rows[0]!.created_at.toISOString(),
      });

      maker.filled_quantity = toSafeInt(maker.filled_quantity, 'maker.filled') + q;
      maker.remaining_quantity = toSafeInt(maker.remaining_quantity, 'maker.remaining') - q;
      maker.status = maker.remaining_quantity === 0 ? 'FILLED' : 'PARTIALLY_FILLED';
      modifiedMakers.push(maker);

      takerFilled += q;
      takerRemaining -= q;
    }

    // Handle final taker order state
    let finalStatus: OrderStatus;
    let finalRemaining: number;
    let finalHeldCents: number;
    let cancelReason: string | null = null;

    if (input.orderType === 'MARKET') {
      if (takerFilled === 0) {
        if (!sawCrossingLiquidity) {
          throw new OrderUnprocessableError(
            'NO_LIQUIDITY',
            'No opposing liquidity available for market order',
          );
        }
        if (sawInsufficientFundsOrShares) {
          throw new OrderUnprocessableError(
            input.side === 'BUY' ? 'INSUFFICIENT_BALANCE' : 'INSUFFICIENT_SHARES',
            input.side === 'BUY'
              ? 'Insufficient balance to fill even 1 share at best price'
              : `Insufficient ${input.outcome} shares to fill market sell order`,
          );
        }
        throw new OrderUnprocessableError('NO_LIQUIDITY', 'Market order could not be filled');
      }

      if (takerFilled === input.quantity) {
        finalStatus = 'FILLED';
      } else {
        finalStatus = 'CANCELLED';
        cancelReason = 'IOC_PARTIAL_FILL';
      }
      finalRemaining = 0;
      finalHeldCents = 0;
    } else {
      finalRemaining = takerRemaining;
      finalHeldCents = input.side === 'BUY' ? takerHeldCents : 0;
      if (takerFilled === 0) {
        finalStatus = 'OPEN';
      } else if (finalRemaining === 0) {
        finalStatus = 'FILLED';
      } else {
        finalStatus = 'PARTIALLY_FILLED';
      }
    }

    // Update modified makers in DB (ordered by id ASC)
    const uniqueModifiedMakers = [
      ...new Map(modifiedMakers.map((m) => [m.id, m])).values(),
    ].sort((a, b) => a.id.localeCompare(b.id));

    for (const maker of uniqueModifiedMakers) {
      await client.query(
        `UPDATE orders
         SET filled_quantity = $2,
             remaining_quantity = $3,
             held_cents = $4,
             status = $5,
             updated_at = NOW()
         WHERE id = $1`,
        [
          maker.id,
          maker.filled_quantity,
          maker.remaining_quantity,
          maker.held_cents,
          maker.status,
        ],
      );
    }

    // Update taker order row
    const updatedOrderRes = await client.query<OrderRowDb>(
      `UPDATE orders
       SET filled_quantity = $2,
           remaining_quantity = $3,
           held_cents = $4,
           status = $5,
           cancel_reason = $6,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        takerOrderId,
        takerFilled,
        finalRemaining,
        finalHeldCents,
        finalStatus,
        cancelReason,
      ],
    );

    // Persist modified market_positions sorted by user_id ASC
    const sortedModifiedUsers = [...modifiedUserIds].sort();
    for (const uid of sortedModifiedUsers) {
      const pos = lockedPositions.get(uid)!;
      await client.query(
        `UPDATE market_positions
         SET yes_shares = $3,
             held_yes_shares = $4,
             no_shares = $5,
             held_no_shares = $6
         WHERE market_id = $1 AND user_id = $2`,
        [
          input.marketId,
          uid,
          pos.yes_shares,
          pos.held_yes_shares,
          pos.no_shares,
          pos.held_no_shares,
        ],
      );
    }

    return {
      order: mapOrderRowToDto(updatedOrderRes.rows[0]!),
      trades,
      availableBalanceCents: toSafeInt(takerAvailableAcc.balance, 'availableBalanceCents'),
      heldBalanceCents: toSafeInt(takerHoldAcc.balance, 'heldBalanceCents'),
      affectedUserIds: sortedModifiedUsers,
    };
  });
}

export async function cancelOrder(
  pool: DbPool,
  input: CancelOrderInput,
): Promise<CancelOrderResult> {
  return withTransaction(pool, async (client) => {
    // Read market_id without lock first so we preserve Level 1 -> Level 2 order
    const lookupRes = await client.query<{ market_id: string }>(
      `SELECT market_id FROM orders WHERE id = $1`,
      [input.orderId],
    );
    const lookup = lookupRes.rows[0];
    if (!lookup) {
      throw new OrderNotFoundError(input.orderId);
    }

    // Level 1: Lock market
    const market = await lockMarketForUpdate(client, lookup.market_id);
    if (!market) {
      throw new MarketNotFoundError(lookup.market_id);
    }

    // Level 2: Lock target order
    const lockedOrders = await lockOrdersForMarketByIds(client, lookup.market_id, [input.orderId]);
    const order = lockedOrders.get(input.orderId);
    if (!order) {
      throw new OrderNotFoundError(input.orderId);
    }

    if (order.user_id !== input.actorUserId && input.actorRole !== 'ADMIN') {
      throw new OrderForbiddenError();
    }

    if (order.status !== 'OPEN' && order.status !== 'PARTIALLY_FILLED') {
      throw new OrderConflictError(
        'ORDER_NOT_CANCELLABLE',
        `Order ${order.id} is already ${order.status}`,
      );
    }

    const userAccounts = await fetchUserAccountPairs(client, [order.user_id]);
    const pair = userAccounts.get(order.user_id)!;

    // Level 3: Lock ledger_accounts sorted
    const lockedAccounts = await lockLedgerAccountsSorted(client, [pair.availableId, pair.holdId]);
    const availableAcc = lockedAccounts.get(pair.availableId)!;
    const holdAcc = lockedAccounts.get(pair.holdId)!;

    // Level 4: Lock market_position if SELL order
    if (order.side === 'SELL' && order.remaining_quantity > 0) {
      const positions = await ensureAndLockMarketPositions(client, lookup.market_id, [
        order.user_id,
      ]);
      const pos = positions.get(order.user_id)!;
      const qtyToRelease = toSafeInt(order.remaining_quantity, 'remaining_quantity');

      if (order.outcome === 'YES') {
        if (pos.held_yes_shares < qtyToRelease) {
          throw new MatchingEngineError(
            500,
            'POSITION_INVARIANT_BROKEN',
            `held_yes_shares < remaining_quantity on order ${order.id}`,
          );
        }
        pos.held_yes_shares -= qtyToRelease;
        pos.yes_shares += qtyToRelease;
      } else {
        if (pos.held_no_shares < qtyToRelease) {
          throw new MatchingEngineError(
            500,
            'POSITION_INVARIANT_BROKEN',
            `held_no_shares < remaining_quantity on order ${order.id}`,
          );
        }
        pos.held_no_shares -= qtyToRelease;
        pos.no_shares += qtyToRelease;
      }

      await client.query(
        `UPDATE market_positions
         SET yes_shares = $3,
             held_yes_shares = $4,
             no_shares = $5,
             held_no_shares = $6
         WHERE market_id = $1 AND user_id = $2`,
        [
          lookup.market_id,
          order.user_id,
          pos.yes_shares,
          pos.held_yes_shares,
          pos.no_shares,
          pos.held_no_shares,
        ],
      );
    }

    const heldCents = toSafeInt(order.held_cents, 'held_cents');
    if (heldCents > 0) {
      await postLedgerTransaction(client, {
        txType: 'ORDER_RELEASE',
        referenceType: 'ORDER',
        referenceId: order.id,
        description: `Cancel order ${order.id} release`,
        postings: [
          { accountId: pair.holdId, amountCents: -heldCents },
          { accountId: pair.availableId, amountCents: heldCents },
        ],
        lockedAccounts,
      });
    }

    const updatedRes = await client.query<OrderRowDb>(
      `UPDATE orders
       SET status = 'CANCELLED',
           remaining_quantity = 0,
           held_cents = 0,
           cancel_reason = $2,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [order.id, input.reason ?? 'USER_CANCELLED'],
    );

    return {
      order: mapOrderRowToDto(updatedRes.rows[0]!),
      availableBalanceCents: toSafeInt(availableAcc.balance, 'availableBalanceCents'),
      heldBalanceCents: toSafeInt(holdAcc.balance, 'heldBalanceCents'),
    };
  });
}

/**
 * Helper for resolutionService: cancels all OPEN / PARTIALLY_FILLED orders
 * inside an already Level-1 locked market transaction, preserving Level 2 -> 3 -> 4 lock order.
 */
export async function cancelAllOpenOrdersForLockedMarket(
  client: DbClient,
  marketId: string,
  reason: string,
): Promise<{ cancelledCount: number; affectedUserIds: string[] }> {
  const openRes = await client.query<{ id: string }>(
    `SELECT id
     FROM orders
     WHERE market_id = $1
       AND status IN ('OPEN', 'PARTIALLY_FILLED')
     ORDER BY id ASC`,
    [marketId],
  );

  const orderIds = openRes.rows.map((r) => r.id);
  if (orderIds.length === 0) {
    return { cancelledCount: 0, affectedUserIds: [] };
  }

  // Level 2: Lock all open orders sorted by id ASC
  const lockedOrdersMap = await lockOrdersForMarketByIds(client, marketId, orderIds);
  const openOrders = [...lockedOrdersMap.values()].filter(
    (o) => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED',
  );

  if (openOrders.length === 0) {
    return { cancelledCount: 0, affectedUserIds: [] };
  }

  const userIds = [...new Set(openOrders.map((o) => o.user_id))].sort();
  const userAccounts = await fetchUserAccountPairs(client, userIds);
  const accountIds: string[] = [];
  for (const pair of userAccounts.values()) {
    accountIds.push(pair.availableId, pair.holdId);
  }

  // Level 3: Lock ledger_accounts sorted by id ASC
  const lockedAccounts = await lockLedgerAccountsSorted(client, accountIds);

  // Level 4: Lock market_positions sorted by user_id ASC
  const lockedPositions = await ensureAndLockMarketPositions(client, marketId, userIds);

  for (const order of openOrders) {
    const heldCents = toSafeInt(order.held_cents, 'held_cents');
    if (heldCents > 0) {
      const pair = userAccounts.get(order.user_id)!;
      await postLedgerTransaction(client, {
        txType: 'ORDER_RELEASE',
        referenceType: 'ORDER',
        referenceId: order.id,
        description: `Market closed release for order ${order.id}`,
        postings: [
          { accountId: pair.holdId, amountCents: -heldCents },
          { accountId: pair.availableId, amountCents: heldCents },
        ],
        lockedAccounts,
      });
    }

    if (order.side === 'SELL' && order.remaining_quantity > 0) {
      const pos = lockedPositions.get(order.user_id)!;
      const qty = toSafeInt(order.remaining_quantity, 'remaining_quantity');
      if (order.outcome === 'YES') {
        pos.held_yes_shares -= qty;
        pos.yes_shares += qty;
      } else {
        pos.held_no_shares -= qty;
        pos.no_shares += qty;
      }
    }

    await client.query(
      `UPDATE orders
       SET status = 'CANCELLED',
           remaining_quantity = 0,
           held_cents = 0,
           cancel_reason = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [order.id, reason],
    );
  }

  for (const uid of userIds) {
    const pos = lockedPositions.get(uid)!;
    await client.query(
      `UPDATE market_positions
       SET yes_shares = $3,
           held_yes_shares = $4,
           no_shares = $5,
           held_no_shares = $6
       WHERE market_id = $1 AND user_id = $2`,
      [
        marketId,
        uid,
        pos.yes_shares,
        pos.held_yes_shares,
        pos.no_shares,
        pos.held_no_shares,
      ],
    );
  }

  return { cancelledCount: openOrders.length, affectedUserIds: userIds };
}
