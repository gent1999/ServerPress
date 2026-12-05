// Finance hub API: input parsing (always) + the whole route set against a THROWAWAY local
// PostgreSQL when TEST_DATABASE_URL is set (same harness as blog.test.js).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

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
  let child, base, out = '', token;
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|sp-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    const { default: pg } = await import('pg');
    const p = new pg.Pool({ connectionString: TEST_DB, ssl: false });
    await p.query(`DROP TABLE IF EXISTS finance_entries, finance_payouts, finance_expenses, finance_sources;
      DROP TABLE IF EXISTS admins;
      CREATE TABLE admins (id SERIAL PRIMARY KEY, username VARCHAR(255) UNIQUE NOT NULL, email VARCHAR(255) UNIQUE NOT NULL,
                           password VARCHAR(255) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await p.end();
    const port = 20000 + Math.floor(Math.random() * 2000);
    child = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url),
      env: { ...process.env, PORT: String(port), DATABASE_URL: TEST_DB, DATABASE_SSL: 'disable', TRUST_PROXY: '1', JWT_SECRET: 'test-only-' + 'f'.repeat(40),
             EMAIL_USER: 'dry@example.invalid', EMAIL_PASSWORD: 'x', OWNER_EMAIL: 'owner@example.invalid', EMAIL_DRY_RUN: '1',
             GOOGLE_SERVICE_ACCOUNT_KEY: '', GA_PROPERTY_ID: '', GSC_SITE_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
    base = `http://127.0.0.1:${port}`;
    const reg = await req('/api/auth/register', { method: 'POST', body: { username: 'finadmin', email: 'fin@example.invalid', password: 'correct-horse-battery' } });
    assert.ok([200, 201].includes(reg.status), out);
    token = (await (await req('/api/auth/login', { method: 'POST', body: { email: 'fin@example.invalid', password: 'correct-horse-battery' } })).json()).token;
    assert.ok(token);
  });
  after(() => child?.kill());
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
    assert.deepEqual(s.body.sources.map((x) => x.name), ['Genius Submissions', 'Guest Posts', 'Direct / Manual']);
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

  test('database errors are not leaked to the browser', async () => {
    const r = await json('/api/finance/entries', { method: 'POST', body: { title: 'x'.repeat(301) } });
    assert.equal(r.status, 400); assert.match(r.body.message, /too long/);
  });
});
