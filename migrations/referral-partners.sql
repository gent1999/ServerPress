-- Referral partners + commission tracking for the PluggPress finance hub (ppdb).
-- ADDITIVE ONLY: three new tables, no change to any existing table or row.
-- Idempotent: safe to run twice. The API runs the same DDL on first use
-- (routes/finance.js ensureFinanceTables -> utils/financeReferrals.js REFERRAL_DDL).
-- Generated from utils/financeReferrals.js; regenerate rather than hand-edit.
--
-- Rollback (only if no commission/payout history needs keeping):
--   BEGIN;
--   DELETE FROM finance_expenses WHERE id IN (SELECT expense_id FROM finance_referral_payouts WHERE expense_id IS NOT NULL);
--   DROP TABLE finance_referral_commissions, finance_referral_payouts, finance_referral_partners;
--   COMMIT;
BEGIN;
CREATE TABLE IF NOT EXISTS finance_referral_partners (
  id              SERIAL PRIMARY KEY,
  name            VARCHAR(120) NOT NULL,
  contact_name    VARCHAR(120),
  commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (commission_rate >= 0 AND commission_rate <= 100),
  min_payout      NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (min_payout >= 0),
  payment_method  VARCHAR(60),
  status          VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  notes           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS finance_referral_partners_name_uq ON finance_referral_partners (lower(name));

CREATE TABLE IF NOT EXISTS finance_referral_payouts (
  id             SERIAL PRIMARY KEY,
  partner_id     INTEGER NOT NULL REFERENCES finance_referral_partners(id) ON DELETE RESTRICT,
  amount         NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  date           DATE NOT NULL DEFAULT CURRENT_DATE,
  payment_method VARCHAR(60),
  notes          TEXT,
  expense_id     INTEGER UNIQUE REFERENCES finance_expenses(id) ON DELETE RESTRICT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS finance_referral_payouts_partner_idx ON finance_referral_payouts (partner_id);

CREATE TABLE IF NOT EXISTS finance_referral_commissions (
  id                SERIAL PRIMARY KEY,
  partner_id        INTEGER NOT NULL REFERENCES finance_referral_partners(id) ON DELETE RESTRICT,
  entry_id          INTEGER REFERENCES finance_entries(id) ON DELETE SET NULL,
  entry_business    VARCHAR(30) NOT NULL,
  entry_date        DATE NOT NULL,
  entry_label       TEXT,
  gross_amount      NUMERIC(10,2) NOT NULL CHECK (gross_amount >= 0),
  commission_rate   NUMERIC(5,2) NOT NULL CHECK (commission_rate >= 0 AND commission_rate <= 100),
  calculated_amount NUMERIC(10,2) NOT NULL CHECK (calculated_amount >= 0),
  amount            NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
  manual_override   BOOLEAN NOT NULL DEFAULT false,
  status            VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled', 'void')),
  void_reason       VARCHAR(30),
  review_note       TEXT,
  review_ack        TEXT,
  payout_id         INTEGER REFERENCES finance_referral_payouts(id) ON DELETE RESTRICT,
  notes             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT finance_referral_commissions_settled_ck CHECK ((status = 'settled') = (payout_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS finance_referral_commissions_partner_idx ON finance_referral_commissions (partner_id, status);
-- At most one live (pending or settled) commission per income entry.
CREATE UNIQUE INDEX IF NOT EXISTS finance_referral_commissions_entry_uq
  ON finance_referral_commissions (entry_id) WHERE status <> 'void' AND entry_id IS NOT NULL;

-- First partner (Countdown Entertainment, 5% of gross, $1.00 minimum, Zelle).
INSERT INTO finance_referral_partners (name, contact_name, commission_rate, min_payout, payment_method)
SELECT 'Countdown Entertainment', 'James Citkovic', 5, 1, 'Zelle'
WHERE NOT EXISTS (SELECT 1 FROM finance_referral_partners WHERE lower(name) = lower('Countdown Entertainment'));
COMMIT;
