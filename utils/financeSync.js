// Linked finance hubs -> the PluggPress finance hub.
//
// PluggPress is the parent business: everything entered in a linked site's own
// finance hub (Cry808, ArtistHeat, 2koveralls) is copied into PluggPress's
// finance tables, tagged with `business` = that site's key and `external_id` =
// the row's id over there. Copies are read-only here (routes/finance.js refuses
// to edit or delete them); edits and deletes on the linked site flow through on
// the next sync. Rows entered on PluggPress itself have business = 'pluggpress'
// and are never touched by a sync.
//
// How: every FINANCE_SYNC_SECONDS (default 60) -- and when an admin opens the
// finance hub -- each configured link's feed is fetched over the private Docker
// network (<SITE>_FINANCE_FEED_URL + <SITE>_FINANCE_FEED_TOKEN), checked, and
// applied in ONE transaction: upsert what's there, delete copies whose original
// is gone. A failed fetch or a malformed feed changes nothing.

export const BUSINESSES = Object.freeze({
  pluggpress: 'PluggPress',
  cry808: 'Cry808',
  artistheat: 'ArtistHeat',
  // 2koveralls' hub lives in Server808 under the older site name "lowkeygrid".
  '2koveralls': '2koveralls',
});
export const HOME_BUSINESS = 'pluggpress';

// To link another site, add it to BUSINESSES and here (and to the admin site's lib/finance.js).
export const LINKS = Object.freeze([
  Object.freeze({ key: 'cry808', label: 'Cry808', urlEnv: 'CRY808_FINANCE_FEED_URL', tokenEnv: 'CRY808_FINANCE_FEED_TOKEN' }),
  Object.freeze({ key: 'artistheat', label: 'ArtistHeat', urlEnv: 'ARTISTHEAT_FINANCE_FEED_URL', tokenEnv: 'ARTISTHEAT_FINANCE_FEED_TOKEN' }),
  // Same Server808 feed as Cry808 (?site=lowkeygrid), same Server808 token.
  Object.freeze({ key: '2koveralls', label: '2koveralls', urlEnv: 'KOVERALLS_FINANCE_FEED_URL', tokenEnv: 'KOVERALLS_FINANCE_FEED_TOKEN' }),
]);

const MAX_FEED_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 20000;

class FeedError extends Error {}

// ── Feed validation (all-or-nothing) ──────────────────────────────────────────
const isId = (v) => Number.isInteger(v) && v > 0 && v < 2 ** 31;
const optId = (v, what) => {
  if (v === null || v === undefined) return null;
  if (!isId(v)) throw new FeedError(`${what}: bad id`);
  return v;
};
const amount = (v, what) => {
  const n = typeof v === 'number' ? v : Number(v ?? 0);
  if (!Number.isFinite(n) || Math.abs(n) > 99_999_999) throw new FeedError(`${what}: bad amount`);
  return Math.round(n * 100) / 100;
};
const str = (v, max) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};
// Links are shown as <a href>: keep only http(s) ones.
const httpUrl = (v) => {
  const s = str(v, 2000);
  return s && /^https?:\/\/\S+$/i.test(s) ? s : null;
};
const ymd = (v, what, { required = false } = {}) => {
  if (v === null || v === undefined || v === '') {
    if (required) throw new FeedError(`${what}: missing date`);
    return null;
  }
  const s = String(v);
  const d = new Date(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw new FeedError(`${what}: bad date`);
  }
  return s;
};
const rows = (feed, key) => {
  const list = feed[key];
  if (!Array.isArray(list)) throw new FeedError(`${key} missing`);
  if (list.length > MAX_ROWS) throw new FeedError(`${key}: too many rows`);
  const seen = new Set();
  for (const r of list) {
    if (!r || typeof r !== 'object' || !isId(r.id)) throw new FeedError(`${key}: bad id`);
    if (seen.has(r.id)) throw new FeedError(`${key}: duplicate id`);
    seen.add(r.id);
  }
  return list;
};

export function normalizeFeed(feed) {
  if (!feed || typeof feed !== 'object') throw new FeedError('not an object');
  return {
    sources: rows(feed, 'sources').map((s) => ({
      id: s.id,
      name: str(s.name, 100) || 'Unnamed source',
      type: str(s.type, 30) || 'manual',
      default_gross: amount(s.default_gross, 'source'),
      fee_type: str(s.fee_type, 20) || 'none',
      fee_value: amount(s.fee_value, 'source'),
      payout_threshold: amount(s.payout_threshold, 'source'),
      status: str(s.status, 20) || 'active',
      notes: str(s.notes, 2000),
    })),
    entries: rows(feed, 'entries').map((e) => ({
      id: e.id,
      date: ymd(e.date, 'entry', { required: true }),
      source_id: optId(e.source_id, 'entry source'),
      title: str(e.title, 300),
      url: httpUrl(e.url),
      client_name: str(e.client_name, 200),
      gross_amount: amount(e.gross_amount, 'entry'),
      fee_amount: amount(e.fee_amount, 'entry'),
      net_amount: amount(e.net_amount, 'entry'),
      payment_status: str(e.payment_status, 20) || 'pending',
      payout_status: str(e.payout_status, 30) || 'not_ready',
      notes: str(e.notes, 2000),
    })),
    payouts: rows(feed, 'payouts').map((p) => ({
      id: p.id,
      source_id: optId(p.source_id, 'payout source'),
      amount: amount(p.amount, 'payout'),
      date: ymd(p.date, 'payout', { required: true }),
      notes: str(p.notes, 2000),
    })),
    expenses: rows(feed, 'expenses').map((x) => ({
      id: x.id,
      name: str(x.name, 200) || 'Expense',
      category: str(x.category, 30) || 'other',
      amount: amount(x.amount, 'expense'),
      billing_cycle: str(x.billing_cycle, 20) || 'one_time',
      vendor: str(x.vendor, 200),
      date: ymd(x.date, 'expense', { required: true }),
      renewal_date: ymd(x.renewal_date, 'expense renewal'),
      payment_status: str(x.payment_status, 20) || 'paid',
      notes: str(x.notes, 2000),
    })),
  };
}

// ── Apply one feed ────────────────────────────────────────────────────────────
// Upsert helper: one INSERT ... SELECT FROM jsonb_to_recordset per table. Only
// rows whose values actually changed are rewritten (and counted).
function upsertSql(table, cols, types, { sourceCol = false, touch = true } = {}) {
  const recCols = ['id int', ...cols.map((c, i) => `${c} ${types[i]}`)];
  const selectCols = cols.map((c) => (sourceCol && c === 'source_id'
    ? `(SELECT s.id FROM finance_sources s WHERE s.business = $1::text AND s.external_id = r.source_id)`
    : `r.${c}`));
  return `
    INSERT INTO ${table} (business, external_id, ${cols.join(', ')})
    SELECT $1::text, r.id, ${selectCols.join(', ')}
    FROM jsonb_to_recordset($2::jsonb) AS r(${recCols.join(', ')})
    ON CONFLICT (business, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
      ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}${touch ? ', updated_at = now()' : ''}
    WHERE (${cols.map((c) => `${table}.${c}`).join(', ')}) IS DISTINCT FROM (${cols.map((c) => `EXCLUDED.${c}`).join(', ')})`;
}

const SQL = {
  sources: upsertSql('finance_sources',
    ['name', 'type', 'default_gross', 'fee_type', 'fee_value', 'payout_threshold', 'status', 'notes'],
    ['text', 'text', 'numeric', 'text', 'numeric', 'numeric', 'text', 'text']),
  entries: upsertSql('finance_entries',
    ['date', 'source_id', 'title', 'url', 'client_name', 'gross_amount', 'fee_amount', 'net_amount', 'payment_status', 'payout_status', 'notes'],
    ['date', 'int', 'text', 'text', 'text', 'numeric', 'numeric', 'numeric', 'text', 'text', 'text'], { sourceCol: true }),
  payouts: upsertSql('finance_payouts',
    ['source_id', 'amount', 'date', 'notes'],
    ['int', 'numeric', 'date', 'text'], { sourceCol: true, touch: false }),
  expenses: upsertSql('finance_expenses',
    ['name', 'category', 'amount', 'billing_cycle', 'vendor', 'date', 'renewal_date', 'payment_status', 'notes'],
    ['text', 'text', 'numeric', 'text', 'text', 'date', 'date', 'text', 'text']),
};
const TABLE = { sources: 'finance_sources', entries: 'finance_entries', payouts: 'finance_payouts', expenses: 'finance_expenses' };

/**
 * Makes PluggPress's copies of `business` exactly match `feed` (already normalized).
 * @returns {{added_or_updated: number, removed: number}}
 */
export async function applyFeed(db, business, feed) {
  if (!Object.hasOwn(BUSINESSES, business) || business === HOME_BUSINESS) throw new Error('not a linked business');
  const client = await db.connect();
  let changed = 0, removed = 0;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`pluggpress_finance_sync_${business}`]);
    // Sources first, so entries/payouts can point at them.
    for (const key of ['sources', 'entries', 'payouts', 'expenses']) {
      changed += (await client.query(SQL[key], [business, JSON.stringify(feed[key])])).rowCount;
    }
    // Then drop copies whose original is gone (sources last).
    for (const key of ['entries', 'payouts', 'expenses', 'sources']) {
      removed += (await client.query(
        `DELETE FROM ${TABLE[key]} WHERE business = $1 AND external_id IS NOT NULL AND NOT (external_id = ANY($2::int[]))`,
        [business, feed[key].map((r) => r.id)])).rowCount;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { added_or_updated: changed, removed };
}

// ── Fetch ─────────────────────────────────────────────────────────────────────
export async function fetchFeed(link, env = process.env, fetchImpl = fetch) {
  const url = env[link.urlEnv];
  const token = env[link.tokenEnv];
  let res;
  try {
    res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
  } catch {
    throw new FeedError(`${link.label} could not be reached`);
  }
  if (res.status === 401) throw new FeedError(`${link.label} refused the sync key`);
  if (!res.ok) throw new FeedError(`${link.label} answered ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_FEED_BYTES) throw new FeedError(`${link.label} sent too much data`);
  let body;
  try { body = JSON.parse(text); } catch { throw new FeedError(`${link.label} sent invalid data`); }
  try {
    return normalizeFeed(body);
  } catch (err) {
    throw new FeedError(`${link.label} sent invalid data (${err.message})`);
  }
}

// ── Scheduler + status ────────────────────────────────────────────────────────
export function createFinanceSync({ db, env = process.env, fetchImpl = fetch, links = LINKS, log = console, prepare, afterChange } = {}) {
  const configured = links.filter((l) => env[l.urlEnv] && (env[l.tokenEnv] || '').length >= 32);
  const state = Object.fromEntries(links.map((l) => [l.key, {
    key: l.key, label: l.label, configured: configured.includes(l),
    lastAttemptAt: null, lastSyncAt: null, lastError: null, lastResult: null,
  }]));
  let running = null;
  let lastRun = 0;
  let timer = null;

  async function runOnce() {
    try {
      await prepare?.();
    } catch (err) {
      log.error?.(`[finance-sync] tables not ready: ${err.message}`);
      return;
    }
    let changed = false;
    for (const link of configured) {
      const s = state[link.key];
      s.lastAttemptAt = new Date().toISOString();
      try {
        const feed = await fetchFeed(link, env, fetchImpl);
        s.lastResult = await applyFeed(db, link.key, feed);
        s.lastSyncAt = new Date().toISOString();
        if (s.lastError) log.log?.(`[finance-sync] ${link.key}: OK again`);
        s.lastError = null;
        if (s.lastResult.added_or_updated || s.lastResult.removed) {
          log.log?.(`[finance-sync] ${link.key}: ${s.lastResult.added_or_updated} added/updated, ${s.lastResult.removed} removed`);
          changed = true;
        }
      } catch (err) {
        const msg = err instanceof FeedError ? err.message : `${link.label} sync failed`;
        if (s.lastError !== msg) log.error?.(`[finance-sync] ${link.key}: ${err instanceof FeedError ? err.message : err.message}`);
        s.lastError = msg;
      }
    }
    if (changed && afterChange) {
      try {
        await afterChange();
      } catch (err) {
        log.error?.(`[finance-sync] after-sync step failed: ${err.message}`);
      }
    }
  }

  // Coalesces concurrent calls; `minGapMs` skips a run if one just happened.
  function sync({ minGapMs = 0 } = {}) {
    if (!db || configured.length === 0) return Promise.resolve();
    if (running) return running;
    if (Date.now() - lastRun < minGapMs) return Promise.resolve();
    lastRun = Date.now();
    running = runOnce().finally(() => { running = null; });
    return running;
  }

  return {
    configured: () => configured.map((l) => l.key),
    status: () => links.map((l) => ({ ...state[l.key] })),
    sync,
    start(seconds = Number(env.FINANCE_SYNC_SECONDS) || 60) {
      if (timer || !db || configured.length === 0) return;
      const every = Math.min(Math.max(seconds, 15), 3600) * 1000;
      setTimeout(() => sync(), 5_000).unref?.();
      timer = setInterval(() => sync(), every);
      timer.unref?.();
      log.log?.(`[finance-sync] linked: ${configured.map((l) => l.key).join(', ')} (every ${every / 1000}s)`);
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
