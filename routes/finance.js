import express from 'express';
import pool from '../config/db.js';
import auth from '../middleware/auth.js';
import { BUSINESSES, HOME_BUSINESS, createFinanceSync } from '../utils/financeSync.js';
import {
  COMMISSION_CATEGORY, PARTNER_STATUS, PARTNER_STATS_SQL, REFERRAL_DDL, SEED_PARTNERS, SETTLED_STATE_SQL, partnerView, reconcileReferrals,
} from '../utils/financeReferrals.js';

// PluggPress finance hub (admin only): a manual ledger of income, payouts and
// expenses, plus the revenue sources they come from. Same API shape as the
// Cry808 / 2koveralls finance hub (Server808 routes/finance.js), minus `site`:
// this database only holds PluggPress, so every row is PluggPress's.
//
//   GET  /api/finance/summary                 KPIs, payout progress, upcoming renewals
//   GET  /api/finance/monthly-trend?range=    'last12' (default) or a year, e.g. 2026
//   GET  /api/finance/transactions            one ledger over entries/payouts/expenses
//   GET|POST /api/finance/sources, PUT|DELETE /api/finance/sources/:id
//   GET|POST /api/finance/entries, PUT|DELETE /api/finance/entries/:id    (income)
//   GET|POST /api/finance/payouts, DELETE /api/finance/payouts/:id
//   GET|POST /api/finance/expenses, PUT|DELETE /api/finance/expenses/:id
//
//   Referral partners (money PluggPress owes; utils/financeReferrals.js):
//   GET|POST /api/finance/referral-partners, GET|PUT|DELETE /api/finance/referral-partners/:id
//   PUT  /api/finance/entries/:id/referral        attribute any income (also synced copies) to a partner
//   POST /api/finance/referral-partners/:id/payouts   record a manual payout (settles everything owed)
//   DELETE /api/finance/referral-payouts/:id      undo a payout recorded by mistake
//   POST /api/finance/referral-commissions/:id/reviewed   clear a review note
//
//   GET  /api/finance/links                   linked hubs (Cry808, ArtistHeat, 2koveralls) + last sync
//   POST /api/finance/sync                    sync linked hubs now
//
// Tables are created on first use (like blog_posts). Starter sources are added
// only when the sources table is first created, so deleting them is permanent.
//
// PluggPress is the parent business: rows from linked hubs (Cry808, ArtistHeat, 2koveralls) are copied
// in by utils/financeSync.js with `business` = 'cry808' / 'artistheat'. They count
// in every total, can be filtered with ?business=pluggpress|cry808|artistheat|2koveralls, and are read-only
// here (409) -- they are changed on the site they came from.

const router = express.Router();
router.use(auth);

export const SOURCE_TYPES = ['product_sale', 'guest_post', 'ad_network', 'manual', 'other'];
export const FEE_TYPES = ['none', 'percentage', 'fixed'];
export const SOURCE_STATUS = ['active', 'pending', 'inactive'];
export const PAYMENT_STATUS = ['pending', 'paid', 'cancelled'];
export const PAYOUT_STATUS = ['not_ready', 'ready_for_payout', 'paid_out'];
export const EXPENSE_PAYMENT = ['paid', 'pending'];
// 'acquisition' = buying a site/brand: counts in lifetime totals but is kept
// apart from operating expenses (KPIs, "this month", the monthly chart).
// 'commission' = a referral partner payout; only created by recording a payout.
export const CATEGORIES = ['domain', 'hosting', 'software', 'ads', 'other', 'acquisition', COMMISSION_CATEGORY];
export const ACQUISITION = 'acquisition';
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
export const CYCLES = ['one_time', 'monthly', 'yearly'];

let tablesReady = false;
export async function ensureFinanceTables(db = pool) {
  if (tablesReady || !db) return;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Serialise first-run creation across concurrent requests.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('pluggpress_finance_schema'))");
    const existed = (await client.query("SELECT to_regclass('finance_sources') IS NOT NULL AS e")).rows[0].e;
    await client.query(`
      CREATE TABLE IF NOT EXISTS finance_sources (
        id               SERIAL PRIMARY KEY,
        name             VARCHAR(100) NOT NULL,
        type             VARCHAR(30)  NOT NULL DEFAULT 'manual',
        default_gross    NUMERIC(10,2) NOT NULL DEFAULT 0,
        fee_type         VARCHAR(20)  NOT NULL DEFAULT 'none',
        fee_value        NUMERIC(10,2) NOT NULL DEFAULT 0,
        payout_threshold NUMERIC(10,2) NOT NULL DEFAULT 0,
        status           VARCHAR(20)  NOT NULL DEFAULT 'active',
        notes            TEXT,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS finance_entries (
        id             SERIAL PRIMARY KEY,
        date           DATE NOT NULL DEFAULT CURRENT_DATE,
        source_id      INTEGER REFERENCES finance_sources(id) ON DELETE SET NULL,
        title          TEXT,
        url            TEXT,
        client_name    TEXT,
        gross_amount   NUMERIC(10,2) NOT NULL DEFAULT 0,
        fee_amount     NUMERIC(10,2) NOT NULL DEFAULT 0,
        net_amount     NUMERIC(10,2) NOT NULL DEFAULT 0,
        payment_status VARCHAR(20) NOT NULL DEFAULT 'pending',
        payout_status  VARCHAR(30) NOT NULL DEFAULT 'not_ready',
        notes          TEXT,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS finance_payouts (
        id         SERIAL PRIMARY KEY,
        source_id  INTEGER REFERENCES finance_sources(id) ON DELETE SET NULL,
        amount     NUMERIC(10,2) NOT NULL,
        date       DATE NOT NULL DEFAULT CURRENT_DATE,
        notes      TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS finance_expenses (
        id             SERIAL PRIMARY KEY,
        name           VARCHAR(200) NOT NULL,
        category       VARCHAR(30) NOT NULL DEFAULT 'other',
        amount         NUMERIC(10,2) NOT NULL DEFAULT 0,
        billing_cycle  VARCHAR(20) NOT NULL DEFAULT 'one_time',
        vendor         TEXT,
        date           DATE NOT NULL DEFAULT CURRENT_DATE,
        renewal_date   DATE,
        payment_status VARCHAR(20) NOT NULL DEFAULT 'paid',
        notes          TEXT,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS finance_entries_date_idx ON finance_entries (date);
      CREATE INDEX IF NOT EXISTS finance_entries_source_idx ON finance_entries (source_id);
      CREATE INDEX IF NOT EXISTS finance_expenses_date_idx ON finance_expenses (date);
    `);
    // Linked businesses (utils/financeSync.js): `business` says whose row it is
    // ('pluggpress' = entered here; 'cry808' = copied from the Cry808 hub) and
    // `external_id` is the row's id on that site (NULL for PluggPress's own).
    for (const t of ['finance_sources', 'finance_entries', 'finance_payouts', 'finance_expenses']) {
      await client.query(`
        ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS business VARCHAR(30) NOT NULL DEFAULT '${HOME_BUSINESS}';
        ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS external_id INTEGER;
        CREATE UNIQUE INDEX IF NOT EXISTS ${t}_link_uq ON ${t} (business, external_id) WHERE external_id IS NOT NULL;`);
    }
    // Referral partners (additive tables). The first partner is added once, when the table is created.
    const partnersExisted = (await client.query("SELECT to_regclass('finance_referral_partners') IS NOT NULL AS e")).rows[0].e;
    await client.query(REFERRAL_DDL);
    if (!partnersExisted) {
      for (const sp of SEED_PARTNERS) {
        await client.query(
          `INSERT INTO finance_referral_partners (name, contact_name, commission_rate, min_payout, payment_method)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [sp.name, sp.contact_name, sp.commission_rate, sp.min_payout, sp.payment_method]);
      }
    }
    if (!existed) {
      await client.query(`
        INSERT INTO finance_sources (name, type, fee_type, fee_value, status, notes) VALUES
          ('Fiverr',          'product_sale', 'percentage', 20, 'active', 'Fiverr orders (Fiverr keeps 20%)'),
          ('pluggpress.com',  'product_sale', 'none',       0,  'active', 'Orders through pluggpress.com (Stripe)'),
          ('Direct / Manual', 'manual',       'none',       0,  'active', 'Manual or direct payments')
      `);
    }
    await client.query('COMMIT');
    tablesReady = true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ── Input parsing ─────────────────────────────────────────────────────────────
class InputError extends Error {}
class ConflictError extends Error {}

export const parseId = (v) => (/^\d{1,9}$/.test(String(v)) && Number(v) > 0 ? Number(v) : null);

function money(body, key, { required = false } = {}) {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw new InputError(`${key} is required`);
    return 0;
  }
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || n < 0 || n > 99_999_999) throw new InputError(`${key} must be an amount between 0 and 99,999,999`);
  return Math.round(n * 100) / 100;
}

function text(body, key, max, { required = false } = {}) {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw new InputError(`${key} is required`);
    return null;
  }
  if (typeof v !== 'string') throw new InputError(`${key} must be text`);
  const t = v.trim();
  if (required && !t) throw new InputError(`${key} is required`);
  if (t.length > max) throw new InputError(`${key} is too long (max ${max} characters)`);
  return t || null;
}

function oneOf(body, key, list, fallback) {
  const v = body[key];
  if (v === undefined || v === null || v === '') return fallback;
  if (!list.includes(v)) throw new InputError(`${key} must be one of: ${list.join(', ')}`);
  return v;
}

const isoDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

function date(body, key, { fallbackToday = false } = {}) {
  const v = body[key];
  if (v === undefined || v === null || v === '') return fallbackToday ? new Date().toISOString().slice(0, 10) : null;
  const s = String(v).slice(0, 10);
  if (!isoDate(s)) throw new InputError(`${key} must be a date (YYYY-MM-DD)`);
  return s;
}

function link(body, key) {
  const t = text(body, key, 2000);
  if (!t) return null;
  try {
    const u = new URL(t);
    if (u.protocol === 'https:' || u.protocol === 'http:') return t;
  } catch { /* fall through */ }
  throw new InputError(`${key} must be an http(s) link`);
}

function optionalSourceId(body, { required = false } = {}) {
  const v = body.source_id;
  if (v === undefined || v === null || v === '') {
    if (required) throw new InputError('source_id is required');
    return null;
  }
  const id = parseId(v);
  if (!id) throw new InputError('source_id is not valid');
  return id;
}

export function parseSource(body = {}) {
  return {
    name: text(body, 'name', 100, { required: true }),
    type: oneOf(body, 'type', SOURCE_TYPES, 'manual'),
    default_gross: money(body, 'default_gross'),
    fee_type: oneOf(body, 'fee_type', FEE_TYPES, 'none'),
    fee_value: money(body, 'fee_value'),
    payout_threshold: money(body, 'payout_threshold'),
    status: oneOf(body, 'status', SOURCE_STATUS, 'active'),
    notes: text(body, 'notes', 2000),
  };
}

export function parseEntry(body = {}) {
  const d = {
    date: date(body, 'date', { fallbackToday: true }),
    source_id: optionalSourceId(body),
    title: text(body, 'title', 300),
    url: link(body, 'url'),
    client_name: text(body, 'client_name', 200),
    gross_amount: money(body, 'gross_amount'),
    fee_amount: money(body, 'fee_amount'),
    net_amount: money(body, 'net_amount'),
    payment_status: oneOf(body, 'payment_status', PAYMENT_STATUS, 'pending'),
    payout_status: oneOf(body, 'payout_status', PAYOUT_STATUS, 'not_ready'),
    notes: text(body, 'notes', 2000),
  };
  // Net left blank = gross minus fee.
  if ((body.net_amount === undefined || body.net_amount === null || body.net_amount === '') && d.gross_amount) {
    d.net_amount = Math.max(0, Math.round((d.gross_amount - d.fee_amount) * 100) / 100);
  }
  return d;
}

export function parsePayout(body = {}) {
  const amount = money(body, 'amount', { required: true });
  if (amount <= 0) throw new InputError('amount must be more than 0');
  return {
    source_id: optionalSourceId(body, { required: true }),
    amount,
    date: date(body, 'date', { fallbackToday: true }),
    notes: text(body, 'notes', 2000),
    mark_entries_paid: body.mark_entries_paid === true,
  };
}

export function parseExpense(body = {}) {
  if (body.category === COMMISSION_CATEGORY) {
    throw new InputError('Commission expenses are created by recording a referral partner payout (Referrals page).');
  }
  return {
    name: text(body, 'name', 200, { required: true }),
    category: oneOf(body, 'category', CATEGORIES, 'other'),
    amount: money(body, 'amount'),
    billing_cycle: oneOf(body, 'billing_cycle', CYCLES, 'one_time'),
    vendor: text(body, 'vendor', 200),
    date: date(body, 'date', { fallbackToday: true }),
    renewal_date: date(body, 'renewal_date'),
    payment_status: oneOf(body, 'payment_status', EXPENSE_PAYMENT, 'paid'),
    notes: text(body, 'notes', 2000),
  };
}

export function parsePartner(body = {}) {
  const rate = money(body, 'commission_rate', { required: true });
  if (rate > 100) throw new InputError('commission_rate must be between 0 and 100');
  return {
    name: text(body, 'name', 120, { required: true }),
    contact_name: text(body, 'contact_name', 120),
    commission_rate: rate,
    min_payout: money(body, 'min_payout'),
    payment_method: text(body, 'payment_method', 60),
    status: oneOf(body, 'status', PARTNER_STATUS, 'active'),
    notes: text(body, 'notes', 2000),
  };
}

// Referral fields on an income form. `given: false` = leave the referral as it is.
// partner_id null = no referral partner. commission_amount blank = calculate it.
export function parseReferral(body = {}) {
  if (!Object.hasOwn(body, 'referral_partner_id')) return { given: false };
  const v = body.referral_partner_id;
  let partnerId = null;
  if (v !== null && v !== undefined && v !== '') {
    partnerId = parseId(v);
    if (!partnerId) throw new InputError('referral_partner_id is not valid');
  }
  const c = body.commission_amount;
  const manual = partnerId && c !== undefined && c !== null && c !== '';
  return {
    given: true,
    partnerId,
    commissionAmount: manual ? money(body, 'commission_amount') : null,
    notes: text(body, 'commission_notes', 2000),
  };
}

export function parseReferralPayout(body = {}) {
  const amount = money(body, 'amount', { required: true });
  if (amount <= 0) throw new InputError('amount must be more than 0');
  return {
    amount,
    date: date(body, 'date', { fallbackToday: true }),
    payment_method: text(body, 'payment_method', 60),
    notes: text(body, 'notes', 2000),
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const num = (v) => parseFloat(v || 0);
const cents = (v) => Math.round(Number(v || 0) * 100);

// Runs fn(client) in one transaction.
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
const reconcile = () => withTx((c) => reconcileReferrals(c));

// Wraps a handler: DB check, table setup, input errors -> 400, everything else
// -> a generic 500 (database messages are logged, never sent to the browser).
const handle = (what, fn) => async (req, res) => {
  if (!pool) return res.status(503).json({ message: 'Finance is not available right now.' });
  try {
    await ensureFinanceTables();
    await fn(req, res);
  } catch (err) {
    if (err instanceof InputError) return res.status(400).json({ message: err.message });
    if (err instanceof ConflictError) return res.status(409).json({ message: err.message });
    if (err.code === '23505') return res.status(409).json({ message: 'That already exists.' });
    if (err.code === '23503') return res.status(400).json({ message: 'That revenue source no longer exists.' });
    console.error(`Finance ${what} error:`, err.message);
    res.status(500).json({ message: 'Server error' });
  }
};

const notFound = (res) => res.status(404).json({ message: 'Not found' });

// Postgres DATE columns come back as text, so a date never shifts with the server's time zone.
const DATE_TEXT = (col, as = col) => `to_char(${col}, 'YYYY-MM-DD') AS ${as}`;

// ?business=pluggpress|cry808 narrows a view; missing or 'all' = everything.
function businessOf(q) {
  const b = q.business;
  if (b === undefined || b === '' || b === 'all') return null;
  if (typeof b !== 'string' || !Object.hasOwn(BUSINESSES, b)) throw new InputError('business is not valid');
  return b;
}

const LINKED_TABLES = new Set(['finance_sources', 'finance_entries', 'finance_payouts', 'finance_expenses']);
// After an UPDATE/DELETE limited to PluggPress's own rows matched nothing:
// 409 if the row exists but was copied from a linked hub, else 404.
async function notFoundOrLinked(res, table, id) {
  if (!LINKED_TABLES.has(table)) return notFound(res);
  const { rows } = await pool.query(`SELECT business FROM ${table} WHERE id = $1`, [id]);
  if (!rows.length) return notFound(res);
  const name = BUSINESSES[rows[0].business] || rows[0].business;
  return res.status(409).json({ message: `This comes from the ${name} finance hub. Change it there and it updates here automatically.` });
}

// New PluggPress income/payouts must use a PluggPress source, not a copied one.
async function assertHomeSource(sourceId) {
  if (!sourceId) return;
  const { rows } = await pool.query('SELECT business FROM finance_sources WHERE id = $1', [sourceId]);
  if (rows.length && rows[0].business !== HOME_BUSINESS) {
    throw new InputError(`That source belongs to ${BUSINESSES[rows[0].business] || rows[0].business}. Pick a PluggPress source.`);
  }
}

// Linked hubs (Cry808, ArtistHeat): background sync + on demand. Started by server.js.
// After a sync changed rows, commissions on synced income are reconciled (refunds, deletes, edits).
export const financeSync = createFinanceSync({ db: pool, prepare: () => ensureFinanceTables(), afterChange: () => reconcile() });

// ── Summary ───────────────────────────────────────────────────────────────────
// Every total includes the linked businesses unless ?business= narrows it.
// `byBusiness` always breaks the whole picture down per business.
const IN_BUSINESS = (col = 'business') => `($1::text IS NULL OR ${col} = $1::text)`;

router.get('/summary', handle('summary', async (req, res) => {
  const biz = businessOf(req.query);
  await reconcile();
  const [revRow, expRow, payoutProg, renewals, perBusiness, partners, owed] = await Promise.all([
    pool.query(`
      SELECT
        COALESCE(SUM(gross_amount),0) AS total_gross,
        COALESCE(SUM(net_amount),0) AS total_net,
        COALESCE(SUM(net_amount) FILTER (WHERE payment_status = 'paid'),0) AS paid_rev,
        COALESCE(SUM(net_amount) FILTER (WHERE payment_status = 'pending'),0) AS pending_rev,
        COALESCE(SUM(net_amount) FILTER (WHERE date >= date_trunc('month', CURRENT_DATE)),0) AS month_rev,
        COALESCE(SUM(net_amount) FILTER (WHERE date >= date_trunc('month', CURRENT_DATE) - interval '1 month'
                                           AND date <  date_trunc('month', CURRENT_DATE)),0) AS last_month_rev
      FROM finance_entries WHERE payment_status <> 'cancelled' AND ${IN_BUSINESS()}`, [biz]),
    pool.query(`
      SELECT
        COALESCE(SUM(amount),0) AS total,
        COALESCE(SUM(amount) FILTER (WHERE category <> '${ACQUISITION}'),0) AS operating,
        COALESCE(SUM(amount) FILTER (WHERE category = '${ACQUISITION}'),0) AS acquisitions,
        COALESCE(SUM(amount) FILTER (WHERE billing_cycle = 'monthly' AND category <> '${ACQUISITION}'),0) AS monthly,
        COALESCE(SUM(amount / 12.0) FILTER (WHERE billing_cycle = 'yearly' AND category <> '${ACQUISITION}'),0) AS yearly_monthly
      FROM finance_expenses WHERE ${IN_BUSINESS()}`, [biz]),
    pool.query(`
      SELECT s.id, s.name, s.business, s.payout_threshold,
        COALESCE(SUM(e.net_amount),0) AS pending_balance
      FROM finance_sources s
      LEFT JOIN finance_entries e
        ON e.source_id = s.id AND e.payout_status = 'not_ready' AND e.payment_status <> 'cancelled'
      WHERE s.payout_threshold > 0 AND ${IN_BUSINESS('s.business')}
      GROUP BY s.id, s.name, s.business, s.payout_threshold
      ORDER BY s.name`, [biz]),
    pool.query(`
      SELECT id, name, business, amount, ${DATE_TEXT('renewal_date', 'renewal_date')},
        (renewal_date - CURRENT_DATE) AS days_until
      FROM finance_expenses
      WHERE renewal_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 90 AND ${IN_BUSINESS()}
      ORDER BY renewal_date ASC
      LIMIT 10`, [biz]),
    pool.query(`
      SELECT business, COALESCE(SUM(net),0) AS net, COALESCE(SUM(spent),0) AS spent, COALESCE(SUM(acquired),0) AS acquired FROM (
        SELECT business, net_amount AS net, 0 AS spent, 0 AS acquired FROM finance_entries WHERE payment_status <> 'cancelled'
        UNION ALL
        SELECT business, 0,
          CASE WHEN category = '${ACQUISITION}' THEN 0 ELSE amount END,
          CASE WHEN category = '${ACQUISITION}' THEN amount ELSE 0 END
        FROM finance_expenses
      ) t GROUP BY business`),
    // Referral partners (money owed). Cards always show the partner's whole picture.
    pool.query(PARTNER_STATS_SQL()),
    // Commissions still owed on this view's income -> "adjusted profit".
    pool.query(`
      SELECT COALESCE(SUM(amount),0) AS owed FROM finance_referral_commissions
      WHERE status = 'pending' AND ${IN_BUSINESS('entry_business')}`, [biz]),
  ]);
  const byBiz = Object.fromEntries(perBusiness.rows.map((r) => [r.business, r]));
  const byBusiness = [...new Set([HOME_BUSINESS, ...financeSync.configured(), ...Object.keys(byBiz)])].map((key) => {
    const net = num(byBiz[key]?.net);
    const spent = num(byBiz[key]?.spent);
    const acquired = num(byBiz[key]?.acquired);
    // expenses = operating only; profit still subtracts acquisitions (lifetime).
    return { business: key, label: BUSINESSES[key] || key, netRevenue: net, expenses: spent, acquisitions: acquired,
             profit: round2(net - spent - acquired) };
  });

  const r = revRow.rows[0];
  const e = expRow.rows[0];
  const totalNet = num(r.total_net);
  const totalExp = num(e.total);
  const monthRev = num(r.month_rev);
  const monthlyExp = num(e.monthly) + num(e.yearly_monthly);

  res.json({
    totalGrossRevenue: num(r.total_gross),
    totalNetRevenue: totalNet,
    paidRevenue: num(r.paid_rev),
    pendingRevenue: num(r.pending_rev),
    // totalExpenses = operating + acquisitions (lifetime); shown split in the hub.
    totalExpenses: totalExp,
    operatingExpenses: num(e.operating),
    acquisitions: num(e.acquisitions),
    lifetimeProfit: round2(totalNet - totalExp),
    currentMonthRevenue: monthRev,
    lastMonthRevenue: num(r.last_month_rev),
    currentMonthProfit: monthRev - monthlyExp,
    monthlyExpenses: monthlyExp,
    business: biz || 'all',
    byBusiness,
    // Pending commissions are not an expense until paid; adjusted profit subtracts them.
    // A recorded payout becomes an expense and leaves "owed" -> never counted twice.
    referralOwed: num(owed.rows[0].owed),
    adjustedProfit: round2(totalNet - totalExp - num(owed.rows[0].owed)),
    referralPartners: partners.rows.map(partnerView),
    payoutProgressBySource: payoutProg.rows.map((p) => {
      const bal = num(p.pending_balance);
      const thr = num(p.payout_threshold);
      return {
        sourceId: p.id,
        sourceName: p.name,
        business: p.business,
        pendingBalance: bal,
        threshold: thr,
        remaining: Math.max(0, thr - bal),
        progress: thr > 0 ? Math.min(100, Math.round((bal / thr) * 100)) : 100,
        ready: bal >= thr,
      };
    }),
    upcomingRenewals: renewals.rows.map((x) => ({
      id: x.id, name: x.name, business: x.business, amount: num(x.amount), renewalDate: x.renewal_date, daysUntil: x.days_until,
    })),
  });
}));

// ── Monthly trend ─────────────────────────────────────────────────────────────
router.get('/monthly-trend', handle('monthly-trend', async (req, res) => {
  const now = new Date();
  const range = String(req.query.range || '');
  const isYear = /^\d{4}$/.test(range) && +range >= 2000 && +range <= 2100;

  const months = isYear
    ? Array.from({ length: 12 }, (_, i) => ({ year: +range, month: i + 1 }))
    : Array.from({ length: 12 }, (_, i) => {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (11 - i), 1));
        return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
      });
  const key = ({ year, month }) => `${year}-${String(month).padStart(2, '0')}`;
  const start = `${key(months[0])}-01`;
  const last = months[months.length - 1];
  const endExclusive = new Date(Date.UTC(last.year, last.month, 1)).toISOString().slice(0, 10);

  const biz = businessOf(req.query);
  const [revByMonth, expByMonth, yearsRow, acqRows] = await Promise.all([
    pool.query(`
      SELECT to_char(date, 'YYYY-MM') AS month, SUM(net_amount)::float AS revenue
      FROM finance_entries
      WHERE payment_status <> 'cancelled' AND date >= $2 AND date < $3 AND ${IN_BUSINESS()}
      GROUP BY 1`, [biz, start, endExclusive]),
    pool.query(`
      SELECT to_char(date, 'YYYY-MM') AS month,
        COALESCE(SUM(amount) FILTER (WHERE category <> '${ACQUISITION}'),0)::float AS expenses,
        COALESCE(SUM(amount) FILTER (WHERE category = '${ACQUISITION}'),0)::float AS acquisitions
      FROM finance_expenses
      WHERE date >= $2 AND date < $3 AND ${IN_BUSINESS()}
      GROUP BY 1`, [biz, start, endExclusive]),
    pool.query(`
      SELECT MIN(y)::int AS min_year FROM (
        SELECT EXTRACT(YEAR FROM date) AS y FROM finance_entries WHERE ${IN_BUSINESS()}
        UNION ALL
        SELECT EXTRACT(YEAR FROM date) AS y FROM finance_expenses WHERE ${IN_BUSINESS()}
      ) years`, [biz]),
    // Each acquisition, for the chart's marker + hover (never part of the Y scale).
    pool.query(`
      SELECT id, business, ${DATE_TEXT('date')}, to_char(date, 'YYYY-MM') AS month, amount::float AS amount, name, vendor
      FROM finance_expenses
      WHERE category = '${ACQUISITION}' AND date >= $2 AND date < $3 AND ${IN_BUSINESS()}
      ORDER BY date, id`, [biz, start, endExclusive]),
  ]);

  const revMap = Object.fromEntries(revByMonth.rows.map((x) => [x.month, num(x.revenue)]));
  const expMap = Object.fromEntries(expByMonth.rows.map((x) => [x.month, num(x.expenses)]));
  const acqMap = Object.fromEntries(expByMonth.rows.map((x) => [x.month, num(x.acquisitions)]));
  const trend = months.map((m) => {
    const k = key(m);
    const revenue = revMap[k] || 0;
    const expenses = expMap[k] || 0;
    const acquisitions = acqMap[k] || 0;
    return {
      month: k,
      label: new Date(Date.UTC(m.year, m.month - 1, 1)).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' }),
      // expenses = operating only; acquisitions are separate (and still in profit).
      year: m.year, revenue, expenses, acquisitions, profit: round2(revenue - expenses - acquisitions),
    };
  });

  const thisYear = now.getUTCFullYear();
  const minYear = Math.min(yearsRow.rows[0]?.min_year || thisYear, thisYear);
  const availableYears = [];
  for (let y = thisYear; y >= minYear; y--) availableYears.push(y);

  const acquisitions = acqRows.rows.map((a) => ({ ...a, amount: num(a.amount) }));
  res.json({ trend, acquisitions, availableYears, range: isYear ? range : 'last12' });
}));

// ── Unified ledger ────────────────────────────────────────────────────────────
const KINDS = ['income', 'expense', 'payout'];
router.get('/transactions', handle('transactions', async (req, res) => {
  const q = req.query;
  const where = [];
  const vals = [];
  const add = (sql, v) => { vals.push(v); where.push(sql.replace('?', `$${vals.length}`)); };

  if (q.type) {
    if (!KINDS.includes(q.type)) throw new InputError('type must be income, expense or payout');
    add('kind = ?', q.type);
  }
  if (q.source_id) {
    const id = parseId(q.source_id);
    if (!id) throw new InputError('source_id is not valid');
    add('source_id = ?', id);
  }
  if (q.category) {
    if (!CATEGORIES.includes(q.category)) throw new InputError('category is not valid');
    add('category = ?', q.category);
  }
  if (q.exclude_category) {
    if (!CATEGORIES.includes(q.exclude_category)) throw new InputError('exclude_category is not valid');
    add('category IS DISTINCT FROM ?', q.exclude_category);
  }
  if (q.payment_status) {
    if (!PAYMENT_STATUS.includes(q.payment_status)) throw new InputError('payment_status is not valid');
    add('payment_status = ?', q.payment_status);
  }
  if (q.referral_partner_id) {
    const id = parseId(q.referral_partner_id);
    if (!id) throw new InputError('referral_partner_id is not valid');
    add('referral_partner_id = ?', id);
  }
  const biz = businessOf(q);
  if (biz) add('business = ?', biz);
  if (q.from) add('date >= ?::date', date(q, 'from'));
  if (q.to) add('date <= ?::date', date(q, 'to'));
  let limit = '';
  if (q.limit) {
    const n = Math.min(Math.max(parseInt(q.limit, 10) || 15, 1), 1000);
    vals.push(n);
    limit = `LIMIT $${vals.length}`;
  }

  const { rows } = await pool.query(`
    SELECT id, kind, business, ${DATE_TEXT('date')}, source_id, source_name, description, title, client_name, vendor,
      category, billing_cycle, ${DATE_TEXT('renewal_date')}, gross_amount, fee_amount, net_amount, amount,
      payment_status, payout_status, url, notes, created_at,
      referral_partner_id, referral_partner_name, commission_id, commission_amount, commission_rate,
      commission_status, commission_manual, commission_review, referral_payout_id
    FROM (
      SELECT e.id, 'income' AS kind, e.business, e.date, e.source_id,
        COALESCE(s.name, 'Unknown') AS source_name,
        COALESCE(e.title, e.client_name, 'Revenue') AS description,
        e.title, e.client_name, NULL::text AS vendor, NULL::varchar AS category,
        NULL::varchar AS billing_cycle, NULL::date AS renewal_date,
        e.gross_amount::float AS gross_amount, e.fee_amount::float AS fee_amount,
        e.net_amount::float AS net_amount, e.net_amount::float AS amount,
        e.payment_status, e.payout_status, e.url, e.notes, e.created_at,
        rc.partner_id AS referral_partner_id, rp.name AS referral_partner_name, rc.id AS commission_id,
        rc.amount::float AS commission_amount, rc.commission_rate::float AS commission_rate,
        rc.status AS commission_status, rc.manual_override AS commission_manual, rc.review_note AS commission_review,
        NULL::int AS referral_payout_id
      FROM finance_entries e LEFT JOIN finance_sources s ON s.id = e.source_id
      LEFT JOIN finance_referral_commissions rc ON rc.entry_id = e.id AND rc.status <> 'void'
      LEFT JOIN finance_referral_partners rp ON rp.id = rc.partner_id
      UNION ALL
      SELECT p.id, 'payout', p.business, p.date, p.source_id, COALESCE(s.name, 'Unknown'), 'Payout received',
        NULL, NULL, NULL, NULL, NULL, NULL,
        NULL, NULL, p.amount::float, p.amount::float,
        'paid', 'complete', NULL, p.notes, p.created_at,
        NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM finance_payouts p LEFT JOIN finance_sources s ON s.id = p.source_id
      UNION ALL
      SELECT x.id, 'expense', x.business, x.date, NULL, COALESCE(x.vendor, x.name), x.name,
        NULL, NULL, x.vendor, x.category, x.billing_cycle, x.renewal_date,
        NULL, NULL, x.amount::float, (x.amount * -1)::float,
        x.payment_status, NULL, NULL, x.notes, x.created_at,
        rpo.partner_id, rp2.name, NULL, NULL, NULL, NULL, NULL, NULL, rpo.id
      FROM finance_expenses x
      LEFT JOIN finance_referral_payouts rpo ON rpo.expense_id = x.id
      LEFT JOIN finance_referral_partners rp2 ON rp2.id = rpo.partner_id
    ) t
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY t.date DESC, t.created_at DESC, t.id DESC
    ${limit}`, vals);
  res.json({ transactions: rows });
}));

// ── Sources ───────────────────────────────────────────────────────────────────
router.get('/sources', handle('sources', async (req, res) => {
  const biz = businessOf(req.query);
  const { rows } = await pool.query(`
    SELECT s.*,
      COALESCE((SELECT SUM(e.net_amount) FROM finance_entries e
                WHERE e.source_id = s.id AND e.payout_status = 'not_ready' AND e.payment_status <> 'cancelled'), 0) AS current_balance,
      COALESCE((SELECT SUM(e.net_amount) FROM finance_entries e
                WHERE e.source_id = s.id AND e.payment_status <> 'cancelled'), 0) AS lifetime_net,
      (SELECT COUNT(*) FROM finance_entries e WHERE e.source_id = s.id)::int AS entry_count,
      (SELECT ${DATE_TEXT('MAX(e.date)', 'd')} FROM finance_entries e WHERE e.source_id = s.id) AS last_entry_date
    FROM finance_sources s WHERE ${IN_BUSINESS('s.business')}
    ORDER BY (s.business <> '${HOME_BUSINESS}'), s.business, s.id`, [biz]);
  res.json({ sources: rows });
}));

// ── Linked hubs ───────────────────────────────────────────────────────────────
const linksBody = () => ({
  businesses: Object.entries(BUSINESSES).map(([key, label]) => ({ key, label })),
  links: financeSync.status(),
});
router.get('/links', handle('links', async (req, res) => res.json(linksBody())));
router.post('/sync', handle('sync', async (req, res) => {
  await financeSync.sync({ minGapMs: 5_000 });
  res.json(linksBody());
}));

const SOURCE_COLS = ['name', 'type', 'default_gross', 'fee_type', 'fee_value', 'payout_threshold', 'status', 'notes'];
router.post('/sources', handle('create source', async (req, res) => {
  const d = parseSource(req.body);
  const { rows } = await pool.query(
    `INSERT INTO finance_sources (${SOURCE_COLS.join(', ')}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    SOURCE_COLS.map((k) => d[k]));
  res.status(201).json({ source: rows[0] });
}));

router.put('/sources/:id', handle('update source', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const d = parseSource(req.body);
  const { rows } = await pool.query(
    `UPDATE finance_sources SET ${SOURCE_COLS.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = now()
     WHERE id = $${SOURCE_COLS.length + 1} AND business = '${HOME_BUSINESS}' RETURNING *`,
    [...SOURCE_COLS.map((k) => d[k]), id]);
  if (!rows.length) return notFoundOrLinked(res, 'finance_sources', id);
  res.json({ source: rows[0] });
}));

router.delete('/sources/:id', handle('delete source', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const { rowCount } = await pool.query(`DELETE FROM finance_sources WHERE id = $1 AND business = '${HOME_BUSINESS}'`, [id]);
  if (!rowCount) return notFoundOrLinked(res, 'finance_sources', id);
  res.json({ ok: true });
}));

// ── Income entries ────────────────────────────────────────────────────────────
const ENTRY_COLS = ['date', 'source_id', 'title', 'url', 'client_name', 'gross_amount', 'fee_amount',
  'net_amount', 'payment_status', 'payout_status', 'notes'];

router.get('/entries', handle('entries', async (req, res) => {
  const { rows } = await pool.query(`
    SELECT e.*, ${DATE_TEXT('e.date', 'date')}, s.name AS source_name
    FROM finance_entries e LEFT JOIN finance_sources s ON s.id = e.source_id
    ORDER BY e.date DESC, e.created_at DESC`);
  const totals = rows.reduce((acc, r) => {
    acc.gross += num(r.gross_amount); acc.fee += num(r.fee_amount); acc.net += num(r.net_amount);
    return acc;
  }, { gross: 0, fee: 0, net: 0 });
  res.json({ entries: rows, totals });
}));

// Sets (or removes) the referral partner of one income entry, inside `client`'s
// transaction. Works for any entry, including copies synced from a linked hub:
// the commission lives in its own table, so the sync never overwrites it.
// Returns the live commission row, or null when there is none.
async function setEntryReferral(client, entryId, ref) {
  await reconcileReferrals(client); // fresh snapshots + takes the referrals lock
  const { rows: [e] } = await client.query(
    'SELECT id, business, date, gross_amount, payment_status FROM finance_entries WHERE id = $1 FOR UPDATE', [entryId]);
  if (!e) return undefined;
  const { rows: [cur] } = await client.query(
    "SELECT * FROM finance_referral_commissions WHERE entry_id = $1 AND status <> 'void' FOR UPDATE", [entryId]);
  const settledError = () => new ConflictError(
    'The commission on this income was already paid out, so it can no longer be changed here. Undo that payout first (Referrals page) if it was a mistake.');

  if (!ref.partnerId) {
    if (!cur) return null;
    if (cur.status === 'settled') throw settledError();
    await client.query(
      "UPDATE finance_referral_commissions SET status = 'void', void_reason = 'removed', updated_at = now() WHERE id = $1", [cur.id]);
    return null;
  }
  if (cur?.status === 'settled') {
    // Re-saving the form with the same partner (and amount) is fine; any change is not.
    const unchanged = cur.partner_id === ref.partnerId
      && (ref.commissionAmount === null || cents(ref.commissionAmount) === cents(cur.amount));
    if (unchanged) return cur;
    throw settledError();
  }
  if (e.payment_status === 'cancelled') throw new InputError('This income is cancelled or refunded, so no commission is owed on it.');
  if (ref.commissionAmount !== null && ref.commissionAmount > num(e.gross_amount)) {
    throw new InputError('The commission cannot be more than the gross amount of the income.');
  }
  const { rows: [partner] } = await client.query('SELECT * FROM finance_referral_partners WHERE id = $1', [ref.partnerId]);
  if (!partner) throw new InputError('That referral partner no longer exists.');

  if (cur && cur.partner_id === ref.partnerId) {
    // Same partner: only the amount (manual adjustment or back to calculated) and notes.
    const { rows } = await client.query(`
      UPDATE finance_referral_commissions SET
        manual_override = $2, amount = COALESCE($3, calculated_amount),
        review_note = CASE WHEN $2 THEN NULL ELSE review_note END,
        notes = COALESCE($4, notes), updated_at = now()
      WHERE id = $1 RETURNING *`, [cur.id, ref.commissionAmount !== null, ref.commissionAmount, ref.notes]);
    return rows[0];
  }
  if (partner.status !== 'active') throw new InputError(`${partner.name} is inactive. Make the partner active first.`);
  if (cur) {
    await client.query(
      "UPDATE finance_referral_commissions SET status = 'void', void_reason = 'reassigned', updated_at = now() WHERE id = $1", [cur.id]);
  }
  // The partner's CURRENT rate is copied onto the commission; later rate changes never touch it.
  const { rows } = await client.query(`
    INSERT INTO finance_referral_commissions
      (partner_id, entry_id, entry_business, entry_date, entry_label, gross_amount, commission_rate,
       calculated_amount, amount, manual_override, notes)
    SELECT p.id, e.id, e.business, e.date, NULLIF(concat_ws(' · ', NULLIF(e.title, ''), NULLIF(e.client_name, '')), ''),
      e.gross_amount, p.commission_rate, ROUND(e.gross_amount * p.commission_rate / 100, 2),
      COALESCE($3, ROUND(e.gross_amount * p.commission_rate / 100, 2)), $3 IS NOT NULL, $4
    FROM finance_entries e, finance_referral_partners p
    WHERE e.id = $1 AND p.id = $2
    RETURNING *`, [entryId, ref.partnerId, ref.commissionAmount, ref.notes]);
  return rows[0];
}

router.post('/entries', handle('create entry', async (req, res) => {
  const d = parseEntry(req.body);
  const ref = parseReferral(req.body);
  await assertHomeSource(d.source_id);
  const out = await withTx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO finance_entries (${ENTRY_COLS.join(', ')})
       VALUES (${ENTRY_COLS.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      ENTRY_COLS.map((k) => d[k]));
    const commission = ref.given && ref.partnerId ? await setEntryReferral(client, rows[0].id, ref) : null;
    return { entry: rows[0], commission };
  });
  res.status(201).json(out);
}));

router.put('/entries/:id', handle('update entry', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const d = parseEntry(req.body);
  const ref = parseReferral(req.body);
  await assertHomeSource(d.source_id);
  const out = await withTx(async (client) => {
    const { rows } = await client.query(
      `UPDATE finance_entries SET ${ENTRY_COLS.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = now()
       WHERE id = $${ENTRY_COLS.length + 1} AND business = '${HOME_BUSINESS}' RETURNING *`,
      [...ENTRY_COLS.map((k) => d[k]), id]);
    if (!rows.length) return null;
    // An edit (amount, refund = cancelled) flows into its commission; settled ones get a review note.
    await reconcileReferrals(client);
    const commission = ref.given ? await setEntryReferral(client, id, ref) : undefined;
    return { entry: rows[0], ...(commission !== undefined ? { commission } : {}) };
  });
  if (!out) return notFoundOrLinked(res, 'finance_entries', id);
  res.json(out);
}));

router.delete('/entries/:id', handle('delete entry', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const rowCount = await withTx(async (client) => {
    const r = await client.query(`DELETE FROM finance_entries WHERE id = $1 AND business = '${HOME_BUSINESS}'`, [id]);
    if (r.rowCount) await reconcileReferrals(client); // pending commission -> void; settled -> review note
    return r.rowCount;
  });
  if (!rowCount) return notFoundOrLinked(res, 'finance_entries', id);
  res.json({ ok: true });
}));

// Referral partner of ANY income entry (PluggPress's own or a synced copy).
router.put('/entries/:id/referral', handle('set referral', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const ref = parseReferral({ referral_partner_id: null, ...req.body });
  const commission = await withTx((client) => setEntryReferral(client, id, ref));
  if (commission === undefined) return notFound(res);
  res.json({ commission });
}));

// ── Payouts ───────────────────────────────────────────────────────────────────
router.get('/payouts', handle('payouts', async (req, res) => {
  const { rows } = await pool.query(`
    SELECT p.*, ${DATE_TEXT('p.date', 'date')}, s.name AS source_name
    FROM finance_payouts p LEFT JOIN finance_sources s ON s.id = p.source_id
    ORDER BY p.date DESC, p.created_at DESC`);
  res.json({ payouts: rows });
}));

router.post('/payouts', handle('create payout', async (req, res) => {
  const d = parsePayout(req.body);
  await assertHomeSource(d.source_id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'INSERT INTO finance_payouts (source_id, amount, date, notes) VALUES ($1,$2,$3,$4) RETURNING *',
      [d.source_id, d.amount, d.date, d.notes]);
    if (d.mark_entries_paid) {
      await client.query(
        `UPDATE finance_entries SET payout_status = 'paid_out', updated_at = now()
         WHERE source_id = $1 AND business = '${HOME_BUSINESS}' AND payout_status IN ('not_ready', 'ready_for_payout')`, [d.source_id]);
    }
    await client.query('COMMIT');
    res.status(201).json({ payout: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

router.delete('/payouts/:id', handle('delete payout', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const { rowCount } = await pool.query(`DELETE FROM finance_payouts WHERE id = $1 AND business = '${HOME_BUSINESS}'`, [id]);
  if (!rowCount) return notFoundOrLinked(res, 'finance_payouts', id);
  res.json({ ok: true });
}));

// ── Expenses ──────────────────────────────────────────────────────────────────
const EXPENSE_COLS = ['name', 'category', 'amount', 'billing_cycle', 'vendor', 'date', 'renewal_date', 'payment_status', 'notes'];

router.get('/expenses', handle('expenses', async (req, res) => {
  const { rows } = await pool.query(`
    SELECT x.*, ${DATE_TEXT('x.date', 'date')}, ${DATE_TEXT('x.renewal_date', 'renewal_date')},
      (x.renewal_date - CURRENT_DATE) AS days_until_renewal
    FROM finance_expenses x
    ORDER BY x.renewal_date ASC NULLS LAST, x.created_at DESC`);
  const totals = rows.reduce((acc, x) => {
    acc.total += num(x.amount);
    if (x.billing_cycle === 'monthly') acc.monthly += num(x.amount);
    if (x.billing_cycle === 'yearly') acc.yearly += num(x.amount);
    return acc;
  }, { total: 0, monthly: 0, yearly: 0 });
  res.json({ expenses: rows, totals });
}));

router.post('/expenses', handle('create expense', async (req, res) => {
  const d = parseExpense(req.body);
  const { rows } = await pool.query(
    `INSERT INTO finance_expenses (${EXPENSE_COLS.join(', ')})
     VALUES (${EXPENSE_COLS.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    EXPENSE_COLS.map((k) => d[k]));
  res.status(201).json({ expense: rows[0] });
}));

// The expense created by a referral payout can only go away by undoing that payout,
// so a payout and its expense can never disagree (no double counting).
async function assertNotReferralPayout(id) {
  const { rows } = await pool.query(
    `SELECT p.name FROM finance_referral_payouts x JOIN finance_referral_partners p ON p.id = x.partner_id WHERE x.expense_id = $1`, [id]);
  if (rows.length) {
    throw new ConflictError(`This expense was created by a referral payout to ${rows[0].name}. Undo the payout on the Referrals page instead.`);
  }
}

router.put('/expenses/:id', handle('update expense', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  await assertNotReferralPayout(id);
  const d = parseExpense(req.body);
  const { rows } = await pool.query(
    `UPDATE finance_expenses SET ${EXPENSE_COLS.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = now()
     WHERE id = $${EXPENSE_COLS.length + 1} AND business = '${HOME_BUSINESS}' RETURNING *`,
    [...EXPENSE_COLS.map((k) => d[k]), id]);
  if (!rows.length) return notFoundOrLinked(res, 'finance_expenses', id);
  res.json({ expense: rows[0] });
}));

router.delete('/expenses/:id', handle('delete expense', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  await assertNotReferralPayout(id);
  const { rowCount } = await pool.query(`DELETE FROM finance_expenses WHERE id = $1 AND business = '${HOME_BUSINESS}'`, [id]);
  if (!rowCount) return notFoundOrLinked(res, 'finance_expenses', id);
  res.json({ ok: true });
}));

// ── Referral partners ─────────────────────────────────────────────────────────
const PARTNER_COLS = ['name', 'contact_name', 'commission_rate', 'min_payout', 'payment_method', 'status', 'notes'];

async function partnerById(id, db = pool) {
  const { rows } = await db.query(PARTNER_STATS_SQL('p.id = $1'), [id]);
  return rows[0] ? partnerView(rows[0]) : null;
}

router.get('/referral-partners', handle('referral partners', async (req, res) => {
  await reconcile();
  const { rows } = await pool.query(PARTNER_STATS_SQL());
  res.json({ partners: rows.map(partnerView) });
}));

router.post('/referral-partners', handle('create referral partner', async (req, res) => {
  const d = parsePartner(req.body);
  const { rows } = await pool.query(
    `INSERT INTO finance_referral_partners (${PARTNER_COLS.join(', ')}) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    PARTNER_COLS.map((k) => d[k]));
  res.status(201).json({ partner: await partnerById(rows[0].id) });
}));

// A rate change applies to NEW commissions only (each commission keeps its own rate).
router.put('/referral-partners/:id', handle('update referral partner', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const d = parsePartner(req.body);
  const { rowCount } = await pool.query(
    `UPDATE finance_referral_partners SET ${PARTNER_COLS.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = now()
     WHERE id = $${PARTNER_COLS.length + 1}`,
    [...PARTNER_COLS.map((k) => d[k]), id]);
  if (!rowCount) return notFound(res);
  res.json({ partner: await partnerById(id) });
}));

// Only a partner with no history can be deleted; otherwise mark it inactive.
router.delete('/referral-partners/:id', handle('delete referral partner', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const { rows: [use] } = await pool.query(`
    SELECT (SELECT COUNT(*) FROM finance_referral_commissions WHERE partner_id = $1)::int
         + (SELECT COUNT(*) FROM finance_referral_payouts WHERE partner_id = $1)::int AS n`, [id]);
  if (use.n > 0) throw new ConflictError('This partner has commission or payout history, so it is kept. Set it to inactive instead.');
  const { rowCount } = await pool.query('DELETE FROM finance_referral_partners WHERE id = $1', [id]);
  if (!rowCount) return notFound(res);
  res.json({ ok: true });
}));

// One partner with its full commission and payout history (void rows included, for the audit trail).
router.get('/referral-partners/:id', handle('referral partner', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  await reconcile();
  const partner = await partnerById(id);
  if (!partner) return notFound(res);
  const [commissions, payouts] = await Promise.all([
    pool.query(`
      SELECT c.id, c.entry_id, c.entry_business, ${DATE_TEXT('c.entry_date', 'entry_date')}, c.entry_label,
        c.gross_amount::float AS gross_amount, c.commission_rate::float AS commission_rate,
        c.calculated_amount::float AS calculated_amount, c.amount::float AS amount, c.manual_override,
        c.status, c.void_reason, c.review_note, c.payout_id, c.notes, c.created_at, c.updated_at,
        e.fee_amount::float AS fee_amount, e.net_amount::float AS net_amount, e.payment_status,
        s.name AS source_name
      FROM finance_referral_commissions c
      LEFT JOIN finance_entries e ON e.id = c.entry_id
      LEFT JOIN finance_sources s ON s.id = e.source_id
      WHERE c.partner_id = $1
      ORDER BY c.entry_date DESC, c.id DESC`, [id]),
    pool.query(`
      SELECT x.id, x.amount::float AS amount, ${DATE_TEXT('x.date', 'date')}, x.payment_method, x.notes, x.expense_id, x.created_at,
        (SELECT COUNT(*) FROM finance_referral_commissions c WHERE c.payout_id = x.id)::int AS commission_count
      FROM finance_referral_payouts x WHERE x.partner_id = $1
      ORDER BY x.date DESC, x.id DESC`, [id]),
  ]);
  res.json({ partner, commissions: commissions.rows, payouts: payouts.rows });
}));

// Record a manual payout (no money is sent from here). Settles EVERY pending
// commission of the partner and creates one linked 'commission' expense, all in
// one transaction. `amount` must equal what is owed right now: a double submit
// or a stale page gets 409 instead of a second payout.
router.post('/referral-partners/:id/payouts', handle('referral payout', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const d = parseReferralPayout(req.body);
  const out = await withTx(async (client) => {
    await reconcileReferrals(client); // also takes the referrals lock -> payouts are serialised
    const { rows: [partner] } = await client.query('SELECT * FROM finance_referral_partners WHERE id = $1 FOR UPDATE', [id]);
    if (!partner) return null;
    const { rows: pending } = await client.query(
      "SELECT id, amount FROM finance_referral_commissions WHERE partner_id = $1 AND status = 'pending' ORDER BY id FOR UPDATE", [id]);
    const owedCents = pending.reduce((sum, c) => sum + cents(c.amount), 0);
    if (owedCents <= 0) throw new ConflictError(`Nothing is owed to ${partner.name} right now.`);
    if (owedCents < cents(partner.min_payout)) {
      throw new InputError(`${partner.name} is owed $${(owedCents / 100).toFixed(2)}, below the $${num(partner.min_payout).toFixed(2)} minimum payout.`);
    }
    if (cents(d.amount) !== owedCents) {
      throw new ConflictError(`${partner.name} is owed $${(owedCents / 100).toFixed(2)} right now, not $${d.amount.toFixed(2)}. Reload the page and try again.`);
    }
    const method = d.payment_method || partner.payment_method;
    const { rows: [expense] } = await client.query(`
      INSERT INTO finance_expenses (name, category, amount, billing_cycle, vendor, date, payment_status, notes)
      VALUES ($1, '${COMMISSION_CATEGORY}', $2, 'one_time', $3, $4, 'paid', $5) RETURNING *`,
      [`Referral commission payout: ${partner.name}`, d.amount, partner.name, d.date,
       [`${pending.length} commission${pending.length === 1 ? '' : 's'}`, method && `paid by ${method}`, d.notes].filter(Boolean).join(' · ')]);
    const { rows: [payout] } = await client.query(`
      INSERT INTO finance_referral_payouts (partner_id, amount, date, payment_method, notes, expense_id)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`, [id, d.amount, d.date, method, d.notes, expense.id]);
    await client.query(`
      UPDATE finance_referral_commissions SET status = 'settled', payout_id = $1, updated_at = now()
      WHERE id = ANY($2::int[])`, [payout.id, pending.map((c) => c.id)]);
    return { payout, expense, settled: pending.length };
  });
  if (!out) return notFound(res);
  res.status(201).json({ ...out, partner: await partnerById(id) });
}));

// Undo a payout recorded by mistake: its commissions are owed again and its expense goes away.
router.delete('/referral-payouts/:id', handle('undo referral payout', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const out = await withTx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('pluggpress_referrals'))");
    const { rows: [payout] } = await client.query('SELECT * FROM finance_referral_payouts WHERE id = $1 FOR UPDATE', [id]);
    if (!payout) return null;
    await client.query(`
      UPDATE finance_referral_commissions SET status = 'pending', payout_id = NULL, review_note = NULL, review_ack = NULL, updated_at = now()
      WHERE payout_id = $1`, [id]);
    await client.query('DELETE FROM finance_referral_payouts WHERE id = $1', [id]);
    if (payout.expense_id) await client.query('DELETE FROM finance_expenses WHERE id = $1', [payout.expense_id]);
    await reconcileReferrals(client); // income refunded/deleted meanwhile -> those commissions go void
    return payout;
  });
  if (!out) return notFound(res);
  res.json({ ok: true, partner: await partnerById(out.partner_id) });
}));

// Clear a review note once checked (kept in the commission's notes).
router.post('/referral-commissions/:id/reviewed', handle('review commission', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return notFound(res);
  const { rows } = await pool.query(`
    UPDATE finance_referral_commissions c SET
      notes = concat_ws(E'\\n', c.notes, 'Reviewed ' || to_char(now(), 'YYYY-MM-DD') || ': ' || c.review_note),
      review_ack = CASE WHEN c.status = 'settled'
        THEN (SELECT ${SETTLED_STATE_SQL('e')} FROM (SELECT 1) one LEFT JOIN finance_entries e ON e.id = c.entry_id)
        ELSE c.review_ack END,
      review_note = NULL, updated_at = now()
    WHERE c.id = $1 AND c.review_note IS NOT NULL RETURNING c.id`, [id]);
  if (!rows.length) return notFound(res);
  res.json({ ok: true });
}));

export default router;
