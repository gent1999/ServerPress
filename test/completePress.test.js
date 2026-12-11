// Complete Press Bundle (PluggPress side): input rules, lyrics preservation, the
// two emails, and -- with TEST_DATABASE_URL pointing at a THROWAWAY database --
// orders, payment verification through a MOCKED Stripe, duplicates, expiry,
// the finance entry, email claims and the admin endpoints. No network, no real
// Stripe, no real email.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const TEST_DB = process.env.TEST_DATABASE_URL;
const cp = await import('../utils/completePress.js');
const { parseOrder, parseLyrics, feeShareCents, checkSession } = cp;
const { buildCompletePressCustomerEmail, buildCompletePressOwnerEmail } = await import('../utils/completePressEmail.js');
const { createCompletePressRouter } = await import('../routes/completePress.js');

const REF = 'cp_' + '1'.repeat(32);
const LYRICS = '[Intro]\nYeah, yeah\n\n[Verse 1: Test Artist]\n  Indented line   with   spaces\nLine two\n\n\n[Chorus]\nHook <b>bold</b> & "quotes"\n';
const body = (over = {}, g = {}) => ({
  bundle_ref: REF, artistheat_submission_id: '3', artist_name: 'Test Artist', email: 'artist@example.invalid', title: 'Song Title',
  content: 'x'.repeat(60), spotify_url: 'https://open.spotify.com/track/abc', ...over,
  genius: { song_title: 'Genius Song', streaming_url: 'https://open.spotify.com/track/g', lyrics: LYRICS, ...g },
});
const msg = (fn) => { try { fn(); } catch (e) { return e.message; } return null; };

describe('Complete Press input', () => {
  test('valid order; artist name auto-filled for Genius; lyrics kept EXACTLY (CRLF -> LF only)', () => {
    const p = parseOrder(body());
    assert.equal(p.genius.artist_name, 'Test Artist');
    assert.equal(p.genius.lyrics, LYRICS);
    assert.equal(parseLyrics('[Verse]\r\n  a  \r\n\r\nb'), '[Verse]\n  a  \n\nb');
    assert.equal(parseOrder(body({}, { artist_name: 'Other Name' })).genius.artist_name, 'Other Name');
  });
  test('same song as the article: title + streaming link reused', () => {
    const p = parseOrder(body({}, { same_song_as_article: true, song_title: '', streaming_url: '' }));
    assert.equal(p.genius.song_title, 'Song Title');
    assert.equal(p.genius.streaming_url, 'https://open.spotify.com/track/abc');
  });
  test('required and invalid fields are refused', () => {
    assert.match(msg(() => parseOrder(body({}, { song_title: '' }))), /Song title is required/);
    assert.match(msg(() => parseOrder(body({}, { streaming_url: '' }))), /streaming link is required/);
    assert.match(msg(() => parseOrder(body({}, { lyrics: '  \n\n ' }))), /lyrics are required/);
    assert.match(msg(() => parseOrder(body({}, { lyrics: 'a'.repeat(50001) }))), /too long/);
    assert.match(msg(() => parseOrder(body({}, { streaming_url: 'javascript:alert(1)' }))), /http/);
    assert.match(msg(() => parseOrder(body({}, { genius_artist_url: 'not a url' }))), /valid link/);
    assert.match(msg(() => parseOrder(body({}, { release_date: '2026-02-30' }))), /date/);
    assert.match(msg(() => parseOrder(body({ bundle_ref: 'df_' + '1'.repeat(32) }))), /bundle reference/);
    assert.match(msg(() => parseOrder(body({ artistheat_submission_id: 'x' }))), /ArtistHeat/);
    assert.match(msg(() => parseOrder(body({ content: 'short' }))), /at least 50/);
    assert.match(msg(() => parseOrder(body({ spotify_url: '' }))), /streaming link is required/);
    assert.match(msg(() => parseOrder(body({ email: 'nope' }))), /Valid email/);
    assert.equal(parseOrder(body({}, { release_date: '2026-03-01', featured_artists: 'A, B', producer_credits: 'Prod X' })).genius.release_date, '2026-03-01');
  });
  test('fee split: three shares always add up to the ONE fee', () => {
    for (const f of [0, 1, 2, 74, 79, 100, 999]) assert.equal(['cry808', 'artistheat', 'pluggpress'].reduce((a, b) => a + feeShareCents(f, b), 0), f);
  });
});

const order = { id: 11, bundle_ref: REF, artistheat_submission_id: '3', stripe_session_id: null };
const paidSession = (over = {}) => ({
  id: 'cs_test_cp1aaaaaaaaaaaa', object: 'checkout.session', status: 'complete', payment_status: 'paid', currency: 'usd', payment_intent: 'pi_cp1',
  amount_subtotal: 1500, amount_total: 1620, total_details: { amount_tax: 120 },
  metadata: { source: 'server808', bundle: 'complete_press', bundle_ref: REF, submission_id: '41', artistheat_submission_id: '3', pluggpress_order_id: '11',
    image_url: 'https://media.cry808.test/cry808/submissions/a.png' },
  ...over,
});

describe('Complete Press session checks', () => {
  test('only OUR paid $15 (pre-tax) session for THIS order passes', () => {
    assert.equal(checkSession(paidSession(), order), null);
    assert.equal(checkSession(paidSession({ amount_total: 1500, total_details: { amount_tax: 0 } }), order), null);
    assert.equal(checkSession(paidSession({ amount_subtotal: 1000, amount_total: 1000, total_details: { amount_tax: 0 } }), order), 'wrong_amount');
    assert.equal(checkSession(paidSession({ amount_total: 1500 }), order), 'wrong_amount');
    assert.equal(checkSession(paidSession({ currency: 'eur' }), order), 'wrong_currency');
    assert.equal(checkSession(paidSession({ payment_status: 'unpaid' }), order), 'unpaid');
    assert.equal(checkSession(paidSession({ status: 'open', payment_status: 'unpaid' }), order), 'unpaid');
    assert.equal(checkSession(paidSession({ metadata: { ...paidSession().metadata, bundle: 'double_feature' } }), order), 'not_complete_press');
    assert.equal(checkSession(paidSession({ metadata: { ...paidSession().metadata, source: 'serverheat' } }), order), 'not_complete_press');
    assert.equal(checkSession(paidSession({ metadata: { ...paidSession().metadata, bundle_ref: 'cp_' + '2'.repeat(32) } }), order), 'order_mismatch');
    assert.equal(checkSession(paidSession({ metadata: { ...paidSession().metadata, artistheat_submission_id: '4' } }), order), 'order_mismatch');
    assert.equal(checkSession(paidSession(), { ...order, stripe_session_id: 'cs_test_other' }), 'session_mismatch');
    assert.equal(checkSession(paidSession(), null), 'unknown_order');
  });
});

const detail = {
  id: 11, bundle_ref: REF, customer_name: 'Test <Artist>', customer_email: 'artist@example.invalid', article_title: 'Song\r\nBcc: x@evil.test',
  article_content: 'Story <script>alert(1)</script>', spotify_url: 'https://open.spotify.com/track/abc', youtube_url: 'javascript:alert(1)',
  artistheat_submission_id: '3', cry808_submission_id: '41', artwork_url: 'https://media.cry808.test/a.png',
  subtotal_cents: 1500, tax_cents: 120, total_cents: 1620, stripe_session_id: 'cs_test_cp1aaaaaaaaaaaa', stripe_payment_intent: 'pi_cp1',
  genius: { artist_name: 'Test Artist', song_title: 'Genius Song', lyrics: LYRICS, producer_credits: 'Prod <X>', separate_artwork: false, artwork_url: 'https://media.cry808.test/a.png', streaming_url: 'https://open.spotify.com/track/g' },
};
describe('Complete Press emails', () => {
  test('customer: ONE email listing all three services + tax shown separately; escaped; no header injection', () => {
    const m = buildCompletePressCustomerEmail(detail);
    assert.ok(!/[\r\n]/.test(m.subject));
    for (const s of ['Cry808 article', 'ArtistHeat article', 'Genius lyrics page', '$15.00', 'Sales tax', '$1.20', '$16.20']) assert.ok(m.html.includes(s), s);
    assert.ok(m.html.includes('Test &lt;Artist&gt;') && !m.html.includes('<Artist>'));
    assert.ok(m.html.includes('#f59e0b'), 'PluggPress amber styling');
  });
  test('internal: articles, artwork, lyrics (formatting kept), credits, payment; nothing executable', () => {
    const m = buildCompletePressOwnerEmail(detail);
    assert.ok(!/[\r\n]/.test(m.subject));
    assert.ok(m.html.includes('white-space:pre-wrap'));
    assert.ok(m.html.includes('[Verse 1: Test Artist]\n  Indented line   with   spaces'), 'lyrics spacing + line breaks preserved');
    assert.ok(m.html.includes('Hook &lt;b&gt;bold&lt;/b&gt; &amp; &quot;quotes&quot;'));
    assert.ok(!m.html.includes('<script>') && !m.html.includes('href="javascript'));
    for (const s of ['Prod &lt;X&gt;', 'https://media.cry808.test/a.png', '#41', '#3', 'cs_test_cp1aaaaaaaaaaaa', 'Sales tax (not revenue)', 'Cry808 $5.00 · ArtistHeat $5.00 · PluggPress Genius $5.00']) assert.ok(m.html.includes(s), s);
  });
});

// ── Database + mocked Stripe ────────────────────────────────────────────────
function mockStripe() {
  const sessions = new Map();
  let fee = 79;
  let feeReady = true;
  const calls = { retrieve: 0, list: 0, pi: 0 };
  return {
    sessions, calls,
    setFee(f, ready = true) { fee = f; feeReady = ready; },
    checkout: { sessions: {
      async retrieve(id) { calls.retrieve++; const s = sessions.get(id); if (!s) { const e = new Error('No such session'); e.type = 'StripeInvalidRequestError'; throw e; } return structuredClone(s); },
      list() { calls.list++; const all = [...sessions.values()]; return (async function* () { for (const s of all) yield structuredClone(s); })(); },
    } },
    paymentIntents: { async retrieve() { calls.pi++; return { latest_charge: { balance_transaction: feeReady ? { fee } : null } }; } },
  };
}

describe('Complete Press against a throwaway database (mocked Stripe)', { skip: !TEST_DB && 'TEST_DATABASE_URL not set' }, () => {
  let pool, server, base, stripe;
  const sent = [];
  const ORIGIN = 'https://pluggpress.com';
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|sp-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: TEST_DB, ssl: false, max: 8 });
    await pool.query('DROP TABLE IF EXISTS genius_submissions, complete_press_orders');
    cp.resetTablesReadyForTests();
    const { ensureFinanceTables } = await import('../routes/finance.js');
    await ensureFinanceTables(pool);
    const has = await pool.query("SELECT 1 FROM finance_sources WHERE business = 'pluggpress' AND lower(name) = 'pluggpress.com'");
    if (!has.rowCount) await pool.query("INSERT INTO finance_sources (name, type) VALUES ('pluggpress.com', 'product_sale')");
    stripe = mockStripe();
    const app = express();
    app.use(express.json({ limit: '256kb' }));
    app.use('/api/complete-press', createCompletePressRouter({ db: pool, stripe, limits: false, adminAuth: (req, res, next) => (req.headers.authorization === 'Bearer admin' ? next() : res.status(401).json({})) }));
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}/api/complete-press`;
  });
  after(async () => {
    server?.close();
    await pool?.query("DELETE FROM finance_entries WHERE notes LIKE 'Complete Press Bundle:%'");
    await pool?.query('DROP TABLE IF EXISTS genius_submissions, complete_press_orders');
    await pool?.end();
  });

  const post = (path, b, { origin = ORIGIN, admin = false, method = 'POST' } = {}) => fetch(`${base}${path}`, {
    method, body: b == null ? undefined : JSON.stringify(b),
    headers: { 'Content-Type': 'application/json', Origin: origin, ...(admin ? { Authorization: 'Bearer admin' } : {}) },
  });
  const get = (path) => fetch(`${base}${path}`, { headers: { Authorization: 'Bearer admin' } });
  // Patch the emails module through applySession's default by intercepting via env (dry run) and a capture.
  process.env.EMAIL_USER = 'sender@example.invalid'; process.env.EMAIL_PASSWORD = 'x'; process.env.OWNER_EMAIL = 'owner@example.invalid';
  process.env.EMAIL_DRY_RUN = '1';
  const logs = [];
  const origLog = console.log;

  let orderId;
  test('order: created once (201), same retry -> same order (200), other site 403, bad input 400 -- nothing extra saved', async () => {
    const r = await post('/orders', body());
    assert.equal(r.status, 201, await r.clone().text());
    orderId = (await r.json()).orderId;
    const again = await post('/orders', body());
    assert.equal(again.status, 200); assert.equal((await again.json()).orderId, orderId);
    assert.equal((await post('/orders', body({ artistheat_submission_id: '99' }))).status, 409);
    assert.equal((await post('/orders', body({ bundle_ref: 'cp_' + '9'.repeat(32) }), { origin: 'https://cry808.com' })).status, 403);
    assert.equal((await post('/orders', body({ bundle_ref: 'cp_' + '9'.repeat(32) }, { lyrics: '' }))).status, 400);
    const n = await pool.query('SELECT count(*)::int AS n FROM complete_press_orders');
    assert.equal(n.rows[0].n, 1);
    const g = (await pool.query('SELECT lyrics, payment_status, artist_name FROM genius_submissions WHERE order_id = $1', [orderId])).rows[0];
    assert.equal(g.lyrics, LYRICS, 'lyrics stored byte-for-byte');
    assert.deepEqual([g.payment_status, g.artist_name], ['pending', 'Test Artist']);
  });

  test('confirm: unknown / malformed sessions refused; open session -> processing; nothing paid', async () => {
    assert.equal((await post('/confirm', { session_id: 'nope' })).status, 400);
    assert.equal((await post('/confirm', { session_id: 'cs_test_missing0000' })).status, 404);
    const s = paidSession({ id: 'cs_test_open000001', status: 'open', payment_status: 'unpaid', metadata: { ...paidSession().metadata, pluggpress_order_id: orderId } });
    stripe.sessions.set(s.id, s);
    assert.equal((await (await post('/confirm', { session_id: s.id })).json()).status, 'processing');
    assert.equal((await pool.query('SELECT payment_status FROM complete_press_orders WHERE id = $1', [orderId])).rows[0].payment_status, 'pending');
    stripe.sessions.delete(s.id);
  });

  test('wrong amount / tampered metadata never mark the order paid', async () => {
    const bad = [
      paidSession({ id: 'cs_test_bad0000001', amount_subtotal: 1000, amount_total: 1000, total_details: { amount_tax: 0 } }),
      paidSession({ id: 'cs_test_bad0000002', metadata: { ...paidSession().metadata, artistheat_submission_id: '999' } }),
      paidSession({ id: 'cs_test_bad0000003', metadata: { ...paidSession().metadata, source: 'serverheat' } }),
    ];
    for (const s of bad) {
      s.metadata.pluggpress_order_id = orderId;
      stripe.sessions.set(s.id, s);
      assert.equal((await (await post('/confirm', { session_id: s.id })).json()).status, 'unverified', s.id);
      stripe.sessions.delete(s.id);
    }
    assert.equal((await pool.query('SELECT payment_status FROM complete_press_orders WHERE id = $1', [orderId])).rows[0].payment_status, 'pending');
  });

  test('paid: concurrent confirm + reconcile -> order + Genius paid ONCE, ONE finance entry, ONE of each email', async () => {
    const s = paidSession({ metadata: { ...paidSession().metadata, pluggpress_order_id: orderId, genius_image_url: 'https://media.cry808.test/cry808/submissions/g.png' } });
    stripe.sessions.set(s.id, s);
    console.log = (...a) => { logs.push(a.join(' ')); };
    try {
      const results = await Promise.all([
        post('/confirm', { session_id: s.id }).then((r) => r.json()),
        post('/confirm', { session_id: s.id }).then((r) => r.json()),
        cp.reconcileCompletePress({ db: pool, stripe, log: { log() {}, warn() {}, error() {} } }),
        post('/confirm', { session_id: s.id }).then((r) => r.json()),
      ]);
      assert.deepEqual([results[0].status, results[1].status, results[3].status], ['paid', 'paid', 'paid'], JSON.stringify(results));
    } finally { console.log = origLog; }
    const o = (await pool.query('SELECT * FROM complete_press_orders WHERE id = $1', [orderId])).rows[0];
    assert.deepEqual([o.payment_status, o.subtotal_cents, o.tax_cents, o.total_cents, o.fee_cents, String(o.cry808_submission_id), o.stripe_session_id, o.stripe_payment_intent],
      ['paid', 1500, 120, 1620, 79, '41', 'cs_test_cp1aaaaaaaaaaaa', 'pi_cp1']);
    assert.ok(o.emails_sent_at && o.owner_email_sent_at && o.finance_entry_id);
    assert.equal(o.artwork_url, 'https://media.cry808.test/cry808/submissions/a.png', 'shared artwork stored once');
    const g = (await pool.query('SELECT payment_status, artwork_url FROM genius_submissions WHERE order_id = $1', [orderId])).rows[0];
    assert.equal(g.payment_status, 'paid');
    assert.equal(g.artwork_url, 'https://media.cry808.test/cry808/submissions/a.png', 'reuses the article artwork (separate_artwork false)');
    const fe = (await pool.query("SELECT * FROM finance_entries WHERE notes LIKE 'Complete Press Bundle:%'")).rows;
    assert.equal(fe.length, 1);
    assert.deepEqual([fe[0].business, fe[0].gross_amount, fe[0].fee_amount, fe[0].net_amount, fe[0].payment_status], ['pluggpress', '5.00', '0.27', '4.73', 'paid']);
    assert.match(fe[0].notes, /sales tax \$1\.20 collected separately, not revenue/);
    assert.match(fe[0].notes, /Cry808 \$0\.26, ArtistHeat \$0\.26, PluggPress \$0\.27/);
    const mails = logs.filter((l) => l.includes('Complete Press') && l.includes('EMAIL_DRY_RUN'));
    assert.equal(mails.filter((l) => l.includes('customer email')).length, 1);
    assert.equal(mails.filter((l) => l.includes('owner email')).length, 1);
  });

  test('a later expired event or replay never un-pays it; consolidated view = $15 gross, fee once, tax excluded', async () => {
    const r = await cp.applySession({ db: pool, stripe, session: paidSession({ status: 'expired', payment_status: 'unpaid', metadata: { ...paidSession().metadata, pluggpress_order_id: orderId } }) });
    assert.equal(r, 'not_pending');
    assert.equal(await cp.applySession({ db: pool, stripe, session: paidSession({ metadata: { ...paidSession().metadata, pluggpress_order_id: orderId } }) }), 'duplicate');
    // Simulate the two synced copies from the Cry808 + ArtistHeat hubs (what utils/financeSync.js brings in).
    await pool.query(`INSERT INTO finance_entries (title, gross_amount, fee_amount, net_amount, payment_status, notes, business, external_id) VALUES
      ('Song Title', 5.00, 0.26, 4.74, 'paid', 'Complete Press Bundle: Cry808 share', 'cry808', 990001),
      ('Song Title', 5.00, 0.26, 4.74, 'paid', 'Complete Press Bundle: ArtistHeat share', 'artistheat', 990002)`);
    const t = (await pool.query("SELECT sum(gross_amount)::text g, sum(fee_amount)::text f, sum(net_amount)::text n, count(*)::int c FROM finance_entries WHERE notes LIKE 'Complete Press Bundle:%'")).rows[0];
    assert.deepEqual(t, { g: '15.00', f: '0.79', n: '14.21', c: 3 });
    await pool.query('DELETE FROM finance_entries WHERE external_id IN (990001, 990002)');
  });

  test('fee not ready yet: paid now, finance entry added on a later pass (still exactly one)', async () => {
    const ref = 'cp_' + '3'.repeat(32);
    const id = (await (await post('/orders', body({ bundle_ref: ref, artistheat_submission_id: '5' }, { separate_artwork: true }))).json()).orderId;
    const s = paidSession({ id: 'cs_test_cp2aaaaaaaaaaaa', payment_intent: 'pi_cp2', metadata: { ...paidSession().metadata, bundle_ref: ref, artistheat_submission_id: '5', pluggpress_order_id: id, genius_image_url: 'https://media.cry808.test/g2.png' } });
    stripe.sessions.set(s.id, s);
    stripe.setFee(80, false);
    assert.equal(await cp.applySession({ db: pool, stripe, session: s, log: { warn() {}, error() {} } }), 'paid_finance_pending');
    let o = (await pool.query('SELECT finance_entry_id, payment_status FROM complete_press_orders WHERE id = $1', [id])).rows[0];
    assert.deepEqual([o.payment_status, o.finance_entry_id], ['paid', null]);
    stripe.setFee(80, true);
    await cp.reconcileCompletePress({ db: pool, stripe, log: { log() {}, warn() {}, error() {} } });
    await cp.reconcileCompletePress({ db: pool, stripe, log: { log() {}, warn() {}, error() {} } });
    o = (await pool.query('SELECT finance_entry_id, fee_cents FROM complete_press_orders WHERE id = $1', [id])).rows[0];
    assert.ok(o.finance_entry_id); assert.equal(o.fee_cents, 80);
    const fe = (await pool.query("SELECT fee_amount FROM finance_entries WHERE notes LIKE '%Order #' || $1", [id])).rows;
    assert.deepEqual(fe.map((x) => x.fee_amount), ['0.26']);
    const g = (await pool.query('SELECT artwork_url FROM genius_submissions WHERE order_id = $1', [id])).rows[0];
    assert.equal(g.artwork_url, 'https://media.cry808.test/g2.png', 'separate Genius artwork');
  });

  test('email failure releases only that email; the retry sends it once, the other is never re-sent', async () => {
    const ref = 'cp_' + '4'.repeat(32);
    const id = (await (await post('/orders', body({ bundle_ref: ref, artistheat_submission_id: '6' }))).json()).orderId;
    const s = paidSession({ id: 'cs_test_cp3aaaaaaaaaaaa', metadata: { ...paidSession().metadata, bundle_ref: ref, artistheat_submission_id: '6', pluggpress_order_id: id } });
    const calls = [];
    let failOwner = true;
    const sendEmails = async (o, which) => { calls.push(which); if (which === 'owner' && failOwner) throw new Error('smtp down'); };
    await cp.applySession({ db: pool, stripe, session: s, sendEmails, log: { warn() {}, error() {} } });
    failOwner = false;
    await cp.applySession({ db: pool, stripe, session: s, sendEmails, log: { warn() {}, error() {} } });
    await cp.applySession({ db: pool, stripe, session: s, sendEmails, log: { warn() {}, error() {} } });
    assert.deepEqual(calls, ['customer', 'owner', 'owner']);
  });

  test('canceled / expired checkout: order + Genius part marked expired, never paid', async () => {
    const ref = 'cp_' + '5'.repeat(32);
    const id = (await (await post('/orders', body({ bundle_ref: ref, artistheat_submission_id: '7' }))).json()).orderId;
    const s = paidSession({ id: 'cs_test_cp4aaaaaaaaaaaa', status: 'expired', payment_status: 'unpaid', metadata: { ...paidSession().metadata, bundle_ref: ref, artistheat_submission_id: '7', pluggpress_order_id: id } });
    stripe.sessions.set(s.id, s);
    await cp.reconcileCompletePress({ db: pool, stripe, log: { log() {}, warn() {}, error() {} } });
    const o = (await pool.query('SELECT o.payment_status, g.payment_status AS g FROM complete_press_orders o JOIN genius_submissions g ON g.order_id = o.id WHERE o.id = $1', [id])).rows[0];
    assert.deepEqual(o, { payment_status: 'expired', g: 'expired' });
    assert.equal((await (await post('/confirm', { session_id: s.id })).json()).status, 'expired');
  });

  test('admin: auth required; list, detail with complete lyrics, independent service status + links', async () => {
    assert.equal((await fetch(`${base}/admin/orders`)).status, 401);
    const list = await (await get('/admin/orders')).json();
    assert.ok(list.orders.length >= 3 && list.orders.every((o) => o.payment_status === 'paid'));
    assert.equal((await (await get('/admin/orders?payment=all')).json()).orders.length, 4);
    assert.equal((await (await get('/admin/orders?payment=all&q=genius%20song')).json()).orders.length, 4);
    assert.equal((await get('/admin/orders?payment=bogus')).status, 400);
    const d = (await (await get(`/admin/orders/${orderId}`)).json()).order;
    assert.equal(d.genius.lyrics, LYRICS);
    assert.equal((await get('/admin/orders/99999')).status, 404);
    const put = (svc, b) => post(`/admin/orders/${orderId}/services/${svc}`, b, { admin: true, method: 'PUT' });
    assert.equal((await put('genius', { status: 'completed', url: 'https://genius.com/Test-artist-genius-song-lyrics' })).status, 200);
    assert.equal((await put('cry808', { status: 'in_progress' })).status, 200);
    assert.equal((await put('genius', { status: 'done' })).status, 400);
    assert.equal((await put('genius', { status: 'completed', url: 'javascript:x' })).status, 400);
    assert.equal((await put('other', { status: 'completed' })).status, 400);
    const after = (await (await get(`/admin/orders/${orderId}`)).json()).order;
    assert.deepEqual([after.genius.fulfillment_status, after.genius.genius_url, after.cry808_status, after.artistheat_status],
      ['completed', 'https://genius.com/Test-artist-genius-song-lyrics', 'in_progress', 'pending']);
    assert.ok(after.genius.completed_at);
    assert.equal((await post(`/admin/orders/${orderId}/verify`, {}, { admin: true })).status, 200);
  });
});
