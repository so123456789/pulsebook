import {
  MAX_ORDER_QTY,
  MAX_PRICE_CENTS,
  MIN_PRICE_CENTS,
  SIGNUP_GRANT_CENTS,
  VC_CENTS,
  VOID_SETTLEMENT_CENTS,
  type CanonicalSide,
  type MarketOutcome,
  type MarketStatus,
  type OrderOutcome,
  type OrderSide,
  type OrderType,
} from './constants.js';

export function assertPositiveSafeInt(
  value: number,
  label: string,
  maxValue?: number,
): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive safe integer, got ${value}`);
  }
  if (maxValue !== undefined && value > maxValue) {
    throw new RangeError(`${label} must be <= ${maxValue}, got ${value}`);
  }
  return value;
}

export function assertNonNegativeSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer, got ${value}`);
  }
  return value;
}

export function assertValidPriceCents(priceCents: number): number {
  if (
    !Number.isSafeInteger(priceCents) ||
    priceCents < MIN_PRICE_CENTS ||
    priceCents > MAX_PRICE_CENTS
  ) {
    throw new RangeError(
      `priceCents must be an integer between ${MIN_PRICE_CENTS} and ${MAX_PRICE_CENTS}, got ${priceCents}`,
    );
  }
  return priceCents;
}

export function toCanonicalOrder(
  side: OrderSide,
  outcome: OrderOutcome,
  priceCents: number | null,
): { canonicalSide: CanonicalSide; canonicalPrice: number | null } {
  const canonicalSide: CanonicalSide =
    (side === 'BUY' && outcome === 'YES') || (side === 'SELL' && outcome === 'NO')
      ? 'BID'
      : 'ASK';

  if (priceCents === null) {
    return { canonicalSide, canonicalPrice: null };
  }

  assertValidPriceCents(priceCents);
  const canonicalPrice = outcome === 'YES' ? priceCents : VC_CENTS - priceCents;

  return { canonicalSide, canonicalPrice };
}

export function fromCanonicalPrice(
  outcome: OrderOutcome,
  canonicalPrice: number,
): number {
  assertValidPriceCents(canonicalPrice);
  return outcome === 'YES' ? canonicalPrice : VC_CENTS - canonicalPrice;
}

export function computeTakerExecPriceCents(
  takerOutcome: OrderOutcome,
  makerCanonicalPrice: number,
): number {
  return fromCanonicalPrice(takerOutcome, makerCanonicalPrice);
}

export function computeOrderHoldCents(
  side: OrderSide,
  orderType: OrderType,
  priceCents: number | null,
  quantity: number,
): number {
  assertPositiveSafeInt(quantity, 'quantity', MAX_ORDER_QTY);
  if (orderType === 'MARKET' || side === 'SELL') {
    return 0;
  }
  if (priceCents === null) {
    throw new RangeError('LIMIT BUY order requires priceCents');
  }
  assertValidPriceCents(priceCents);
  const holdCents = priceCents * quantity;
  if (!Number.isSafeInteger(holdCents)) {
    throw new RangeError('Order hold overflows safe integer range');
  }
  return holdCents;
}

export function computeMarketOrderAffordableQty(
  availableCents: number,
  execPriceCents: number,
): number {
  assertNonNegativeSafeInt(availableCents, 'availableCents');
  assertValidPriceCents(execPriceCents);
  const remainder = availableCents % execPriceCents;
  return (availableCents - remainder) / execPriceCents;
}

export function computeMarkPriceCents(params: {
  status: MarketStatus;
  resolvedOutcome: MarketOutcome | null;
  lastTradeCanonicalPrice: number | null;
  bestBidCents: number | null;
  bestAskCents: number | null;
}): number {
  if (params.status === 'SETTLED') {
    return params.resolvedOutcome === 'YES' ? VC_CENTS : 0;
  }
  if (params.status === 'VOIDED') {
    return VOID_SETTLEMENT_CENTS;
  }
  if (params.lastTradeCanonicalPrice !== null) {
    return assertValidPriceCents(params.lastTradeCanonicalPrice);
  }
  if (params.bestBidCents !== null && params.bestAskCents !== null) {
    assertValidPriceCents(params.bestBidCents);
    assertValidPriceCents(params.bestAskCents);
    const sum = params.bestBidCents + params.bestAskCents;
    // Exact half-up integer division matching Math.round((bestBid + bestAsk) / 2)
    return (sum + (sum % 2)) / 2;
  }
  if (params.bestBidCents !== null) {
    return assertValidPriceCents(params.bestBidCents);
  }
  if (params.bestAskCents !== null) {
    return assertValidPriceCents(params.bestAskCents);
  }
  return VOID_SETTLEMENT_CENTS;
}

export function computeNoMarkPriceCents(yesMarkCents: number): number {
  if (!Number.isSafeInteger(yesMarkCents) || yesMarkCents < 0 || yesMarkCents > VC_CENTS) {
    throw new RangeError(`yesMarkCents must be in 0..${VC_CENTS}, got ${yesMarkCents}`);
  }
  return VC_CENTS - yesMarkCents;
}

export function computePositionValueCents(
  position: {
    yesShares: number;
    heldYesShares: number;
    noShares: number;
    heldNoShares: number;
  },
  yesMarkCents: number,
): number {
  const noMarkCents = computeNoMarkPriceCents(yesMarkCents);
  const totalYes =
    assertNonNegativeSafeInt(position.yesShares, 'yesShares') +
    assertNonNegativeSafeInt(position.heldYesShares, 'heldYesShares');
  const totalNo =
    assertNonNegativeSafeInt(position.noShares, 'noShares') +
    assertNonNegativeSafeInt(position.heldNoShares, 'heldNoShares');
  return totalYes * yesMarkCents + totalNo * noMarkCents;
}

export function computeNetEquityCents(
  availableBalanceCents: number,
  heldBalanceCents: number,
  markToMarketPositionsCents: number,
): number {
  return (
    assertNonNegativeSafeInt(availableBalanceCents, 'availableBalanceCents') +
    assertNonNegativeSafeInt(heldBalanceCents, 'heldBalanceCents') +
    assertNonNegativeSafeInt(markToMarketPositionsCents, 'markToMarketPositionsCents')
  );
}

export function computeNetPnlCents(
  netEquityCents: number,
  totalSignupGrantsCents: number = SIGNUP_GRANT_CENTS,
): number {
  if (!Number.isSafeInteger(netEquityCents)) {
    throw new RangeError('netEquityCents must be a safe integer');
  }
  if (!Number.isSafeInteger(totalSignupGrantsCents)) {
    throw new RangeError('totalSignupGrantsCents must be a safe integer');
  }
  return netEquityCents - totalSignupGrantsCents;
}

export function formatVC(
  cents: number,
  options: { showSign?: boolean; includeUnit?: boolean } = {},
): string {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`cents must be a safe integer, got ${cents}`);
  }
  const { showSign = false, includeUnit = true } = options;
  const isNegative = cents < 0;
  const absCents = isNegative ? -cents : cents;
  const frac = absCents % VC_CENTS;
  const whole = (absCents - frac) / VC_CENTS;

  const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fracFormatted = frac.toString().padStart(2, '0');
  const signPrefix = isNegative ? '-' : showSign && cents > 0 ? '+' : '';
  const unitSuffix = includeUnit ? ' VC' : '';

  return `${signPrefix}${wholeFormatted}.${fracFormatted}${unitSuffix}`;
}
