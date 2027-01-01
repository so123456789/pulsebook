import { z } from 'zod';
import {
  CANONICAL_SIDES,
  DISPUTE_STATUSES,
  LEDGER_ACCOUNT_TYPES,
  LEDGER_REFERENCE_TYPES,
  LEDGER_TX_TYPES,
  MARKET_OUTCOMES,
  MARKET_STATUSES,
  MAX_ORDER_QTY,
  MAX_PRICE_CENTS,
  MIN_PRICE_CENTS,
  ORDER_OUTCOMES,
  ORDER_SIDES,
  ORDER_STATUSES,
  ORDER_TYPES,
  SANDBOX_PERSONAS,
  TRADE_TYPES,
  USER_ROLES,
} from './constants.js';

export const uuidSchema = z.string().uuid();
export const nonNegativeIntSchema = z.number().int().nonnegative();
export const positiveIntSchema = z.number().int().positive();
export const priceCentsSchema = z.number().int().min(MIN_PRICE_CENTS).max(MAX_PRICE_CENTS);
export const isoDatetimeSchema = z.string().datetime({ offset: true });
export const safeHttpUrlSchema = z
  .string()
  .trim()
  .url()
  .max(1000)
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'URL must use http:// or https:// protocol');

// ---------------------------------------------------------------------------
// Auth & User Schemas
// ---------------------------------------------------------------------------

export const userRoleSchema = z.enum(USER_ROLES);
export const sandboxPersonaSchema = z.enum(SANDBOX_PERSONAS);

export const authUserSchema = z.object({
  id: uuidSchema,
  email: z.string().email(),
  username: z.string(),
  role: userRoleSchema,
  isSandbox: z.boolean(),
  createdAt: isoDatetimeSchema,
});

export const publicUserSchema = z.object({
  id: uuidSchema,
  username: z.string(),
  role: userRoleSchema,
});

export const registerRequestSchema = z.object({
  email: z.string().trim().email().max(255).transform((v) => v.toLowerCase()),
  username: z
    .string()
    .trim()
    .min(3)
    .max(32)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Username may only contain letters, numbers, underscores, and hyphens'),
  password: z.string().min(8).max(128),
});

export const loginRequestSchema = z
  .object({
    identifier: z.string().trim().min(1).max(255).optional(),
    email: z.string().trim().min(1).max(255).optional(),
    password: z.string().min(1).max(128),
  })
  .superRefine((data, ctx) => {
    if (!data.identifier && !data.email) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['identifier'],
        message: 'Email or username identifier is required',
      });
    }
  });

export const sandboxLoginRequestSchema = z.object({
  persona: sandboxPersonaSchema,
});

export const authResponseSchema = z.object({
  user: authUserSchema,
  availableBalanceCents: nonNegativeIntSchema,
  heldBalanceCents: nonNegativeIntSchema,
  token: z.string().optional(),
});

export const meResponseSchema = z.object({
  user: authUserSchema,
  availableBalanceCents: nonNegativeIntSchema,
  heldBalanceCents: nonNegativeIntSchema,
});

export const wsTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: isoDatetimeSchema,
});

// ---------------------------------------------------------------------------
// Markets & Order Book Schemas
// ---------------------------------------------------------------------------

export const marketStatusSchema = z.enum(MARKET_STATUSES);
export const marketOutcomeSchema = z.enum(MARKET_OUTCOMES);

export const createMarketRequestSchema = z.object({
  title: z.string().trim().min(5).max(200),
  description: z.string().trim().min(10).max(4000),
  category: z.string().trim().min(2).max(64),
  closesAt: isoDatetimeSchema,
});

export const marketListQuerySchema = z.object({
  status: marketStatusSchema.optional(),
  category: z.string().trim().min(1).max(64).optional(),
  search: z.string().trim().min(1).max(120).optional(),
  sort: z.enum(['newest', 'closing_soon', 'volume', 'activity']).optional(),
});

export const orderBookLevelSchema = z.object({
  priceCents: priceCentsSchema,
  totalQuantity: positiveIntSchema,
  orderCount: positiveIntSchema,
});

export const orderBookSchema = z.object({
  yesBids: z.array(orderBookLevelSchema),
  yesAsks: z.array(orderBookLevelSchema),
  noBids: z.array(orderBookLevelSchema),
  noAsks: z.array(orderBookLevelSchema),
  bestYesBidCents: priceCentsSchema.nullable(),
  bestYesAskCents: priceCentsSchema.nullable(),
  bestNoBidCents: priceCentsSchema.nullable(),
  bestNoAskCents: priceCentsSchema.nullable(),
});

export const priceHistoryPointSchema = z.object({
  timestamp: isoDatetimeSchema,
  priceCents: priceCentsSchema,
  volume: positiveIntSchema,
});

export const marketSummarySchema = z.object({
  id: uuidSchema,
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  category: z.string(),
  creatorId: uuidSchema,
  creatorUsername: z.string(),
  status: marketStatusSchema,
  proposedOutcome: marketOutcomeSchema.nullable(),
  resolvedOutcome: marketOutcomeSchema.nullable(),
  closesAt: isoDatetimeSchema,
  createdAt: isoDatetimeSchema,
  lastPriceCents: priceCentsSchema.nullable(),
  markPriceCents: z.number().int().min(0).max(100),
  bestYesBidCents: priceCentsSchema.nullable(),
  bestYesAskCents: priceCentsSchema.nullable(),
  volume24hShares: nonNegativeIntSchema,
  openInterestShares: nonNegativeIntSchema,
});

// ---------------------------------------------------------------------------
// Orders & Trades Schemas
// ---------------------------------------------------------------------------

export const orderSideSchema = z.enum(ORDER_SIDES);
export const orderOutcomeSchema = z.enum(ORDER_OUTCOMES);
export const orderTypeSchema = z.enum(ORDER_TYPES);
export const orderStatusSchema = z.enum(ORDER_STATUSES);
export const canonicalSideSchema = z.enum(CANONICAL_SIDES);
export const tradeTypeSchema = z.enum(TRADE_TYPES);

export const placeOrderRequestSchema = z
  .object({
    side: orderSideSchema,
    outcome: orderOutcomeSchema,
    orderType: orderTypeSchema,
    priceCents: priceCentsSchema.nullable().optional(),
    quantity: positiveIntSchema.max(MAX_ORDER_QTY),
  })
  .superRefine((data, ctx) => {
    if (data.orderType === 'LIMIT' && (data.priceCents === undefined || data.priceCents === null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['priceCents'],
        message: 'LIMIT orders require priceCents between 1 and 99',
      });
    }
    if (data.orderType === 'MARKET' && data.priceCents !== undefined && data.priceCents !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['priceCents'],
        message: 'MARKET orders must not specify priceCents',
      });
    }
  });

export const orderQuerySchema = z.object({
  marketId: uuidSchema.optional(),
  status: orderStatusSchema.optional(),
});

export const orderDtoSchema = z.object({
  id: uuidSchema,
  marketId: uuidSchema,
  userId: uuidSchema,
  side: orderSideSchema,
  outcome: orderOutcomeSchema,
  orderType: orderTypeSchema,
  priceCents: priceCentsSchema.nullable(),
  canonicalSide: canonicalSideSchema,
  canonicalPrice: priceCentsSchema.nullable(),
  quantity: positiveIntSchema,
  filledQuantity: nonNegativeIntSchema,
  remainingQuantity: nonNegativeIntSchema,
  heldCents: nonNegativeIntSchema,
  status: orderStatusSchema,
  cancelReason: z.string().nullable(),
  createdAt: isoDatetimeSchema,
  updatedAt: isoDatetimeSchema,
});

export const tradeDtoSchema = z.object({
  id: uuidSchema,
  marketId: uuidSchema,
  makerOrderId: uuidSchema,
  takerOrderId: uuidSchema,
  tradeType: tradeTypeSchema,
  canonicalPrice: priceCentsSchema,
  quantity: positiveIntSchema,
  ledgerTransactionId: uuidSchema,
  createdAt: isoDatetimeSchema,
});

export const placeOrderResponseSchema = z.object({
  order: orderDtoSchema,
  trades: z.array(tradeDtoSchema),
  availableBalanceCents: nonNegativeIntSchema,
  heldBalanceCents: nonNegativeIntSchema,
});

// ---------------------------------------------------------------------------
// Resolution & Disputes Schemas
// ---------------------------------------------------------------------------

export const disputeStatusSchema = z.enum(DISPUTE_STATUSES);

export const proposeResolutionRequestSchema = z.object({
  outcome: marketOutcomeSchema,
  resolutionNotes: z.string().trim().min(3).max(2000),
  resolutionEvidenceUrl: safeHttpUrlSchema.nullable().optional(),
});

export const createDisputeRequestSchema = z.object({
  reason: z.string().trim().min(5).max(2000),
  evidenceUrl: safeHttpUrlSchema.nullable().optional(),
});

export const resolveMarketRequestSchema = z.object({
  outcome: marketOutcomeSchema,
  resolutionNotes: z.string().trim().min(3).max(2000).optional(),
  resolutionEvidenceUrl: safeHttpUrlSchema.nullable().optional(),
});

export const disputeDtoSchema = z.object({
  id: uuidSchema,
  marketId: uuidSchema,
  disputerId: uuidSchema,
  disputerUsername: z.string(),
  reason: z.string(),
  evidenceUrl: z.string().nullable(),
  status: disputeStatusSchema,
  reviewerId: uuidSchema.nullable(),
  resolutionComment: z.string().nullable(),
  createdAt: isoDatetimeSchema,
  reviewedAt: isoDatetimeSchema.nullable(),
});

// ---------------------------------------------------------------------------
// Portfolio, Ledger & Leaderboard Schemas
// ---------------------------------------------------------------------------

export const ledgerAccountTypeSchema = z.enum(LEDGER_ACCOUNT_TYPES);
export const ledgerTxTypeSchema = z.enum(LEDGER_TX_TYPES);
export const ledgerReferenceTypeSchema = z.enum(LEDGER_REFERENCE_TYPES);

export const positionDtoSchema = z.object({
  marketId: uuidSchema,
  marketSlug: z.string(),
  marketTitle: z.string(),
  marketStatus: marketStatusSchema,
  resolvedOutcome: marketOutcomeSchema.nullable(),
  yesShares: nonNegativeIntSchema,
  heldYesShares: nonNegativeIntSchema,
  noShares: nonNegativeIntSchema,
  heldNoShares: nonNegativeIntSchema,
  yesMarkCents: z.number().int().min(0).max(100),
  markValueCents: nonNegativeIntSchema,
});

export const portfolioResponseSchema = z.object({
  availableBalanceCents: nonNegativeIntSchema,
  heldBalanceCents: nonNegativeIntSchema,
  markToMarketPositionsCents: nonNegativeIntSchema,
  netEquityCents: nonNegativeIntSchema,
  netPnlCents: z.number().int(),
  positions: z.array(positionDtoSchema),
  openOrders: z.array(orderDtoSchema),
});

export const ledgerEntryDtoSchema = z.object({
  id: uuidSchema,
  transactionId: uuidSchema,
  txType: ledgerTxTypeSchema,
  referenceType: ledgerReferenceTypeSchema,
  referenceId: uuidSchema,
  description: z.string(),
  accountId: uuidSchema,
  accountType: ledgerAccountTypeSchema,
  amountCents: z.number().int(),
  balanceAfterCents: z.number().int(),
  createdAt: isoDatetimeSchema,
});

export const ledgerResponseSchema = z.object({
  entries: z.array(ledgerEntryDtoSchema),
});

export const marketLedgerAuditSchema = z.object({
  marketId: uuidSchema,
  status: marketStatusSchema,
  escrowBalanceCents: nonNegativeIntSchema,
  totalYesShares: nonNegativeIntSchema,
  totalNoShares: nonNegativeIntSchema,
  invariantBalanced: z.boolean(),
  recentTransactions: z.array(
    z.object({
      transactionId: uuidSchema,
      txType: ledgerTxTypeSchema,
      referenceType: ledgerReferenceTypeSchema,
      referenceId: uuidSchema,
      description: z.string(),
      createdAt: isoDatetimeSchema,
      entries: z.array(
        z.object({
          accountType: ledgerAccountTypeSchema,
          amountCents: z.number().int(),
          balanceAfterCents: z.number().int(),
        }),
      ),
    }),
  ),
});

export const marketDetailSchema = marketSummarySchema.extend({
  resolutionNotes: z.string().nullable(),
  resolutionEvidenceUrl: z.string().nullable(),
  proposedBy: uuidSchema.nullable(),
  proposedAt: isoDatetimeSchema.nullable(),
  disputeDeadline: isoDatetimeSchema.nullable(),
  resolvedBy: uuidSchema.nullable(),
  resolvedAt: isoDatetimeSchema.nullable(),
  orderBook: orderBookSchema,
  recentTrades: z.array(tradeDtoSchema),
  priceHistory: z.array(priceHistoryPointSchema),
  disputes: z.array(disputeDtoSchema),
  userPosition: positionDtoSchema.nullable(),
  userOpenOrders: z.array(orderDtoSchema),
});

export const leaderboardEntryDtoSchema = z.object({
  rank: positiveIntSchema,
  userId: uuidSchema,
  username: z.string(),
  role: userRoleSchema,
  availableBalanceCents: nonNegativeIntSchema,
  heldBalanceCents: nonNegativeIntSchema,
  markToMarketPositionsCents: nonNegativeIntSchema,
  netEquityCents: nonNegativeIntSchema,
  netPnlCents: z.number().int(),
  tradeCount: nonNegativeIntSchema,
});

export const leaderboardResponseSchema = z.object({
  entries: z.array(leaderboardEntryDtoSchema),
});

// ---------------------------------------------------------------------------
// Admin & System Invariants Schemas
// ---------------------------------------------------------------------------

export const updateUserRoleRequestSchema = z.object({
  role: userRoleSchema,
});

export const auditLogDtoSchema = z.object({
  id: uuidSchema,
  actorId: uuidSchema,
  actorUsername: z.string(),
  action: z.string(),
  targetType: z.string(),
  targetId: uuidSchema,
  metadata: z.record(z.unknown()),
  createdAt: isoDatetimeSchema,
});

export const systemInvariantsSchema = z.object({
  ledgerBalanceSumCents: z.number().int(),
  negativeNonTreasuryCount: nonNegativeIntSchema,
  unbalancedTransactionCount: nonNegativeIntSchema,
  escrowMismatchCount: nonNegativeIntSchema,
  allInvariantsHold: z.boolean(),
  checkedAt: isoDatetimeSchema,
});

export const adminAuditResponseSchema = z.object({
  invariants: systemInvariantsSchema,
  auditLogs: z.array(auditLogDtoSchema),
  users: z.array(authUserSchema),
});

// ---------------------------------------------------------------------------
// WebSocket Protocol Schemas
// ---------------------------------------------------------------------------

export const wsChannelSchema = z
  .string()
  .refine(
    (val) =>
      val === 'global' ||
      /^market:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val),
    'Channel must be "global" or "market:<uuid>"',
  );

export const wsClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth'),
    ticket: z.string().min(1),
  }),
  z.object({
    type: z.literal('subscribe'),
    channel: wsChannelSchema,
  }),
  z.object({
    type: z.literal('unsubscribe'),
    channel: wsChannelSchema,
  }),
  z.object({
    type: z.literal('ping'),
  }),
]);

export const wsServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth:ok'),
    userId: uuidSchema,
    timestamp: isoDatetimeSchema,
  }),
  z.object({
    type: z.literal('error'),
    code: z.string(),
    message: z.string(),
  }),
  z.object({
    type: z.literal('orderbook:snapshot'),
    marketId: uuidSchema,
    yesBids: z.array(orderBookLevelSchema),
    yesAsks: z.array(orderBookLevelSchema),
    bestBidCents: priceCentsSchema.nullable(),
    bestAskCents: priceCentsSchema.nullable(),
    lastPriceCents: priceCentsSchema.nullable(),
    timestamp: isoDatetimeSchema,
  }),
  z.object({
    type: z.literal('trade:executed'),
    marketId: uuidSchema,
    trade: z.object({
      id: uuidSchema,
      priceCents: priceCentsSchema,
      quantity: positiveIntSchema,
      tradeType: tradeTypeSchema,
      createdAt: isoDatetimeSchema,
    }),
  }),
  z.object({
    type: z.literal('market:status'),
    marketId: uuidSchema,
    status: marketStatusSchema,
    proposedOutcome: marketOutcomeSchema.nullable(),
    resolvedOutcome: marketOutcomeSchema.nullable(),
    timestamp: isoDatetimeSchema,
  }),
  z.object({
    type: z.literal('portfolio:updated'),
    userId: uuidSchema,
    availableBalanceCents: nonNegativeIntSchema,
    heldBalanceCents: nonNegativeIntSchema,
    timestamp: isoDatetimeSchema,
  }),
  z.object({
    type: z.literal('pong'),
  }),
]);
