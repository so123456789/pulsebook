-- PulseBook Initial Schema & Double-Entry Ledger Invariants

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('TRADER', 'MODERATOR', 'ADMIN')),
  is_sandbox BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS markets (
  id UUID PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  creator_id UUID NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED', 'PROPOSED_RESOLUTION', 'DISPUTED', 'SETTLED', 'VOIDED')),
  proposed_outcome TEXT NULL CHECK (proposed_outcome IN ('YES', 'NO', 'VOID')),
  resolved_outcome TEXT NULL CHECK (resolved_outcome IN ('YES', 'NO', 'VOID')),
  resolution_notes TEXT NULL,
  resolution_evidence_url TEXT NULL,
  proposed_by UUID NULL REFERENCES users(id),
  proposed_at TIMESTAMPTZ NULL,
  dispute_deadline TIMESTAMPTZ NULL,
  resolved_by UUID NULL REFERENCES users(id),
  resolved_at TIMESTAMPTZ NULL,
  closes_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_markets_status_closes_at ON markets (status, closes_at);
CREATE INDEX IF NOT EXISTS idx_markets_category ON markets (category);

CREATE TABLE IF NOT EXISTS ledger_accounts (
  id UUID PRIMARY KEY,
  account_type TEXT NOT NULL CHECK (account_type IN ('TREASURY_ISSUANCE', 'USER_AVAILABLE', 'USER_HOLD', 'MARKET_ESCROW')),
  user_id UUID NULL REFERENCES users(id),
  market_id UUID NULL REFERENCES markets(id),
  balance BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_ledger_account_non_negative CHECK (account_type = 'TREASURY_ISSUANCE' OR balance >= 0),
  CONSTRAINT chk_ledger_account_owner_shape CHECK (
    (account_type = 'TREASURY_ISSUANCE' AND user_id IS NULL AND market_id IS NULL) OR
    (account_type IN ('USER_AVAILABLE', 'USER_HOLD') AND user_id IS NOT NULL AND market_id IS NULL) OR
    (account_type = 'MARKET_ESCROW' AND user_id IS NULL AND market_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_ledger_account
  ON ledger_accounts (account_type, user_id)
  WHERE user_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_market_escrow_account
  ON ledger_accounts (account_type, market_id)
  WHERE market_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_treasury_account
  ON ledger_accounts (account_type)
  WHERE account_type = 'TREASURY_ISSUANCE';

CREATE TABLE IF NOT EXISTS ledger_transactions (
  id UUID PRIMARY KEY,
  tx_type TEXT NOT NULL CHECK (
    tx_type IN (
      'SIGNUP_GRANT',
      'ORDER_HOLD',
      'ORDER_RELEASE',
      'TRADE_TRANSFER',
      'TRADE_MINT',
      'TRADE_MERGE',
      'MARKET_SETTLEMENT',
      'MARKET_VOID_REFUND'
    )
  ),
  reference_type TEXT NOT NULL CHECK (reference_type IN ('USER', 'ORDER', 'TRADE', 'MARKET')),
  reference_id UUID NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_transactions_ref ON ledger_transactions (reference_type, reference_id);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id UUID PRIMARY KEY,
  transaction_id UUID NOT NULL REFERENCES ledger_transactions(id),
  account_id UUID NOT NULL REFERENCES ledger_accounts(id),
  amount BIGINT NOT NULL CHECK (amount <> 0),
  balance_after BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_tx_id ON ledger_entries (transaction_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_account_created ON ledger_entries (account_id, created_at DESC);

CREATE OR REPLACE FUNCTION check_balanced_ledger_tx()
RETURNS TRIGGER AS $$
DECLARE
  v_sum BIGINT;
  v_count BIGINT;
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT COALESCE(SUM(amount), 0), COUNT(*)
    INTO v_sum, v_count
    FROM ledger_entries
    WHERE transaction_id = NEW.transaction_id;

    IF v_count > 0 AND v_sum <> 0 THEN
      RAISE EXCEPTION 'Unbalanced ledger transaction %: sum(amount) = %', NEW.transaction_id, v_sum
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    IF TG_OP = 'DELETE' OR OLD.transaction_id <> NEW.transaction_id THEN
      SELECT COALESCE(SUM(amount), 0), COUNT(*)
      INTO v_sum, v_count
      FROM ledger_entries
      WHERE transaction_id = OLD.transaction_id;

      IF v_count > 0 AND v_sum <> 0 THEN
        RAISE EXCEPTION 'Unbalanced ledger transaction % after modification: sum(amount) = %', OLD.transaction_id, v_sum
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS enforce_balanced_ledger_tx ON ledger_entries;
CREATE CONSTRAINT TRIGGER enforce_balanced_ledger_tx
AFTER INSERT OR UPDATE OR DELETE ON ledger_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION check_balanced_ledger_tx();

CREATE TABLE IF NOT EXISTS market_positions (
  market_id UUID NOT NULL REFERENCES markets(id),
  user_id UUID NOT NULL REFERENCES users(id),
  yes_shares BIGINT NOT NULL DEFAULT 0 CHECK (yes_shares >= 0),
  held_yes_shares BIGINT NOT NULL DEFAULT 0 CHECK (held_yes_shares >= 0),
  no_shares BIGINT NOT NULL DEFAULT 0 CHECK (no_shares >= 0),
  held_no_shares BIGINT NOT NULL DEFAULT 0 CHECK (held_no_shares >= 0),
  PRIMARY KEY (market_id, user_id)
);

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY,
  market_id UUID NOT NULL REFERENCES markets(id),
  user_id UUID NOT NULL REFERENCES users(id),
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  outcome TEXT NOT NULL CHECK (outcome IN ('YES', 'NO')),
  order_type TEXT NOT NULL CHECK (order_type IN ('LIMIT', 'MARKET')),
  price_cents INT NULL CHECK (price_cents IS NULL OR (price_cents BETWEEN 1 AND 99)),
  canonical_side TEXT NOT NULL CHECK (canonical_side IN ('BID', 'ASK')),
  canonical_price INT NULL CHECK (canonical_price IS NULL OR (canonical_price BETWEEN 1 AND 99)),
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  filled_quantity BIGINT NOT NULL DEFAULT 0 CHECK (filled_quantity >= 0),
  remaining_quantity BIGINT NOT NULL CHECK (remaining_quantity >= 0),
  held_cents BIGINT NOT NULL DEFAULT 0 CHECK (held_cents >= 0),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED')),
  cancel_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_orders_remaining_status CHECK (
    (status IN ('OPEN', 'PARTIALLY_FILLED') AND remaining_quantity > 0) OR
    (status IN ('FILLED', 'CANCELLED') AND remaining_quantity = 0)
  ),
  CONSTRAINT chk_orders_qty_sum CHECK (filled_quantity + remaining_quantity <= quantity),
  CONSTRAINT chk_orders_type_price CHECK (
    (order_type = 'LIMIT' AND price_cents IS NOT NULL AND canonical_price IS NOT NULL) OR
    (order_type = 'MARKET' AND price_cents IS NULL AND canonical_price IS NULL AND held_cents = 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_orders_book_bids
  ON orders (market_id, canonical_price DESC, created_at ASC, id ASC)
  WHERE canonical_side = 'BID' AND status IN ('OPEN', 'PARTIALLY_FILLED');

CREATE INDEX IF NOT EXISTS idx_orders_book_asks
  ON orders (market_id, canonical_price ASC, created_at ASC, id ASC)
  WHERE canonical_side = 'ASK' AND status IN ('OPEN', 'PARTIALLY_FILLED');

CREATE INDEX IF NOT EXISTS idx_orders_user_status
  ON orders (user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS trades (
  id UUID PRIMARY KEY,
  market_id UUID NOT NULL REFERENCES markets(id),
  maker_order_id UUID NOT NULL REFERENCES orders(id),
  taker_order_id UUID NOT NULL REFERENCES orders(id),
  maker_user_id UUID NOT NULL REFERENCES users(id),
  taker_user_id UUID NOT NULL REFERENCES users(id),
  trade_type TEXT NOT NULL CHECK (trade_type IN ('TRANSFER_YES', 'TRANSFER_NO', 'MINT', 'MERGE')),
  canonical_price INT NOT NULL CHECK (canonical_price BETWEEN 1 AND 99),
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  ledger_transaction_id UUID NOT NULL REFERENCES ledger_transactions(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trades_market_created ON trades (market_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_maker_created ON trades (maker_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_taker_created ON trades (taker_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS market_disputes (
  id UUID PRIMARY KEY,
  market_id UUID NOT NULL REFERENCES markets(id),
  disputer_id UUID NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  evidence_url TEXT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'UPHELD', 'REJECTED')),
  reviewer_id UUID NULL REFERENCES users(id),
  resolution_comment TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_open_dispute_per_user
  ON market_disputes (market_id, disputer_id)
  WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY,
  actor_id UUID NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id UUID NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
