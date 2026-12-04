-- GeoPass: tarifas por estação e débito idempotente por passagem.
ALTER TABLE stations
  ADD COLUMN IF NOT EXISTS fare_cents BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS currency_code CHAR(3) NOT NULL DEFAULT 'BRL';

ALTER TABLE authorization_events
  ADD COLUMN IF NOT EXISTS event_id UUID,
  ADD COLUMN IF NOT EXISTS fare_cents BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS balance_after_cents BIGINT;

UPDATE authorization_events SET event_id = gen_random_uuid() WHERE event_id IS NULL;
ALTER TABLE authorization_events ALTER COLUMN event_id SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_authorization_events_event_id
  ON authorization_events(event_id);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id),
  station_id TEXT REFERENCES stations(id),
  event_id UUID UNIQUE,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('PASSAGE_DEBIT','ADMIN_CREDIT','PAYMENT_CREDIT','REFUND')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents <> 0),
  balance_after_cents BIGINT NOT NULL CHECK (balance_after_cents >= 0),
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_created
  ON wallet_transactions(user_id, created_at DESC);
