-- Prompt B1 (2026-12-07). Applied by hand to existing databases; docs/schema.sql already
-- contains these changes for new databases (npm run db:test:setup).
--
--   1. payments: statuses 'cancelled' (payer cancelled at the provider) and 'expired' (left
--      pending past expires_at), and payments.expires_at.
--   2. idempotency_keys: Idempotency-Key replay store for non-payment client endpoints.
--
-- Additive only: no column is dropped or renamed. Safe to run twice.

BEGIN;

ALTER TABLE payments DROP CONSTRAINT IF EXISTS ck_payments_status;
ALTER TABLE payments ADD CONSTRAINT ck_payments_status
  CHECK (status IN ('initiated', 'pending', 'confirmed', 'failed', 'rejected', 'refunded', 'cancelled', 'expired'));
ALTER TABLE payments ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  scope varchar(120) NOT NULL,
  key_hash varchar(64) NOT NULL,
  request_hash varchar(64) NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'pending',
  CONSTRAINT ck_idempotency_keys_status CHECK (status IN ('pending', 'completed')),
  response_status smallint,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT uq_idempotency_keys_user_id_scope_key_hash UNIQUE (user_id, scope, key_hash)
);
CREATE INDEX IF NOT EXISTS ix_idempotency_keys_expires_at ON idempotency_keys (expires_at);
CREATE INDEX IF NOT EXISTS ix_payments_status_expires_at ON payments (status, expires_at);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_idempotency_keys_user_id') THEN
    ALTER TABLE idempotency_keys ADD CONSTRAINT fk_idempotency_keys_user_id
      FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
  END IF;
END $$;

COMMIT;
