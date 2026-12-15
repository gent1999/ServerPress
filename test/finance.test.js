// Finance hub API: input parsing (always) + the whole route set against a THROWAWAY local
// PostgreSQL when TEST_DATABASE_URL is set (same harness as blog.test.js).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';

const TEST_DB = process.env.TEST_DATABASE_URL;
const { parseEntry, parseExpense, parsePayout, parseSource, parseId } = await import('../routes/finance.js');

const err = (fn) => { try { fn(); } catch (e) { return e.message; } return null; };

describe('finance input parsing', () => {
  test('ids', () => {
    assert.equal(parseId('12'), 12);
    for (const bad of ['0', '-1', '1.5', 'abc', '1;DROP', '12345678901']) assert.equal(parseId(bad), null, bad);
  });
  test('amounts: blank = 0, rounded to cents, no negatives or junk', () => {
    assert.equal(parseEntry({ gross_amount: '' }).gross_amount, 0);
    assert.equal(parseEntry({ gross_amount: '5.005', net_amount: 1 }).gross_amount, 5.01);
    assert.match(err(() => parseEntry({ gross_amount: '-5' })), /gross_amount/);
    assert.match(err(() => parseEntry({ fee_amount: 'abc' })), /fee_amount/);
    assert.match(err(() => parseExpense({ name: 'x', amount: 'Infinity' })), /amount/);
  });
  test('net defaults to gross minus fee when left blank', () => {
    assert.equal(parseEntry({ gross_amount: 5, fee_amount: 0.45 }).net_amount, 4.55);
    assert.equal(parseEntry({ gross_amount: 5, fee_amount: 1, net_amount: 3 }).net_amount, 3);
  });
  test('statuses, dates and links are checked', () => {
    assert.match(err(() => parseEntry({ payment_status: 'refunded' })), /payment_status/);
    assert.match(err(() => parseEntry({ date: '2026-02-30' })), /date/);
    assert.match(err(() => parseEntry({ url: 'javascript:alert(1)' })), /http/);
    assert.equal(parseEntry({ date: '2026-02-28' }).date, '2026-02-28');
    assert.match(parseEntry({}).date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(err(() => parseSource({ name: 'x', fee_type: 'both' })), /fee_type/);
  });
  test('required fields', () => {
    assert.match(err(() => parseSource({})), /name is required/);
    assert.match(err(() => parseExpense({ name: '   ' })), /name is required/);
    assert.match(err(() => parsePayout({ source_id: 1 })), /amount is required/);
    assert.match(err(() => parsePayout({ amount: 10 })), /source_id is required/);
    assert.match(err(() => parsePayout({ amount: 0, source_id: 1 })), /more than 0/);
  });
});

describe('finance routes against a throwaway PostgreSQL', { skip: !TEST_DB && 'TEST_DATABASE_URL not set' }, () => {
  let child, base, out = '', token, feedServer, feedHits = 0;
  // Fake Cry808 feed (what Server808 /api/finance/feed returns). Empty until the linked-hub tests fill it.
  const FEED_TOKEN = 'feed-test-' + 'a'.repeat(40);
  const feed = { status: 200, body: { sources: [], entries: [], payouts: [], expenses: [] } };
  before(async () => {
    feedServer = http.createServer((rq, rs) => {
      feedHits++;
      if (rq.headers.authorization !== `Bearer ${FEED_TOKEN}`) { rs.writeHead(401); return rs.end('{}'); }
      rs.writeHead(feed.status, { 'Content-Type': 'application/json' });
      rs.end(typeof feed.body === 'string' ? feed.body : JSON.stringify(feed.body));
    });
    await new Promise((r) => feedServer.listen(0, '127.0.0.1', r));
    const feedUrl = `http://127.0.0.1:${feedServer.address().port}/api/finance/feed?site=cry808`;
    if (!/@(localhost|127\.0\.0\.1|sp-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    const { default: pg } = await import('pg');
    const p = new pg.Pool({ connectionString: TEST_DB, ssl: false });
    await p.query(`DROP TABLE IF EXISTS finance_referral_commissions, finance_referral_payouts, finance_referral_partners CASCADE;
      DROP TABLE IF EXISTS finance_entries, finance_payouts, finance_expenses, finance_sources;
      DROP TABLE IF EXISTS admins;
      CREATE TABLE admins (id SERIAL PRIMARY KEY, username VARCHAR(255) UNIQUE NOT NULL, email VARCHAR(255) UNIQUE NOT NULL,
                           password VARCHAR(255) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await p.end();
    const port = 20000 + Math.floor(Math.random() * 2000);
    child = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url),
      env: { ...process.env, PORT: String(port), DATABASE_URL: TEST_DB, DATABASE_SSL: 'disable', TRUST_PROXY: '1', JWT_SECRET: 'test-only-' + 'f'.repeat(40),
             EMAIL_USER: 'dry@example.invalid', EMAIL_PASSWORD: 'x', OWNER_EMAIL: 'owner@example.invalid', EMAIL_DRY_RUN: '1',
             GOOGLE_SERVICE_ACCOUNT_KEY: '', GA_PROPERTY_ID: '', GSC_SITE_URL: '',
             CRY808_FINANCE_FEED_URL: feedUrl, CRY808_FINANCE_FEED_TOKEN: FEED_TOKEN, FINANCE_SYNC_SECONDS: '3600' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
    base = `http://127.0.0.1:${port}`;
    const reg = await req('/api/auth/register', { method: 'POST', body: { username: 'finadmin', email: 'fin@example.invalid', password: 'correct-horse-battery' } });
    assert.ok([200, 201].includes(reg.status), out);
    token = (await (await req('/api/auth/login', { method: 'POST', body: { email: 'fin@example.invalid', password: 'correct-horse-battery' } })).json()).token;
    assert.ok(token);
  });
  after(() => { child?.kill(); feedServer?.close(); });
  const req = (path, { method = 'GET', body, token: t } = {}) => fetch(base + path, { method,
    headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const json = async (path, opts) => { const r = await req(path, { token, ...opts }); return { status: r.status, body: await r.json() }; };

  test('every route needs an admin token', async () => {
    for (const [m, p] of [['GET', '/api/finance/summary'], ['GET', '/api/finance/transactions'], ['GET', '/api/finance/sources'],
      ['POST', '/api/finance/entries'], ['DELETE', '/api/finance/expenses/1'], ['GET', '/api/finance/monthly-trend']]) {
      assert.equal((await req(p, { method: m })).status, 401, `${m} ${p}`);
    }
    assert.equal((await req('/api/finance/summary', { token: 'not-a-token' })).status, 401);
  });

  let genius, extra;
  test('starter sources are created once; sources CRUD', async () => {
    const s = await json('/api/finance/sources');
    assert.equal(s.status, 200, out);
    assert.deepEqual(s.body.sources.map((x) => x.name), ['Fiverr', 'pluggpress.com', 'Direct / Manual']);
    genius = s.body.sources[0];
    const c = await json('/api/finance/sources', { method: 'POST', body: { name: 'Sponsorships', type: 'other', payout_threshold: '50' } });
    assert.equal(c.status, 201); extra = c.body.source;
    assert.equal((await json('/api/finance/sources', { method: 'POST', body: { name: 'x', status: 'gone' } })).status, 400);
    const u = await json(`/api/finance/sources/${extra.id}`, { method: 'PUT', body: { ...extra, name: 'Sponsors', fee_type: 'percentage', fee_value: 10 } });
    assert.equal(u.status, 200); assert.equal(u.body.source.name, 'Sponsors');
    assert.equal((await json('/api/finance/sources/99999', { method: 'PUT', body: { name: 'x' } })).status, 404);
    assert.equal((await json('/api/finance/sources/abc', { method: 'DELETE' })).status, 404);
  });

  test('income, expenses and payouts roll up into the summary and ledger', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const e1 = await json('/api/finance/entries', { method: 'POST', body: { source_id: genius.id, client_name: 'Artist A', gross_amount: 5, fee_amount: 0.45, payment_status: 'paid' } });
    assert.equal(e1.status, 201, JSON.stringify(e1.body)); assert.equal(+e1.body.entry.net_amount, 4.55);
    await json('/api/finance/entries', { method: 'POST', body: { source_id: extra.id, title: 'Sponsored post', gross_amount: 60, net_amount: 60, payment_status: 'paid' } });
    await json('/api/finance/entries', { method: 'POST', body: { source_id: genius.id, gross_amount: 5, net_amount: 5, payment_status: 'cancelled' } });
    assert.equal((await json('/api/finance/entries', { method: 'POST', body: { source_id: 99999, gross_amount: 5 } })).status, 400, 'unknown source');
    const x = await json('/api/finance/expenses', { method: 'POST', body: { name: 'Domain', vendor: 'Namecheap', amount: 12, billing_cycle: 'yearly', renewal_date: new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10) } });
    assert.equal(x.status, 201);

    const sum = (await json('/api/finance/summary')).body;
    assert.equal(sum.totalNetRevenue, 64.55, 'cancelled entries do not count');
    assert.equal(sum.totalExpenses, 12);
    assert.equal(Math.round(sum.lifetimeProfit * 100) / 100, 52.55);
    assert.equal(sum.currentMonthRevenue, 64.55);
    assert.equal(sum.upcomingRenewals.length, 1); assert.equal(sum.upcomingRenewals[0].daysUntil, 10);
    const prog = sum.payoutProgressBySource.find((p) => p.sourceId === extra.id);
    assert.equal(prog.pendingBalance, 60); assert.equal(prog.ready, true);

    const p = await json('/api/finance/payouts', { method: 'POST', body: { source_id: extra.id, amount: 60, mark_entries_paid: true } });
    assert.equal(p.status, 201);
    const after = (await json('/api/finance/summary')).body.payoutProgressBySource.find((q) => q.sourceId === extra.id);
    assert.equal(after.pendingBalance, 0, 'payout marks the entries paid out');

    const all = (await json('/api/finance/transactions')).body.transactions;
    assert.equal(all.length, 5);
    assert.ok(all.every((t) => /^\d{4}-\d{2}-\d{2}$/.test(t.date)), 'dates are plain YYYY-MM-DD');
    assert.equal(all.find((t) => t.kind === 'expense').amount, -12);
    assert.equal((await json('/api/finance/transactions?type=income&limit=2')).body.transactions.length, 2);
    assert.equal((await json(`/api/finance/transactions?type=payout&source_id=${extra.id}`)).body.transactions.length, 1);
    assert.equal((await json(`/api/finance/transactions?from=${today}&to=${today}`)).body.transactions.length, 5);
    assert.equal((await json('/api/finance/transactions?type=refund')).status, 400);
    assert.equal((await json("/api/finance/transactions?source_id=1%20OR%201=1")).status, 400);

    const tr = (await json('/api/finance/monthly-trend')).body;
    assert.equal(tr.trend.length, 12); assert.equal(tr.range, 'last12');
    assert.equal(tr.trend.at(-1).revenue, 64.55); assert.equal(tr.trend.at(-1).expenses, 12);
    assert.ok(tr.availableYears.includes(new Date().getUTCFullYear()));
    const yr = (await json('/api/finance/monthly-trend?range=2020')).body;
    assert.equal(yr.range, '2020'); assert.equal(yr.trend[0].month, '2020-01');
  });

  test('update and delete', async () => {
    const ent = (await json('/api/finance/transactions?type=income')).body.transactions[0];
    const u = await json(`/api/finance/entries/${ent.id}`, { method: 'PUT', body: { ...ent, notes: 'edited', date: '2026-01-15' } });
    assert.equal(u.status, 200, JSON.stringify(u.body)); assert.equal(u.body.entry.notes, 'edited');
    const exp = (await json('/api/finance/transactions?type=expense')).body.transactions[0];
    assert.equal((await json(`/api/finance/expenses/${exp.id}`, { method: 'PUT', body: { name: 'Domain renewal', amount: 15 } })).status, 200);
    assert.equal((await json(`/api/finance/expenses/${exp.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await json(`/api/finance/expenses/${exp.id}`, { method: 'DELETE' })).status, 404);
    // Deleting a source keeps its entries (source becomes "Unknown").
    assert.equal((await json(`/api/finance/sources/${extra.id}`, { method: 'DELETE' })).status, 200);
    const orphan = (await json('/api/finance/transactions?type=payout')).body.transactions[0];
    assert.equal(orphan.source_name, 'Unknown');
    assert.equal((await json('/api/finance/sources')).body.sources.length, 3);
  });

  test('acquisitions: in lifetime totals, apart from operating expenses and the chart scale', async () => {
    const s0 = (await json('/api/finance/summary')).body;
    const a = await json('/api/finance/expenses', { method: 'POST', body: { name: 'Bought a blog', vendor: 'Flippa', category: 'acquisition', amount: 2000, date: '2026-07-14' } });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    const s = (await json('/api/finance/summary')).body;
    assert.equal(s.acquisitions, 2000);
    assert.equal(s.operatingExpenses, s0.operatingExpenses, 'operating expenses unchanged');
    assert.equal(s.totalExpenses, s0.totalExpenses + 2000, 'lifetime total includes it');
    assert.equal(s.lifetimeProfit, Math.round((s0.lifetimeProfit - 2000) * 100) / 100);
    assert.equal(s.monthlyExpenses, s0.monthlyExpenses, 'not a monthly cost');
    assert.equal(s.operatingExpenses + s.acquisitions, s.totalExpenses);
    const home = s.byBusiness.find((b) => b.business === 'pluggpress');
    assert.equal(home.acquisitions, 2000);
    assert.equal(home.expenses, s.operatingExpenses);
    const tr = (await json('/api/finance/monthly-trend?range=2026')).body;
    const jul = tr.trend.find((m) => m.month === '2026-07');
    assert.deepEqual([jul.expenses, jul.acquisitions], [0, 2000]);
    assert.equal(jul.profit, -2000);
    assert.deepEqual(tr.acquisitions.map((x) => [x.date, x.amount, x.name, x.vendor, x.month, x.business]),
      [['2026-07-14', 2000, 'Bought a blog', 'Flippa', '2026-07', 'pluggpress']]);
    assert.ok(Math.max(...tr.trend.map((m) => Math.max(m.revenue, m.expenses))) < 2000, 'chart scale comes from revenue/operating only');
    assert.equal((await json('/api/finance/transactions?category=acquisition')).body.transactions.length, 1);
    assert.ok((await json('/api/finance/transactions?exclude_category=acquisition')).body.transactions.every((t) => t.category !== 'acquisition'));
    assert.equal((await json('/api/finance/transactions?category=bogus')).status, 400);
    assert.equal((await json(`/api/finance/expenses/${a.body.expense.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await json('/api/finance/summary')).body.acquisitions, 0);
  });

  test('database errors are not leaked to the browser', async () => {
    const r = await json('/api/finance/entries', { method: 'POST', body: { title: 'x'.repeat(301) } });
    assert.equal(r.status, 400); assert.match(r.body.message, /too long/);
  });

  // ── Linked Cry808 hub ────────────────────────────────────────────────────────
  const C = {
    sources: [
      { id: 1, name: 'Fiverr', type: 'article_sale', default_gross: '5.00', fee_type: 'percentage', fee_value: '20.00', payout_threshold: '0.00', status: 'active', notes: null },
      { id: 2, name: 'OneSubmit', type: 'article_sale', default_gross: '3.00', fee_type: 'none', fee_value: '0.00', payout_threshold: '50.00', status: 'active', notes: null },
    ],
    entries: [
      { id: 10, date: '2026-11-20', source_id: 1, title: 'Cry808 article', url: 'https://cry808.com/a', client_name: 'Artist C', gross_amount: '5.00', fee_amount: '1.00', net_amount: '4.00', payment_status: 'paid', payout_status: 'paid_out', notes: null },
      { id: 11, date: '2026-11-21', source_id: 2, title: 'OneSubmit post', url: null, client_name: null, gross_amount: '3.00', fee_amount: '0.00', net_amount: '3.00', payment_status: 'paid', payout_status: 'not_ready', notes: null },
    ],
    payouts: [{ id: 5, source_id: 1, amount: '4.00', date: '2026-11-25', notes: null }],
    expenses: [{ id: 7, name: 'cry808.com domain', category: 'domain', amount: '10.00', billing_cycle: 'yearly', vendor: 'Namecheap', date: '2026-11-01', renewal_date: null, payment_status: 'paid', notes: null }],
  };
  const sync = () => json('/api/finance/sync', { method: 'POST' });
  const linked = async () => (await json('/api/finance/transactions?business=cry808')).body.transactions;
  const local = async () => (await json('/api/finance/transactions?business=pluggpress')).body.transactions;
  let localBefore;

  test('Cry808 rows are copied in, tagged, and count toward PluggPress totals', async () => {
    localBefore = await local();
    const before = (await json('/api/finance/summary')).body;
    feed.body = structuredClone(C);
    await new Promise((r) => setTimeout(r, 5100)); // sync runs at most every 5s on demand
    const s = await sync();
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const link = s.body.links.find((l) => l.key === 'cry808');
    assert.equal(link.configured, true); assert.equal(link.lastError, null, link.lastError); assert.ok(link.lastSyncAt);
    assert.ok(!JSON.stringify(s.body).includes(FEED_TOKEN), 'the sync key is never returned');

    const tx = await linked();
    assert.equal(tx.length, 4);
    assert.ok(tx.every((t) => t.business === 'cry808'));
    const art = tx.find((t) => t.description === 'Cry808 article');
    assert.equal(art.source_name, 'Fiverr'); assert.equal(art.date, '2026-11-20'); assert.equal(art.net_amount, 4);
    assert.equal(tx.find((t) => t.kind === 'payout').source_name, 'Fiverr');
    assert.deepEqual(await local(), localBefore, 'PluggPress rows untouched');

    const after = (await json('/api/finance/summary')).body;
    assert.equal(Math.round((after.totalNetRevenue - before.totalNetRevenue) * 100) / 100, 7);
    assert.equal(Math.round((after.totalExpenses - before.totalExpenses) * 100) / 100, 10);
    const cry = after.byBusiness.find((b) => b.business === 'cry808');
    assert.deepEqual([cry.label, cry.netRevenue, cry.expenses, cry.profit], ['Cry808', 7, 10, -3]);
    assert.equal(after.byBusiness[0].business, 'pluggpress');
    const only = (await json('/api/finance/summary?business=cry808')).body;
    assert.equal(only.totalNetRevenue, 7); assert.equal(only.totalExpenses, 10);
    assert.equal(only.payoutProgressBySource.find((p) => p.sourceName === 'OneSubmit').pendingBalance, 3);
    assert.equal((await json('/api/finance/summary?business=nope')).status, 400);
    const srcs = (await json('/api/finance/sources')).body.sources;
    assert.deepEqual(srcs.filter((x) => x.business === 'cry808').map((x) => x.name), ['Fiverr', 'OneSubmit']);
    assert.equal(srcs[0].business, 'pluggpress', 'own sources listed first');
    const tr = (await json('/api/finance/monthly-trend?range=2026&business=cry808')).body.trend;
    assert.equal(tr[10].revenue, 7); assert.equal(tr[10].expenses, 10);
  });

  test('copies are read-only on PluggPress; Cry808 sources cannot be used for new rows', async () => {
    const tx = await linked();
    const inc = tx.find((t) => t.kind === 'income');
    const exp = tx.find((t) => t.kind === 'expense');
    const pay = tx.find((t) => t.kind === 'payout');
    const put = await json(`/api/finance/entries/${inc.id}`, { method: 'PUT', body: { ...inc, source_id: '', notes: 'x' } });
    assert.equal(put.status, 409); assert.match(put.body.message, /Cry808/);
    assert.equal((await json(`/api/finance/entries/${inc.id}`, { method: 'DELETE' })).status, 409);
    assert.equal((await json(`/api/finance/expenses/${exp.id}`, { method: 'PUT', body: { name: 'x' } })).status, 409);
    assert.equal((await json(`/api/finance/expenses/${exp.id}`, { method: 'DELETE' })).status, 409);
    assert.equal((await json(`/api/finance/payouts/${pay.id}`, { method: 'DELETE' })).status, 409);
    const cSrc = (await json('/api/finance/sources?business=cry808')).body.sources[0];
    assert.equal((await json(`/api/finance/sources/${cSrc.id}`, { method: 'PUT', body: { name: 'x' } })).status, 409);
    assert.equal((await json(`/api/finance/sources/${cSrc.id}`, { method: 'DELETE' })).status, 409);
    const e = await json('/api/finance/entries', { method: 'POST', body: { source_id: cSrc.id, gross_amount: 5 } });
    assert.equal(e.status, 400); assert.match(e.body.message, /Cry808/);
    assert.equal((await json('/api/finance/payouts', { method: 'POST', body: { source_id: cSrc.id, amount: 5 } })).status, 400);
    assert.equal((await linked()).length, 4, 'nothing changed');
  });

  test('edits and deletes on Cry808 flow through; repeat syncs change nothing', async () => {
    feed.body.entries[0].net_amount = '4.50';
    feed.body.entries[0].title = 'Cry808 article (edited)';
    feed.body.entries.splice(1, 1);           // entry 11 deleted on Cry808
    feed.body.sources[1].name = 'OneSubmit.io';
    await new Promise((r) => setTimeout(r, 5100));
    await sync();
    let tx = await linked();
    assert.equal(tx.length, 3);
    assert.equal(tx.find((t) => t.kind === 'income').description, 'Cry808 article (edited)');
    assert.equal(tx.find((t) => t.kind === 'income').net_amount, 4.5);
    assert.ok((await json('/api/finance/sources?business=cry808')).body.sources.some((x) => x.name === 'OneSubmit.io'));
    const ids = tx.map((t) => `${t.kind}${t.id}`).sort();

    await new Promise((r) => setTimeout(r, 5100));
    const again = (await sync()).body.links[0].lastResult;
    assert.deepEqual(again, { added_or_updated: 0, removed: 0 });
    tx = await linked();
    assert.deepEqual(tx.map((t) => `${t.kind}${t.id}`).sort(), ids, 'same rows, same ids');
    assert.deepEqual(await local(), localBefore, 'PluggPress rows untouched');
  });

  test('a reclassified linked expense (-> acquisition) updates in place, no duplicate', async () => {
    const before = (await json('/api/finance/transactions?business=cry808&type=expense')).body.transactions;
    assert.equal(before.length, 1);
    feed.body.expenses[0].category = 'acquisition';
    await new Promise((r) => setTimeout(r, 5100));
    const res = (await sync()).body.links[0].lastResult;
    assert.deepEqual(res, { added_or_updated: 1, removed: 0 });
    const after = (await json('/api/finance/transactions?business=cry808&type=expense')).body.transactions;
    assert.equal(after.length, 1, 'still one row');
    assert.equal(after[0].id, before[0].id, 'same row id');
    assert.equal(after[0].category, 'acquisition');
    const s = (await json('/api/finance/summary?business=cry808')).body;
    assert.deepEqual([s.operatingExpenses, s.acquisitions, s.totalExpenses], [0, 10, 10]);
    const tr = (await json('/api/finance/monthly-trend?range=2026&business=cry808')).body;
    assert.equal(tr.trend[10].expenses, 0); assert.equal(tr.trend[10].acquisitions, 10);
    assert.equal(tr.acquisitions.length, 1); assert.equal(tr.acquisitions[0].date, '2026-11-01');
    // back to operating for the remaining tests
    feed.body.expenses[0].category = 'domain';
    await new Promise((r) => setTimeout(r, 5100));
    await sync();
    assert.equal((await json('/api/finance/transactions?business=cry808&type=expense')).body.transactions[0].category, 'domain');
  });

  test('a failing or malformed feed changes nothing', async () => {
    const snapshot = await linked();
    for (const bad of [{ status: 500, body: {} }, { status: 200, body: 'not json' },
      { status: 200, body: { ...C, entries: [{ ...C.entries[0], date: '2026-13-01' }] } },
      { status: 200, body: { ...C, entries: [C.entries[0], C.entries[0]] } },
      { status: 200, body: { sources: [] } }]) {
      Object.assign(feed, bad);
      await new Promise((r) => setTimeout(r, 5100));
      const link = (await sync()).body.links[0];
      assert.ok(link.lastError, JSON.stringify(bad).slice(0, 80));
      assert.deepEqual(await linked(), snapshot);
    }
    // Emptied on Cry808 -> emptied here, PluggPress's own rows stay.
    Object.assign(feed, { status: 200, body: { sources: [], entries: [], payouts: [], expenses: [] } });
    await new Promise((r) => setTimeout(r, 5100));
    const ok = (await sync()).body.links[0];
    assert.equal(ok.lastError, null);
    assert.equal((await linked()).length, 0);
    assert.equal((await json('/api/finance/sources?business=cry808')).body.sources.length, 0);
    assert.deepEqual(await local(), localBefore);
  });

  test('links endpoint needs admin; sync is admin only', async () => {
    assert.equal((await req('/api/finance/links')).status, 401);
    assert.equal((await req('/api/finance/sync', { method: 'POST' })).status, 401);
    const l = await json('/api/finance/links');
    assert.deepEqual(l.body.businesses.map((b) => b.key), ['pluggpress', 'cry808', 'artistheat', '2koveralls']);
    assert.equal(l.body.links.find((x) => x.key === '2koveralls').configured, false);
    const ah = l.body.links.find((x) => x.key === 'artistheat');
    assert.equal(ah.configured, false, 'ArtistHeat not configured in this run -> never fetched');
    assert.equal(ah.lastAttemptAt, null);
    assert.ok(feedHits > 0);
  });

  // ── Referral partners ────────────────────────────────────────────────────────
  const r2 = (n) => Math.round(n * 100) / 100;
  const partnerOf = async (id) => (await json(`/api/finance/referral-partners/${id}`)).body;
  const summary = async () => (await json('/api/finance/summary')).body;
  let cd, refEntry;

  test('Countdown Entertainment is created once with its terms', async () => {
    const r = await json('/api/finance/referral-partners');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.partners.length, 1);
    cd = r.body.partners[0];
    assert.deepEqual([cd.name, cd.contact_name, cd.commission_rate, cd.min_payout, cd.payment_method, cd.status],
      ['Countdown Entertainment', 'James Citkovic', 5, 1, 'Zelle', 'active']);
    assert.deepEqual([cd.outstanding, cd.lifetime_earned, cd.lifetime_paid, cd.referred_gross, cd.eligible], [0, 0, 0, 0, false]);
    assert.equal((await req('/api/finance/referral-partners')).status, 401, 'admin only');
  });

  test('income with a referral partner: 5% of GROSS (before fees), stored on the transaction', async () => {
    const before = await summary();
    const e = await json('/api/finance/entries', { method: 'POST', body: { source_id: genius.id, client_name: 'Máté Blues', title: 'Cry808 article',
      gross_amount: 5, fee_amount: 0.45, payment_status: 'paid', referral_partner_id: cd.id } });
    assert.equal(e.status, 201, JSON.stringify(e.body));
    assert.deepEqual([+e.body.commission.amount, +e.body.commission.commission_rate, e.body.commission.status], [0.25, 5, 'pending']);
    refEntry = e.body.entry;
    const row = (await json(`/api/finance/transactions?referral_partner_id=${cd.id}`)).body.transactions;
    assert.equal(row.length, 1);
    assert.deepEqual([row[0].referral_partner_name, row[0].commission_amount, row[0].commission_status, row[0].net_amount],
      ['Countdown Entertainment', 0.25, 'pending', 4.55]);
    assert.equal(r2(row[0].net_amount - row[0].commission_amount), 4.3, 'net after commission');
    const s = await summary();
    assert.equal(r2(s.totalNetRevenue - before.totalNetRevenue), 4.55, 'revenue counted once');
    assert.equal(s.referralOwed, 0.25);
    assert.equal(s.adjustedProfit, r2(s.lifetimeProfit - 0.25));
    assert.equal(s.lifetimeProfit, r2(before.lifetimeProfit + 4.55), 'pending commission is not an expense yet');
    const p = s.referralPartners[0];
    assert.deepEqual([p.outstanding, p.lifetime_earned, p.referred_gross, p.lifetime_paid, p.progress, p.eligible, p.remaining],
      [0.25, 0.25, 5, 0, 25, false, 0.75]);
    assert.equal((await json('/api/finance/transactions?referral_partner_id=abc')).status, 400);
  });

  test('a rate change only affects NEW commissions; manual adjustments are kept', async () => {
    assert.equal((await json(`/api/finance/referral-partners/${cd.id}`, { method: 'PUT', body: { ...cd, commission_rate: 10 } })).status, 200);
    const e2 = await json('/api/finance/entries', { method: 'POST', body: { source_id: genius.id, gross_amount: 20, payment_status: 'paid', referral_partner_id: cd.id } });
    assert.equal(+e2.body.commission.amount, 2);
    assert.equal(+(await partnerOf(cd.id)).commissions.find((c) => c.entry_id === refEntry.id).amount, 0.25, 'old one still 5%');
    await json(`/api/finance/referral-partners/${cd.id}`, { method: 'PUT', body: { ...cd, commission_rate: 5 } });
    const adj = await json(`/api/finance/entries/${e2.body.entry.id}/referral`, { method: 'PUT', body: { referral_partner_id: cd.id, commission_amount: '1.50' } });
    assert.equal(adj.status, 200, JSON.stringify(adj.body));
    assert.deepEqual([+adj.body.commission.amount, adj.body.commission.manual_override, +adj.body.commission.calculated_amount, +adj.body.commission.commission_rate], [1.5, true, 2, 10]);
    const back = await json(`/api/finance/entries/${e2.body.entry.id}/referral`, { method: 'PUT', body: { referral_partner_id: cd.id, commission_amount: '' } });
    assert.deepEqual([+back.body.commission.amount, back.body.commission.manual_override], [2, false]);
    const tooMuch = await json(`/api/finance/entries/${e2.body.entry.id}/referral`, { method: 'PUT', body: { referral_partner_id: cd.id, commission_amount: 25 } });
    assert.equal(tooMuch.status, 400);
    // remove the referral -> nothing owed on it, history kept as void
    const off = await json(`/api/finance/entries/${e2.body.entry.id}/referral`, { method: 'PUT', body: { referral_partner_id: null } });
    assert.equal(off.status, 200); assert.equal(off.body.commission, null);
    const hist = (await partnerOf(cd.id)).commissions.find((c) => c.entry_id === e2.body.entry.id);
    assert.deepEqual([hist.status, hist.void_reason], ['void', 'removed']);
    assert.equal((await partnerOf(cd.id)).partner.outstanding, 0.25);
    assert.equal((await json(`/api/finance/entries/${e2.body.entry.id}`, { method: 'DELETE' })).status, 200);
  });

  test('edit, refund and delete of the income reconcile a PENDING commission', async () => {
    const put = (patch) => json(`/api/finance/entries/${refEntry.id}`, { method: 'PUT', body: { ...refEntry, ...patch } });
    let u = await put({ gross_amount: 10, fee_amount: 0.6, net_amount: '' });
    assert.equal(u.status, 200, JSON.stringify(u.body));
    assert.equal((await partnerOf(cd.id)).partner.outstanding, 0.5, 'gross 10 -> 0.50');
    u = await put({ gross_amount: 5, fee_amount: 0.45, net_amount: '', payment_status: 'cancelled' });
    let p = await partnerOf(cd.id);
    assert.equal(p.partner.outstanding, 0, 'refunded -> nothing owed');
    const own = p.commissions.find((c) => c.entry_id === refEntry.id);
    assert.deepEqual([own.status, own.void_reason], ['void', 'refunded']);
    assert.equal((await json(`/api/finance/entries/${refEntry.id}/referral`, { method: 'PUT', body: { referral_partner_id: cd.id } })).status, 400,
      'no commission on cancelled income');
    u = await put({ gross_amount: 5, fee_amount: 0.45, net_amount: '', payment_status: 'paid' });
    p = await partnerOf(cd.id);
    assert.equal(p.partner.outstanding, 0.25, 'refund reversed -> owed again');
    // Form re-save with the same partner keeps it (no duplicate commission)
    u = await put({ gross_amount: 5, fee_amount: 0.45, net_amount: '', payment_status: 'paid', referral_partner_id: cd.id, commission_amount: '' });
    assert.equal(u.status, 200);
    assert.equal((await partnerOf(cd.id)).commissions.filter((c) => c.status !== 'void').length, 1);
    // delete a throwaway referred entry -> void
    const tmp = await json('/api/finance/entries', { method: 'POST', body: { gross_amount: 8, payment_status: 'paid', referral_partner_id: cd.id } });
    assert.equal((await partnerOf(cd.id)).partner.outstanding, 0.65);
    assert.equal((await json(`/api/finance/entries/${tmp.body.entry.id}`, { method: 'DELETE' })).status, 200);
    p = await partnerOf(cd.id);
    assert.equal(p.partner.outstanding, 0.25);
    assert.ok(p.commissions.some((c) => c.void_reason === 'entry_deleted' && c.entry_id === null && c.gross_amount === 8), 'kept as history');
  });

  let cryEntryId;
  test('a SYNCED Cry808 sale can be attributed without duplicating revenue; the sync never wipes it', async () => {
    feed.body = structuredClone(C);
    feed.body.entries.push({ id: 91, date: '2026-12-15', source_id: 1, title: null, url: 'https://cry808.com/article/1', client_name: 'Máté Blues',
      gross_amount: '5.00', fee_amount: '0.45', net_amount: '4.55', payment_status: 'paid', payout_status: 'not_ready', notes: null });
    await new Promise((r) => setTimeout(r, 5100));
    await sync();
    const before = await summary();
    const cry = (await json('/api/finance/transactions?business=cry808&type=income')).body.transactions;
    cryEntryId = cry.find((t) => t.client_name === 'Máté Blues').id;
    assert.equal((await json(`/api/finance/entries/${cryEntryId}`, { method: 'PUT', body: { gross_amount: 5 } })).status, 409, 'copy stays read-only');
    const a = await json(`/api/finance/entries/${cryEntryId}/referral`, { method: 'PUT', body: { referral_partner_id: cd.id } });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.deepEqual([+a.body.commission.amount, a.body.commission.entry_business], [0.25, 'cry808']);
    const after = await summary();
    assert.equal(after.totalNetRevenue, before.totalNetRevenue, 'no new revenue');
    assert.equal(after.referralOwed, 0.5);
    assert.equal((await json('/api/finance/summary?business=cry808')).body.referralOwed, 0.25);
    // unchanged resync keeps it; a changed gross on Cry808 flows through
    await new Promise((r) => setTimeout(r, 5100)); await sync();
    assert.equal((await partnerOf(cd.id)).partner.outstanding, 0.5);
    feed.body.entries.at(-1).gross_amount = '6.00';
    await new Promise((r) => setTimeout(r, 5100)); await sync();
    assert.equal((await partnerOf(cd.id)).partner.outstanding, 0.55);
    feed.body.entries.at(-1).gross_amount = '5.00';
    await new Promise((r) => setTimeout(r, 5100)); await sync();
    const row = (await json(`/api/finance/transactions?business=cry808&referral_partner_id=${cd.id}`)).body.transactions;
    assert.equal(row.length, 1); assert.equal(row[0].commission_amount, 0.25);
  });

  let payoutId;
  test('payout: threshold, exact amount, linked expense, no double counting, no duplicates', async () => {
    const owed = (await partnerOf(cd.id)).partner;
    assert.deepEqual([owed.outstanding, owed.eligible], [0.5, false]);
    let r = await json(`/api/finance/referral-partners/${cd.id}/payouts`, { method: 'POST', body: { amount: 0.5 } });
    assert.equal(r.status, 400); assert.match(r.body.message, /minimum/);
    // reach the $1.00 minimum: 0.50 + 5% of 10 = 1.00
    const big = await json('/api/finance/entries', { method: 'POST', body: { gross_amount: 10, payment_status: 'paid', referral_partner_id: cd.id } });
    const ready = (await partnerOf(cd.id)).partner;
    assert.deepEqual([ready.outstanding, ready.eligible, ready.progress], [1, true, 100]);
    const s0 = await summary();
    r = await json(`/api/finance/referral-partners/${cd.id}/payouts`, { method: 'POST', body: { amount: 0.75 } });
    assert.equal(r.status, 409, 'must pay exactly what is owed');
    r = await json(`/api/finance/referral-partners/${cd.id}/payouts`, { method: 'POST', body: { amount: '1.00', date: '2026-12-20', notes: 'first payout' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    payoutId = r.body.payout.id;
    assert.deepEqual([r.body.settled, r.body.payout.payment_method, r.body.expense.category, +r.body.expense.amount],
      [3, 'Zelle', 'commission', 1]);
    assert.deepEqual([r.body.partner.outstanding, r.body.partner.lifetime_paid, r.body.partner.lifetime_earned], [0, 1, 1]);
    const s1 = await summary();
    assert.equal(s1.referralOwed, 0);
    assert.equal(s1.lifetimeProfit, r2(s0.lifetimeProfit - 1), 'paid commission is now an expense');
    assert.equal(s1.adjustedProfit, s0.adjustedProfit, 'adjusted profit unchanged by paying -> counted once');
    // double submit
    r = await json(`/api/finance/referral-partners/${cd.id}/payouts`, { method: 'POST', body: { amount: '1.00' } });
    assert.equal(r.status, 409);
    // the linked expense is locked; manual commission expenses are refused
    const exp = (await json('/api/finance/transactions?category=commission')).body.transactions;
    assert.equal(exp.length, 1); assert.equal(exp[0].referral_partner_name, 'Countdown Entertainment'); assert.equal(exp[0].referral_payout_id, payoutId);
    assert.equal((await json(`/api/finance/expenses/${exp[0].id}`, { method: 'PUT', body: { name: 'x', amount: 0 } })).status, 409);
    assert.equal((await json(`/api/finance/expenses/${exp[0].id}`, { method: 'DELETE' })).status, 409);
    assert.equal((await json('/api/finance/expenses', { method: 'POST', body: { name: 'x', category: 'commission', amount: 1 } })).status, 400);
    assert.equal((await json(`/api/finance/transactions?referral_partner_id=${cd.id}&type=expense`)).body.transactions.length, 1, 'filter finds the payout expense');
    const hist = await partnerOf(cd.id);
    assert.equal(hist.payouts.length, 1); assert.equal(hist.payouts[0].commission_count, 3);
    assert.ok(hist.commissions.filter((c) => c.status === 'settled').every((c) => c.payout_id === payoutId));
    refEntry.big = big.body.entry;
  });

  test('settled commissions are never silently changed', async () => {
    const before = (await partnerOf(cd.id)).commissions.find((c) => c.entry_id === refEntry.id);
    assert.equal(before.status, 'settled');
    const u = await json(`/api/finance/entries/${refEntry.id}`, { method: 'PUT', body: { ...refEntry, gross_amount: 7, net_amount: '', payment_status: 'paid' } });
    assert.equal(u.status, 200);
    let c = (await partnerOf(cd.id)).commissions.find((x) => x.id === before.id);
    assert.deepEqual([c.status, c.amount, c.gross_amount], ['settled', 0.25, 5], 'amount untouched');
    assert.match(c.review_note, /changed after this commission was paid out/);
    assert.equal((await partnerOf(cd.id)).partner.review_count, 1);
    const ch = await json(`/api/finance/entries/${refEntry.id}/referral`, { method: 'PUT', body: { referral_partner_id: null } });
    assert.equal(ch.status, 409);
    // a refund on Cry808 after payout -> flagged, still settled
    feed.body.entries.at(-1).payment_status = 'cancelled';
    await new Promise((r) => setTimeout(r, 5100)); await sync();
    c = (await partnerOf(cd.id)).commissions.find((x) => x.entry_id === cryEntryId);
    assert.equal(c.status, 'settled'); assert.match(c.review_note, /refunded/);
    assert.equal((await json(`/api/finance/referral-commissions/${c.id}/reviewed`, { method: 'POST' })).status, 200);
    c = (await partnerOf(cd.id)).commissions.find((x) => x.entry_id === cryEntryId);
    assert.equal(c.review_note, null); assert.match(c.notes, /Reviewed/);
    assert.equal((await partnerOf(cd.id)).partner.outstanding, 0, 'still nothing owed');
  });

  test('undo a payout: commissions owed again (refunded ones void), expense removed', async () => {
    const s0 = await summary();
    const r = await json(`/api/finance/referral-payouts/${payoutId}`, { method: 'DELETE' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    // refEntry gross now 7 -> 0.35, Cry808 sale refunded -> void, big entry 0.50
    assert.equal(r.body.partner.outstanding, 0.85);
    assert.equal(r.body.partner.lifetime_paid, 0);
    assert.equal((await json('/api/finance/transactions?category=commission')).body.transactions.length, 0);
    const s1 = await summary();
    assert.equal(s1.lifetimeProfit, r2(s0.lifetimeProfit + 1));
    assert.equal((await json(`/api/finance/referral-payouts/${payoutId}`, { method: 'DELETE' })).status, 404);
  });

  test('partners: create, validate, unique names, inactive, delete only without history', async () => {
    let r = await json('/api/finance/referral-partners', { method: 'POST', body: { name: 'Test Partner', commission_rate: 7.5, min_payout: 20, payment_method: 'PayPal' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const tp = r.body.partner;
    assert.equal((await json('/api/finance/referral-partners', { method: 'POST', body: { name: 'test partner', commission_rate: 5 } })).status, 409);
    assert.equal((await json('/api/finance/referral-partners', { method: 'POST', body: { name: 'X', commission_rate: 101 } })).status, 400);
    assert.equal((await json('/api/finance/referral-partners', { method: 'POST', body: { name: 'X' } })).status, 400);
    await json(`/api/finance/referral-partners/${tp.id}`, { method: 'PUT', body: { ...tp, status: 'inactive' } });
    const e = await json('/api/finance/entries', { method: 'POST', body: { gross_amount: 4, payment_status: 'paid', referral_partner_id: tp.id } });
    assert.equal(e.status, 400, 'inactive partner cannot get new referrals');
    assert.equal((await json(`/api/finance/referral-partners/${tp.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await json(`/api/finance/referral-partners/${cd.id}`, { method: 'DELETE' })).status, 409, 'history is kept');
    assert.equal((await json('/api/finance/referral-partners/99999')).status, 404);
    // The minimum payout can be changed any time: $5, or $0 = no minimum (pay whenever anything is owed).
    const cur = (await partnerOf(cd.id)).partner;
    assert.ok(cur.outstanding > 0);
    let u = await json(`/api/finance/referral-partners/${cd.id}`, { method: 'PUT', body: { ...cur, min_payout: 5 } });
    assert.deepEqual([u.body.partner.min_payout, u.body.partner.eligible], [5, false]);
    u = await json(`/api/finance/referral-partners/${cd.id}`, { method: 'PUT', body: { ...cur, min_payout: 0 } });
    assert.deepEqual([u.body.partner.min_payout, u.body.partner.eligible, u.body.partner.progress], [0, true, 100]);
    const pay = await json(`/api/finance/referral-partners/${cd.id}/payouts`, { method: 'POST', body: { amount: cur.outstanding } });
    assert.equal(pay.status, 201, JSON.stringify(pay.body));
    assert.equal(pay.body.partner.lifetime_paid, cur.outstanding, 'what was sent is tracked');
  });
});

describe('finance feed validation', async () => {
  const { normalizeFeed } = await import('../utils/financeSync.js');
  const ok = { sources: [], entries: [], payouts: [], expenses: [] };
  test('accepts an empty feed, rejects broken ones', () => {
    assert.deepEqual(normalizeFeed(ok), ok);
    for (const bad of [null, {}, { ...ok, entries: [{ id: 'x', date: '2026-01-01' }] },
      { ...ok, expenses: [{ id: 1, name: 'x', amount: 'NaN', date: '2026-01-01' }] },
      { ...ok, payouts: [{ id: 1, amount: 1 }] },
      { ...ok, entries: [{ id: 1, date: '2026-01-01', source_id: -4 }] }]) {
      assert.throws(() => normalizeFeed(bad));
    }
  });
  test('long text is trimmed to the column sizes', () => {
    const n = normalizeFeed({ ...ok, sources: [{ id: 1, name: 'n'.repeat(500) }] });
    assert.equal(n.sources[0].name.length, 100); assert.equal(n.sources[0].fee_type, 'none');
  });
});
