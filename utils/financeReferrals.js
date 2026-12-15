// Referral partners + commissions for the PluggPress finance hub.
//
// A referral partner (e.g. Countdown Entertainment) earns a percentage of the
// GROSS of the income they referred (before Stripe/Fiverr fees). This is money
// PluggPress OWES -- the mirror image of the "waiting for payout" source tracker.
//
// Model (all additive; no existing column changes):
//   finance_referral_partners     one row per partner; rate / minimum payout / method
//   finance_referral_commissions  one row per attributed income entry. The gross,
//                                 rate and amount are SNAPSHOTS: changing a
//                                 partner's rate later never touches old rows.
//                                 status: pending -> settled (by a payout) | void
//   finance_referral_payouts      a manual payout record. Recording one creates ONE
//                                 linked finance_expenses row (category
//                                 'commission') and settles every pending
//                                 commission of that partner, in one transaction.
//
// Profit: the payout expense is a normal operating expense. Commissions still
// pending are NOT an expense yet; they are subtracted only in "adjusted profit".
// Once paid, they move from "pending" into the expense -> never counted twice.
//
// Commissions point at finance_entries by id, so they also work for income
// copied in from Cry808/ArtistHeat/2koveralls (those rows are rewritten by the
// sync, but keep their id). reconcileReferrals() keeps commissions in line with
// their income after any edit, refund (payment_status 'cancelled'), deletion or
// sync. Settled commissions are never changed: they get a review note instead.

export const PARTNER_STATUS = ['active', 'inactive'];
export const COMMISSION_STATUS = ['pending', 'settled', 'void'];
export const COMMISSION_CATEGORY = 'commission';

export const REFERRAL_DDL = `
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
`;

// The first partner, added only when the partners table is first created.
export const SEED_PARTNERS = [
  { name: 'Countdown Entertainment', contact_name: 'James Citkovic', commission_rate: 5, min_payout: 1, payment_method: 'Zelle' },
];

const LABEL_SQL = `NULLIF(concat_ws(' · ', NULLIF(e.title, ''), NULLIF(e.client_name, '')), '')`;

// What a settled commission's income looks like now: 'deleted', 'cancelled' or
// 'gross:<amount>'. "Mark reviewed" stores it in review_ack, so the same change
// is not flagged again -- only a NEW change to the income is.
export const SETTLED_STATE_SQL = (e = 'e') =>
  `CASE WHEN ${e}.id IS NULL THEN 'deleted' WHEN ${e}.payment_status = 'cancelled' THEN 'cancelled' ELSE 'gross:' || ${e}.gross_amount END`;

/**
 * Brings commissions in line with their income entries. Idempotent; run inside
 * or outside a transaction (takes a transaction-level advisory lock).
 *   pending + income deleted        -> void (entry_deleted)
 *   pending + income cancelled      -> void (refunded)
 *   void (refunded) + income back   -> pending again (if nothing else claimed it)
 *   pending + gross changed         -> gross/calculated updated; amount follows
 *                                      unless it was adjusted by hand (then flagged)
 *   settled + any of the above      -> unchanged, review note added (once per
 *                                      change; "Mark reviewed" acknowledges it)
 */
export async function reconcileReferrals(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('pluggpress_referrals'))");
  const r = [];
  r.push(await client.query(`
    UPDATE finance_referral_commissions SET status = 'void', void_reason = 'entry_deleted', updated_at = now()
    WHERE status = 'pending' AND entry_id IS NULL`));
  r.push(await client.query(`
    UPDATE finance_referral_commissions c SET status = 'void', void_reason = 'refunded', updated_at = now()
    FROM finance_entries e
    WHERE c.status = 'pending' AND e.id = c.entry_id AND e.payment_status = 'cancelled'`));
  r.push(await client.query(`
    UPDATE finance_referral_commissions c SET status = 'pending', void_reason = NULL, updated_at = now()
    FROM finance_entries e
    WHERE c.status = 'void' AND c.void_reason = 'refunded' AND e.id = c.entry_id AND e.payment_status <> 'cancelled'
      AND NOT EXISTS (SELECT 1 FROM finance_referral_commissions o WHERE o.entry_id = c.entry_id AND o.status <> 'void')
      AND c.id = (SELECT max(v.id) FROM finance_referral_commissions v WHERE v.entry_id = c.entry_id AND v.void_reason = 'refunded')`));
  r.push(await client.query(`
    UPDATE finance_referral_commissions c SET
      gross_amount = e.gross_amount,
      calculated_amount = ROUND(e.gross_amount * c.commission_rate / 100, 2),
      amount = CASE WHEN c.manual_override THEN LEAST(c.amount, e.gross_amount) ELSE ROUND(e.gross_amount * c.commission_rate / 100, 2) END,
      review_note = CASE WHEN c.manual_override AND e.gross_amount IS DISTINCT FROM c.gross_amount
        THEN 'The income amount changed after this commission was adjusted by hand. Check the amount.' ELSE c.review_note END,
      entry_date = e.date, entry_business = e.business, entry_label = ${LABEL_SQL}, updated_at = now()
    FROM finance_entries e
    WHERE c.status = 'pending' AND e.id = c.entry_id
      AND (c.gross_amount, c.entry_date, c.entry_business, c.entry_label)
          IS DISTINCT FROM (e.gross_amount, e.date, e.business, ${LABEL_SQL})`));
  r.push(await client.query(`
    UPDATE finance_referral_commissions c SET updated_at = now(), review_note =
      CASE WHEN s.entry_gone THEN 'The income for this commission was deleted after it was paid out.'
           WHEN s.payment_status = 'cancelled' THEN 'The income for this commission was refunded or cancelled after it was paid out.'
           ELSE 'The income amount changed after this commission was paid out (gross was $' || c.gross_amount || ', now $' || s.gross_now || ').' END
    FROM (SELECT c2.id, (e.id IS NULL) AS entry_gone, e.payment_status, e.gross_amount AS gross_now,
                 ${SETTLED_STATE_SQL('e')} AS state
          FROM finance_referral_commissions c2 LEFT JOIN finance_entries e ON e.id = c2.entry_id
          WHERE c2.status = 'settled' AND c2.review_note IS NULL) s
    WHERE c.id = s.id
      AND (s.entry_gone OR s.payment_status = 'cancelled' OR s.gross_now IS DISTINCT FROM c.gross_amount)
      AND s.state IS DISTINCT FROM c.review_ack`));
  return r.reduce((n, x) => n + x.rowCount, 0);
}

// Partner totals (all money as numbers). `where` filters partners.
export const PARTNER_STATS_SQL = (where = 'TRUE') => `
  SELECT p.id, p.name, p.contact_name, p.commission_rate::float AS commission_rate, p.min_payout::float AS min_payout,
    p.payment_method, p.status, p.notes, p.created_at, p.updated_at,
    COALESCE(SUM(c.amount) FILTER (WHERE c.status = 'pending'), 0)::float AS outstanding,
    COALESCE(SUM(c.amount) FILTER (WHERE c.status <> 'void'), 0)::float AS lifetime_earned,
    COALESCE(SUM(c.gross_amount) FILTER (WHERE c.status <> 'void'), 0)::float AS referred_gross,
    COUNT(c.id) FILTER (WHERE c.status = 'pending')::int AS pending_count,
    COUNT(c.id) FILTER (WHERE c.status <> 'void')::int AS commission_count,
    COUNT(c.id) FILTER (WHERE c.review_note IS NOT NULL AND c.status <> 'void')::int AS review_count,
    (SELECT COALESCE(SUM(x.amount), 0) FROM finance_referral_payouts x WHERE x.partner_id = p.id)::float AS lifetime_paid,
    (SELECT COUNT(*) FROM finance_referral_payouts x WHERE x.partner_id = p.id)::int AS payout_count,
    (SELECT to_char(MAX(x.date), 'YYYY-MM-DD') FROM finance_referral_payouts x WHERE x.partner_id = p.id) AS last_payout_date
  FROM finance_referral_partners p
  LEFT JOIN finance_referral_commissions c ON c.partner_id = p.id
  WHERE ${where}
  GROUP BY p.id
  ORDER BY (p.status <> 'active'), p.name`;

export function partnerView(p) {
  const outstanding = Number(p.outstanding) || 0;
  const min = Number(p.min_payout) || 0;
  return {
    ...p,
    remaining: Math.max(0, Math.round((min - outstanding) * 100) / 100),
    progress: min > 0 ? Math.min(100, Math.round((outstanding / min) * 100)) : (outstanding > 0 ? 100 : 0),
    eligible: outstanding > 0 && outstanding >= min,
  };
}
