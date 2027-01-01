export const VC_CENTS = 100;
export const MIN_PRICE_CENTS = 1;
export const MAX_PRICE_CENTS = 99;
export const VOID_SETTLEMENT_CENTS = 50;
export const SIGNUP_GRANT_CENTS = 1_000_000; // 10,000.00 VC
export const MAX_ORDER_QTY = 1_000_000;
export const ADVISORY_LOCK_KEY = 'pulsebook_boot_migration';

export const USER_ROLES = ['TRADER', 'MODERATOR', 'ADMIN'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const SANDBOX_PERSONAS = ['ADMIN', 'MODERATOR', 'TRADER'] as const;
export type SandboxPersona = (typeof SANDBOX_PERSONAS)[number];

export const MARKET_STATUSES = [
  'OPEN',
  'CLOSED',
  'PROPOSED_RESOLUTION',
  'DISPUTED',
  'SETTLED',
  'VOIDED',
] as const;
export type MarketStatus = (typeof MARKET_STATUSES)[number];

export const MARKET_OUTCOMES = ['YES', 'NO', 'VOID'] as const;
export type MarketOutcome = (typeof MARKET_OUTCOMES)[number];

export const ORDER_SIDES = ['BUY', 'SELL'] as const;
export type OrderSide = (typeof ORDER_SIDES)[number];

export const ORDER_OUTCOMES = ['YES', 'NO'] as const;
export type OrderOutcome = (typeof ORDER_OUTCOMES)[number];

export const ORDER_TYPES = ['LIMIT', 'MARKET'] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

export const ORDER_STATUSES = [
  'OPEN',
  'PARTIALLY_FILLED',
  'FILLED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CANONICAL_SIDES = ['BID', 'ASK'] as const;
export type CanonicalSide = (typeof CANONICAL_SIDES)[number];

export const TRADE_TYPES = [
  'TRANSFER_YES',
  'TRANSFER_NO',
  'MINT',
  'MERGE',
] as const;
export type TradeType = (typeof TRADE_TYPES)[number];

export const LEDGER_ACCOUNT_TYPES = [
  'TREASURY_ISSUANCE',
  'USER_AVAILABLE',
  'USER_HOLD',
  'MARKET_ESCROW',
] as const;
export type LedgerAccountType = (typeof LEDGER_ACCOUNT_TYPES)[number];

export const LEDGER_TX_TYPES = [
  'SIGNUP_GRANT',
  'ORDER_HOLD',
  'ORDER_RELEASE',
  'TRADE_TRANSFER',
  'TRADE_MINT',
  'TRADE_MERGE',
  'MARKET_SETTLEMENT',
  'MARKET_VOID_REFUND',
] as const;
export type LedgerTxType = (typeof LEDGER_TX_TYPES)[number];

export const LEDGER_REFERENCE_TYPES = [
  'USER',
  'ORDER',
  'TRADE',
  'MARKET',
] as const;
export type LedgerReferenceType = (typeof LEDGER_REFERENCE_TYPES)[number];

export const DISPUTE_STATUSES = ['OPEN', 'UPHELD', 'REJECTED'] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];

export const MARKET_CATEGORIES = [
  'Technology',
  'Economics',
  'Science & Space',
  'Politics & Policy',
  'Open Source',
  'Finance',
  'Other',
] as const;
export type MarketCategory = (typeof MARKET_CATEGORIES)[number];
