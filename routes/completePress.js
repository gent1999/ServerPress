import express from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../middleware/auth.js';
import {
  FULFILLMENT, InputError, SERVICES, applySession, createOrder, ensureCompletePressTables, httpUrl, orderDetail, parseOrder,
} from '../utils/completePress.js';

// Complete Press Bundle (see utils/completePress.js).
//
// Public (pluggpress.com only, rate limited):
//   POST /api/complete-press/orders            pending parent order + Genius submission -> { orderId }
//   POST /api/complete-press/confirm           { session_id } -> verifies the session WITH STRIPE -> { status }
// Admin (JWT):
//   GET  /api/complete-press/admin/orders                  list (?payment=paid|pending|..., ?q=)
//   GET  /api/complete-press/admin/orders/:id              full detail, incl. complete lyrics
//   PUT  /api/complete-press/admin/orders/:id/services/:service   { status, url } -- cry808 | artistheat | genius
//   POST /api/complete-press/admin/orders/:id/verify       re-check the payment with Stripe now

export const ORDER_ORIGINS = ['https://pluggpress.com', 'https://www.pluggpress.com', 'http://localhost:5173', 'http://localhost:5174', 'http://localhost:4173'];
const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;
const ID = /^\d{1,9}$/;

const limiter = (max, windowMs) => rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, message: { message: 'Too many requests, please try again later.' } });

export function createCompletePressRouter({ db, stripe: getStripe, origins = ORDER_ORIGINS, adminAuth = auth, limits = true } = {}) {
  const router = express.Router();
  const stripe = () => (typeof getStripe === 'function' ? getStripe() : getStripe);
  const pass = (req, res, next) => next();
  const sameSite = (req, res, next) =>
    origins.includes(req.headers.origin) ? next() : res.status(403).json({ message: 'The Complete Press Bundle is not available from this site.' });
  const fail = (res, e) => {
    if (e instanceof InputError) return res.status(e.status || 400).json({ message: e.message });
    console.error('Complete Press error:', e.message);
    return res.status(500).json({ message: 'Something went wrong. Please try again.' });
  };

  router.post('/orders', limits ? limiter(20, 60 * 60 * 1000) : pass, sameSite, async (req, res) => {
    if (!db) return res.status(503).json({ message: 'Temporarily unavailable' });
    try {
      const order = await createOrder(db, parseOrder(req.body));
      res.status(order.created ? 201 : 200).json({ orderId: String(order.id) });
    } catch (e) { fail(res, e); }
  });

  router.post('/confirm', limits ? limiter(30, 10 * 60 * 1000) : pass, sameSite, async (req, res) => {
    const sid = String(req.body?.session_id ?? '');
    if (!SESSION_ID.test(sid)) return res.status(400).json({ message: 'Invalid session' });
    const s = stripe();
    if (!db || !s) return res.status(503).json({ message: 'Temporarily unavailable' });
    try {
      const session = await s.checkout.sessions.retrieve(sid);
      const outcome = await applySession({ db, stripe: s, session });
      const paid = ['paid', 'paid_finance_pending', 'duplicate'].includes(outcome);
      // Only a status -- never order data -- goes back to the browser.
      const expired = session.status === 'expired' && ['expired', 'not_pending'].includes(outcome);
      res.json({ status: paid ? 'paid' : outcome === 'unpaid' ? 'processing' : expired ? 'expired' : 'unverified' });
    } catch (e) {
      if (e?.type === 'StripeInvalidRequestError') return res.status(404).json({ message: 'Checkout session not found' });
      fail(res, e);
    }
  });

  // ── Admin ─────────────────────────────────────────────────────────────────
  const admin = express.Router();
  admin.use(adminAuth);
  admin.use(async (req, res, next) => {
    if (!db) return res.status(503).json({ message: 'Database not configured' });
    try { await ensureCompletePressTables(db); next(); } catch (e) { fail(res, e); }
  });

  admin.get('/orders', async (req, res) => {
    const payment = String(req.query.payment ?? 'paid');
    const q = String(req.query.q ?? '').trim().slice(0, 100);
    const params = [];
    const where = [];
    if (payment !== 'all') {
      if (!['pending', 'paid', 'expired', 'abandoned'].includes(payment)) return res.status(400).json({ message: 'Invalid payment filter' });
      params.push(payment); where.push(`o.payment_status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      where.push(`(o.customer_name ILIKE $${params.length} OR o.customer_email ILIKE $${params.length} OR g.song_title ILIKE $${params.length} OR o.article_title ILIKE $${params.length})`);
    }
    try {
      const { rows } = await db.query(
        `SELECT o.id, o.bundle_ref, o.customer_name, o.customer_email, o.article_title, o.payment_status, o.paid_at, o.created_at,
                o.subtotal_cents, o.tax_cents, o.total_cents, o.cry808_status, o.artistheat_status, o.cry808_submission_id, o.artistheat_submission_id,
                g.artist_name AS genius_artist, g.song_title AS genius_song, g.fulfillment_status AS genius_status, g.genius_url, g.artwork_url AS genius_artwork_url
           FROM complete_press_orders o LEFT JOIN genius_submissions g ON g.order_id = o.id
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY o.created_at DESC LIMIT 200`, params);
      res.json({ orders: rows });
    } catch (e) { fail(res, e); }
  });

  admin.get('/orders/:id', async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    try {
      const o = await orderDetail(db, req.params.id);
      if (!o) return res.status(404).json({ message: 'Order not found' });
      res.json({ order: o });
    } catch (e) { fail(res, e); }
  });

  admin.put('/orders/:id/services/:service', async (req, res) => {
    const { id, service } = req.params;
    if (!ID.test(id) || !SERVICES.includes(service)) return res.status(400).json({ message: 'Invalid order or service' });
    const status = String(req.body?.status ?? '');
    if (!FULFILLMENT.includes(status)) return res.status(400).json({ message: `status must be one of ${FULFILLMENT.join(', ')}` });
    let url;
    try { url = httpUrl(req.body?.url, 'Published link', { max: 1000 }); } catch (e) { return fail(res, e); }
    try {
      const sql = service === 'genius'
        ? `UPDATE genius_submissions SET fulfillment_status = $2::varchar, genius_url = $3,
                  completed_at = CASE WHEN $2::varchar = 'completed' THEN COALESCE(completed_at, now()) ELSE NULL END, updated_at = now()
            WHERE order_id = $1 RETURNING order_id`
        : `UPDATE complete_press_orders SET ${service}_status = $2::varchar, ${service}_url = $3,
                  ${service}_completed_at = CASE WHEN $2::varchar = 'completed' THEN COALESCE(${service}_completed_at, now()) ELSE NULL END, updated_at = now()
            WHERE id = $1 RETURNING id`;
      const r = await db.query(sql, [id, status, url]);
      if (!r.rowCount) return res.status(404).json({ message: 'Order not found' });
      res.json({ order: await orderDetail(db, id) });
    } catch (e) { fail(res, e); }
  });

  admin.post('/orders/:id/verify', async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    const s = stripe();
    if (!s) return res.status(503).json({ message: 'Stripe is not configured' });
    try {
      const o = await orderDetail(db, req.params.id);
      if (!o) return res.status(404).json({ message: 'Order not found' });
      let outcome = 'no_session_yet';
      if (o.stripe_session_id) {
        outcome = await applySession({ db, stripe: s, session: await s.checkout.sessions.retrieve(o.stripe_session_id) });
      } else {
        // Not verified yet: find its session among recent Complete Press checkouts.
        const since = Math.floor(new Date(o.created_at).getTime() / 1000) - 60;
        for await (const sess of s.checkout.sessions.list({ created: { gte: since }, limit: 100 })) {
          if (sess.metadata?.pluggpress_order_id === String(o.id) && sess.metadata?.bundle_ref === o.bundle_ref) {
            outcome = await applySession({ db, stripe: s, session: sess });
            if (outcome !== 'unpaid') break;
          }
        }
      }
      res.json({ outcome, order: await orderDetail(db, req.params.id) });
    } catch (e) { fail(res, e); }
  });

  router.use('/admin', admin);
  return router;
}
