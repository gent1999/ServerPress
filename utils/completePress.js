import fs from 'node:fs';
import pool from '../config/db.js';
import { ensureFinanceTables } from '../routes/finance.js';
import { sendCompletePressEmails } from './completePressEmail.js';

// Complete Press Bundle -- PluggPress side ($15 before tax: Cry808 article +
// ArtistHeat article + Genius lyrics page, ONE Stripe payment).
//
//   1. browser -> ServerHeat  POST /api/bundles/complete-press   pending ArtistHeat row + cp_ reference
//   2. browser -> ServerPress POST /api/complete-press/orders    pending parent order + Genius submission (here)
//   3. browser -> Server808   POST /api/bundles/complete-press/checkout
//                             pending Cry808 row, artwork uploaded ONCE, ONE taxed Checkout Session
//                             (metadata: bundle_ref, the three ids, the artwork URLs)
//   4. Stripe -> the Cry808 and ArtistHeat webhooks mark their rows paid ($5 each + their finance entry).
//      This backend verifies the SAME session through the Stripe API (never trusts the browser):
//        - POST /api/complete-press/confirm {session_id} from the success page, and
//        - a periodic reconcile of recent sessions (customers who close the tab).
//      First verification (conditional UPDATE) -> order + Genius part paid, ONE PluggPress
//      finance entry ($5 gross, its share of the ONE Stripe fee), then the ONE customer
//      confirmation + ONE internal notification.
// Sales tax is stored on the order only; it is never revenue.

export const BUNDLE_KIND = 'complete_press';
export const BUNDLE_SOURCE = 'server808';
export const PRICE_CENTS = 1500;
export const SHARE_CENTS = 500;
export const CURRENCY = 'usd';
export const COMPLETE_PRESS_REF = /^cp_[0-9a-f]{32}$/;
export const SERVICES = ['cry808', 'artistheat', 'genius'];
export const FULFILLMENT = ['pending', 'in_progress', 'completed'];
const ID = /^\d{1,18}$/;

/** One Stripe fee, split once: Cry808 + ArtistHeat a third each (to the cent), PluggPress the rest. */
export function feeShareCents(feeCents, business) {
  const fee = Math.max(0, Math.round(Number(feeCents) || 0));
  const third = Math.round(fee / 3);
  if (business === 'cry808' || business === 'artistheat') return third;
  if (business === 'pluggpress') return fee - 2 * third;
  throw new Error(`unknown business ${business}`);
}

// ── Input ────────────────────────────────────────────────────────────────────
export class InputError extends Error {}
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
function text(v, name, { max, min = 0, required = false } = {}) {
  const s = str(v).trim();
  if (!s) { if (required) throw new InputError(`${name} is required`); return null; }
  if (s.length < min) throw new InputError(`${name} must be at least ${min} characters`);
  if (s.length > max) throw new InputError(`${name} is too long (max ${max} characters)`);
  return s;
}
export function httpUrl(v, name, { required = false, max = 500 } = {}) {
  const s = text(v, name, { max, required });
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { throw new InputError(`${name} must be a valid link`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new InputError(`${name} must be an http(s) link`);
  return s;
}
function dateOnly(v, name) {
  const s = str(v).trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new InputError(`${name} must be a date`);
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new InputError(`${name} must be a date`);
  return s;
}
/**
 * Lyrics are kept EXACTLY as typed -- line breaks, blank lines, spacing and
 * [Section] headers. Only Windows line endings are normalised to "\n".
 */
export function parseLyrics(v) {
  const s = str(v).replace(/\r\n?/g, '\n');
  if (!s.trim()) throw new InputError('Complete lyrics are required');
  if (s.length > 50000) throw new InputError('Lyrics are too long (max 50,000 characters)');
  return s;
}

/** Validates the order body (same article rules as the Cry808 / ArtistHeat bundle routes). */
export function parseOrder(body = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const bundleRef = str(b.bundle_ref).trim();
  if (!COMPLETE_PRESS_REF.test(bundleRef)) throw new InputError('Invalid bundle reference');
  const ahId = str(b.artistheat_submission_id).trim();
  if (!ID.test(ahId)) throw new InputError('Invalid ArtistHeat submission');
  const email = text(b.email, 'Email', { max: 255, required: true });
  if (!/^[^\s@<>"'()[\]\\,;:]+@[^\s@<>"'()[\]\\,;:]+\.[^\s@<>"'()[\]\\,;:]+$/.test(email)) throw new InputError('Valid email is required');
  const article = {
    customer_name: text(b.artist_name, 'Artist name', { max: 255, required: true }),
    customer_email: email,
    article_title: text(b.title, 'Song or project title', { max: 500, required: true }),
    article_content: text(b.content, 'Story', { max: 10000, min: 50, required: true }),
    genre: text(b.genre, 'Genre', { max: 100 }),
    instagram_url: text(b.instagram_url, 'Instagram', { max: 200 }),
    youtube_url: httpUrl(b.youtube_url, 'YouTube link'),
    spotify_url: httpUrl(b.spotify_url, 'Spotify link'),
    soundcloud_url: httpUrl(b.soundcloud_url, 'SoundCloud link'),
    apple_music_url: httpUrl(b.apple_music_url, 'Apple Music link'),
  };
  if (!article.youtube_url && !article.spotify_url && !article.soundcloud_url && !article.apple_music_url) {
    throw new InputError('At least one streaming link is required');
  }
  const g = b.genius && typeof b.genius === 'object' ? b.genius : {};
  const sameSong = g.same_song_as_article === true;
  const genius = {
    artist_name: text(g.artist_name, 'Genius artist name', { max: 255 }) || article.customer_name,
    song_title: sameSong ? article.article_title : text(g.song_title, 'Song title', { max: 500, required: true }),
    featured_artists: text(g.featured_artists, 'Featured artists', { max: 500 }),
    producer_credits: text(g.producer_credits, 'Producer credits', { max: 1000 }),
    release_date: dateOnly(g.release_date, 'Release date'),
    genius_artist_url: httpUrl(g.genius_artist_url, 'Genius artist profile link'),
    streaming_url: sameSong
      ? (httpUrl(g.streaming_url, 'Song streaming link') || article.spotify_url || article.apple_music_url || article.youtube_url || article.soundcloud_url)
      : httpUrl(g.streaming_url, 'Song streaming link', { required: true }),
    lyrics: parseLyrics(g.lyrics),
    additional_info: text(g.additional_info, 'Additional credits or information', { max: 5000 }),
    same_song_as_article: sameSong,
    separate_artwork: g.separate_artwork === true,
  };
  return { bundleRef, artistheatSubmissionId: ahId, article, genius };
}

// ── Tables ───────────────────────────────────────────────────────────────────
let tablesReady = false;
export async function ensureCompletePressTables(db = pool) {
  if (tablesReady || !db) return;
  const sql = fs.readFileSync(new URL('../migrations/complete-press.sql', import.meta.url), 'utf8');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('pluggpress_complete_press_schema'))");
    await client.query(sql);
    await client.query('COMMIT');
    tablesReady = true;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
export function resetTablesReadyForTests() { tablesReady = false; }

/** Creates the pending order + its Genius submission. Retrying the same reference is a no-op. */
export async function createOrder(db, parsed) {
  await ensureCompletePressTables(db);
  const { bundleRef, artistheatSubmissionId: ah, article: a, genius: g } = parsed;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO complete_press_orders (bundle_ref, customer_name, customer_email, article_title, article_content, genre, instagram_url,
                                          youtube_url, spotify_url, soundcloud_url, apple_music_url, artistheat_submission_id, subtotal_cents)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (bundle_ref) DO NOTHING
       RETURNING id`,
      [bundleRef, a.customer_name, a.customer_email, a.article_title, a.article_content, a.genre, a.instagram_url,
       a.youtube_url, a.spotify_url, a.soundcloud_url, a.apple_music_url, ah, PRICE_CENTS]
    );
    if (!ins.rows[0]) {
      await client.query('ROLLBACK');
      const { rows } = await db.query('SELECT id, artistheat_submission_id, payment_status FROM complete_press_orders WHERE bundle_ref = $1', [bundleRef]);
      const o = rows[0];
      // Same browser retrying the same step: hand back the same order (never a second one).
      if (o && String(o.artistheat_submission_id) === ah && o.payment_status === 'pending') return { id: o.id, created: false };
      const err = new InputError('This order was already submitted');
      err.status = 409;
      throw err;
    }
    const id = ins.rows[0].id;
    await client.query(
      `INSERT INTO genius_submissions (order_id, artist_name, song_title, featured_artists, producer_credits, release_date, genius_artist_url,
                                       streaming_url, lyrics, additional_info, same_song_as_article, separate_artwork)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, g.artist_name, g.song_title, g.featured_artists, g.producer_credits, g.release_date, g.genius_artist_url,
       g.streaming_url, g.lyrics, g.additional_info, g.same_song_as_article, g.separate_artwork]
    );
    await client.query('COMMIT');
    return { id, created: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ── Payment verification ─────────────────────────────────────────────────────
/**
 * Checks a Checkout Session (as returned by the Stripe API) against our order.
 * @returns {string|null} null when it is OUR paid Complete Press session, else a reason.
 */
export function checkSession(session, order) {
  const md = session?.metadata || {};
  if (md.source !== BUNDLE_SOURCE || md.bundle !== BUNDLE_KIND) return 'not_complete_press';
  if (!order) return 'unknown_order';
  if (String(md.pluggpress_order_id) !== String(order.id) || md.bundle_ref !== order.bundle_ref) return 'order_mismatch';
  if (String(md.artistheat_submission_id) !== String(order.artistheat_submission_id)) return 'order_mismatch';
  if (order.stripe_session_id && order.stripe_session_id !== session.id) return 'session_mismatch';
  if (session.status !== 'complete' || session.payment_status !== 'paid') return 'unpaid';
  if (String(session.currency || '').toLowerCase() !== CURRENCY) return 'wrong_currency';
  const tax = Number(session.total_details?.amount_tax ?? 0);
  if (session.amount_subtotal !== PRICE_CENTS || session.amount_total !== PRICE_CENTS + tax) return 'wrong_amount';
  return null;
}

const httpOrNull = (v) => { try { const u = new URL(String(v)); return /^https?:$/.test(u.protocol) ? String(v) : null; } catch { return null; } };
const piId = (s) => (typeof s.payment_intent === 'string' ? s.payment_intent : s.payment_intent?.id || null);

export async function stripeFeeCents(stripe, session) {
  const id = piId(session);
  if (!id) throw new Error('no payment intent on the session');
  const pi = await stripe.paymentIntents.retrieve(id, { expand: ['latest_charge.balance_transaction'] });
  const bt = pi.latest_charge?.balance_transaction;
  if (!bt || typeof bt !== 'object' || !Number.isFinite(bt.fee)) throw new Error('balance transaction not available yet');
  return bt.fee;
}

const loadOrder = async (db, id) => (await db.query('SELECT * FROM complete_press_orders WHERE id = $1', [id])).rows[0] || null;

/**
 * Applies a session that Stripe returned. Every step is idempotent:
 *   paid      -> mark order + Genius part paid (once), finance entry (once), emails (once)
 *   expired   -> mark a still-pending order expired
 * @returns {Promise<string>} outcome
 */
export async function applySession({ db, stripe, session, sendEmails = sendCompletePressEmails, log = console }) {
  await ensureCompletePressTables(db);
  const md = session?.metadata || {};
  if (md.source !== BUNDLE_SOURCE || md.bundle !== BUNDLE_KIND) return 'not_complete_press';
  if (!ID.test(String(md.pluggpress_order_id ?? ''))) return 'unknown_order';
  const order = await loadOrder(db, md.pluggpress_order_id);

  if (session.status === 'expired') {
    const reason = checkSession({ ...session, status: 'complete', payment_status: 'paid' }, order);
    if (reason && reason !== 'wrong_amount' && reason !== 'wrong_currency') return reason;
    const { rowCount } = await db.query(
      `WITH o AS (UPDATE complete_press_orders SET payment_status = 'expired', updated_at = now()
                   WHERE id = $1 AND payment_status = 'pending' RETURNING id)
       UPDATE genius_submissions SET payment_status = 'expired', updated_at = now() WHERE order_id IN (SELECT id FROM o)`,
      [order.id]
    );
    return rowCount ? 'expired' : 'not_pending';
  }

  const reason = checkSession(session, order);
  if (reason) return reason;

  // 1. paid (conditional: concurrent confirm + reconcile change it once)
  const tax = Number(session.total_details?.amount_tax ?? 0);
  const imageUrl = httpOrNull(md.image_url);
  const geniusImageUrl = httpOrNull(md.genius_image_url);
  const cry808Id = ID.test(String(md.submission_id ?? '')) ? String(md.submission_id) : null;
  const marked = await db.query(
    `WITH o AS (
       UPDATE complete_press_orders
          SET payment_status = 'paid', paid_at = now(), updated_at = now(),
              stripe_session_id = $2, stripe_payment_intent = $3, subtotal_cents = $4, tax_cents = $5, total_cents = $6,
              cry808_submission_id = $7, artwork_url = $8
        WHERE id = $1 AND payment_status <> 'paid' AND (stripe_session_id IS NULL OR stripe_session_id = $2)
        RETURNING id
     )
     UPDATE genius_submissions g
        SET payment_status = 'paid', updated_at = now(),
            artwork_url = CASE WHEN g.separate_artwork AND $9::text IS NOT NULL THEN $9::text ELSE $8::text END
      WHERE g.order_id IN (SELECT id FROM o)
      RETURNING g.id`,
    [order.id, session.id, piId(session), session.amount_subtotal, tax, session.amount_total, cry808Id, imageUrl, geniusImageUrl]
  );
  const firstTime = marked.rowCount > 0;

  // 2. PluggPress finance entry (once; retried by the next confirm/reconcile if the fee is not ready yet)
  let financeOk = true;
  try { await ensureFinanceEntry({ db, stripe, orderId: order.id, session }); } catch (e) {
    financeOk = false;
    log.warn?.(`Complete Press order ${order.id}: finance entry deferred (${e.message})`);
  }
  // 3. the ONE customer confirmation + the ONE internal notification
  try { await ensureEmails({ db, orderId: order.id, sendEmails }); } catch (e) {
    log.error?.(`Complete Press order ${order.id}: emails failed, will retry (${e.message})`);
  }
  return firstTime ? (financeOk ? 'paid' : 'paid_finance_pending') : 'duplicate';
}

export async function ensureFinanceEntry({ db, stripe, orderId, session }) {
  const pre = await loadOrder(db, orderId);
  if (!pre || pre.payment_status !== 'paid' || pre.finance_entry_id) return pre?.finance_entry_id ?? null;
  const fee = await stripeFeeCents(stripe, session);
  await ensureFinanceTables(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT o.*, g.artist_name AS g_artist, g.song_title FROM complete_press_orders o JOIN genius_submissions g ON g.order_id = o.id WHERE o.id = $1 FOR UPDATE OF o', [orderId]);
    const o = rows[0];
    if (!o || o.payment_status !== 'paid' || o.finance_entry_id) { await client.query('ROLLBACK'); return o?.finance_entry_id ?? null; }
    const share = feeShareCents(fee, 'pluggpress');
    const d = (c) => (c / 100).toFixed(2);
    const src = await client.query(
      "SELECT id FROM finance_sources WHERE business = 'pluggpress' AND lower(name) = 'pluggpress.com' ORDER BY id LIMIT 1"
    );
    const notes = `Complete Press Bundle: Genius lyrics page share $${d(SHARE_CENTS)} of $${d(PRICE_CENTS)}. One Stripe payment (${o.stripe_payment_intent || o.stripe_session_id}); Stripe fee $${d(fee)} split once (Cry808 $${d(feeShareCents(fee, 'cry808'))}, ArtistHeat $${d(feeShareCents(fee, 'artistheat'))}, PluggPress $${d(share)}); sales tax $${d(o.tax_cents || 0)} collected separately, not revenue. Order #${o.id}`;
    const e = await client.query(
      `INSERT INTO finance_entries (date, source_id, title, client_name, gross_amount, fee_amount, net_amount, payment_status, payout_status, notes, business)
       VALUES (CURRENT_DATE, $1, $2, $3, $4, $5, $6, 'paid', 'not_ready', $7, 'pluggpress') RETURNING id`,
      [src.rows[0]?.id ?? null, `Genius lyrics page: ${o.g_artist} - ${o.song_title}`, o.customer_name, d(SHARE_CENTS), d(share), d(SHARE_CENTS - share), notes]
    );
    await client.query('UPDATE complete_press_orders SET finance_entry_id = $2, fee_cents = $3, updated_at = now() WHERE id = $1', [orderId, e.rows[0].id, fee]);
    await client.query('COMMIT');
    return e.rows[0].id;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Each of the two emails is claimed (conditional UPDATE) before it is sent, so
 * concurrent confirm/reconcile runs send it at most once; a failed send
 * releases only its own claim so a later run retries just that email.
 * emails_sent_at = customer confirmation, owner_email_sent_at = internal notification.
 */
export async function ensureEmails({ db, orderId, sendEmails = sendCompletePressEmails }) {
  let detail = null;
  let failure = null;
  for (const [which, col] of [['customer', 'emails_sent_at'], ['owner', 'owner_email_sent_at']]) {
    const claim = await db.query(
      `UPDATE complete_press_orders SET ${col} = now() WHERE id = $1 AND payment_status = 'paid' AND ${col} IS NULL RETURNING id`,
      [orderId]
    );
    if (!claim.rowCount) continue;
    try {
      detail ??= await orderDetail(db, orderId);
      await sendEmails(detail, which);
    } catch (e) {
      await db.query(`UPDATE complete_press_orders SET ${col} = NULL WHERE id = $1`, [orderId]).catch(() => {});
      failure ??= e;
    }
  }
  if (failure) throw failure;
}

export async function orderDetail(db, id) {
  await ensureCompletePressTables(db);
  const { rows } = await db.query(
    `SELECT o.*, row_to_json(g) AS genius
       FROM complete_press_orders o LEFT JOIN genius_submissions g ON g.order_id = o.id
      WHERE o.id = $1`, [id]);
  return rows[0] || null;
}

/** Re-reads recent Complete Press sessions FROM STRIPE and applies each (idempotent). */
export async function reconcileCompletePress({ db, stripe, days = 3, sendEmails, log = console }) {
  await ensureCompletePressTables(db);
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const results = [];
  for await (const s of stripe.checkout.sessions.list({ created: { gte: since }, limit: 100 })) {
    const md = s.metadata || {};
    if (md.source !== BUNDLE_SOURCE || md.bundle !== BUNDLE_KIND) continue;
    if (s.status === 'open') { results.push({ session: s.id, outcome: 'still_open' }); continue; }
    const outcome = await applySession({ db, stripe, session: s, sendEmails, log });
    results.push({ session: s.id, order: md.pluggpress_order_id, outcome });
  }
  // Paid orders whose finance entry / emails were deferred.
  const { rows: due } = await db.query(
    "SELECT id, stripe_session_id FROM complete_press_orders WHERE payment_status = 'paid' AND (finance_entry_id IS NULL OR emails_sent_at IS NULL OR owner_email_sent_at IS NULL) AND stripe_session_id IS NOT NULL"
  );
  for (const o of due) {
    const session = await stripe.checkout.sessions.retrieve(o.stripe_session_id);
    results.push({ order: String(o.id), outcome: await applySession({ db, stripe, session, sendEmails, log }) });
  }
  // Orders whose browser never reached Stripe.
  const { rowCount } = await db.query(
    `WITH o AS (UPDATE complete_press_orders SET payment_status = 'abandoned', updated_at = now()
                 WHERE payment_status = 'pending' AND stripe_session_id IS NULL AND created_at < now() - interval '48 hours' RETURNING id)
     UPDATE genius_submissions SET payment_status = 'abandoned', updated_at = now() WHERE order_id IN (SELECT id FROM o)`
  );
  if (rowCount) results.push({ outcome: `abandoned ${rowCount} order(s) that never reached checkout` });
  return results;
}

/** Periodic reconcile (minutes from COMPLETE_PRESS_RECONCILE_MINUTES, default 2; 0 = off). */
export function startCompletePressReconciler({ db = pool, stripe, minutes = Number(process.env.COMPLETE_PRESS_RECONCILE_MINUTES ?? 2), log = console } = {}) {
  if (!db || !stripe || !(minutes > 0)) return null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await reconcileCompletePress({ db, stripe, log });
      const changed = r.filter((x) => !['still_open', 'duplicate', 'not_pending'].includes(x.outcome));
      if (changed.length) log.log?.(`Complete Press reconcile: ${changed.map((x) => `${x.order ?? ''}:${x.outcome}`).join(', ')}`);
    } catch (e) {
      log.error?.(`Complete Press reconcile failed: ${e.message}`);
    } finally {
      running = false;
    }
  };
  const t = setInterval(tick, minutes * 60 * 1000);
  t.unref?.();
  setTimeout(tick, 15000).unref?.();
  return t;
}
