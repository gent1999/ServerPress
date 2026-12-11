import nodemailer from 'nodemailer';
import { escapeHtml } from './email.js';

// Complete Press Bundle emails: exactly ONE customer confirmation (all three
// services) and ONE internal notification (articles, artwork, lyrics, credits,
// payment). PluggPress amber styling, same sender as the contact form.
// Every customer value is HTML-escaped; header values never contain CR/LF.

const oneLine = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
const money = (c) => `$${(Math.round(Number(c) || 0) / 100).toFixed(2)}`;
const safeHref = (v) => { try { const u = new URL(String(v)); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
const link = (v) => { const h = safeHref(v); return h ? `<a href="${escapeHtml(h)}" style="color:#b45309;">${escapeHtml(v)}</a>` : escapeHtml(v); };
const row = (label, value, { raw = false } = {}) =>
  value == null || value === '' ? '' : `<p style="margin:0 0 6px;"><strong>${label}:</strong> ${raw ? value : escapeHtml(value)}</p>`;
const card = (title, inner) => `
  <div style="margin-top:16px;padding:16px 18px;background:#fff;border-radius:8px;border:1px solid #f1e3c8;">
    <p style="margin:0 0 10px;font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#b45309;font-weight:bold;">${title}</p>
    ${inner}
  </div>`;
const shell = (heading, body, footer) => `
  <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto;">
    <div style="background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); padding: 24px 30px; color: #000;">
      <h1 style="margin: 0; font-size: 20px;">${heading}</h1>
    </div>
    <div style="padding: 20px 30px 24px; background: #f9f9f9; color:#111; line-height:1.5;">${body}</div>
    <div style="padding: 16px 30px; text-align: center; color: #666; font-size: 12px;">${footer}</div>
  </div>`;

const streaming = (o) => [['Spotify', o.spotify_url], ['Apple Music', o.apple_music_url], ['YouTube', o.youtube_url], ['SoundCloud', o.soundcloud_url]]
  .filter(([, u]) => u).map(([n, u]) => row(n, link(u), { raw: true })).join('');

/** Pure builders (no network); exported for tests. `o` = orderDetail() row with o.genius. */
export function buildCompletePressCustomerEmail(o) {
  const g = o.genius || {};
  const body = `
    <p style="margin:0 0 12px;">Hi ${escapeHtml(o.customer_name)},</p>
    <p style="margin:0 0 12px;">Thank you! Your <strong>Complete Press Bundle</strong> payment was received. Here is everything included in your order:</p>
    ${card('1 · Cry808 article', `${row('Song / project', o.article_title)}<p style="margin:0;color:#555;">Our team writes and publishes your feature on Cry808.</p>`)}
    ${card('2 · ArtistHeat article', `${row('Song / project', o.article_title)}<p style="margin:0;color:#555;">A second, separate feature published on ArtistHeat.</p>`)}
    ${card('3 · Genius lyrics page', `${row('Song', `${g.artist_name ?? ''} - ${g.song_title ?? ''}`)}<p style="margin:0;color:#555;">We format your lyrics, add the artwork and credits, publish the page on Genius and link it to your Genius artist profile.</p>`)}
    ${card('Payment', `${row('Bundle price', money(o.subtotal_cents))}${o.tax_cents ? row('Sales tax', money(o.tax_cents)) : ''}${row('Total paid', money(o.total_cents ?? o.subtotal_cents))}${row('Order', `#${o.id}`)}`)}
    <p style="margin:16px 0 0;">We'll email you the links as each piece goes live. Questions? Just reply to this email.</p>`;
  return {
    subject: `✅ Complete Press Bundle confirmed: ${oneLine(o.article_title)}`,
    html: shell('Your Complete Press Bundle is confirmed', body, 'PluggPress · pluggpress.com'),
  };
}

export function buildCompletePressOwnerEmail(o) {
  const g = o.genius || {};
  const body = `
    <p style="margin:0 0 6px;"><strong>Complete Press Bundle</strong> paid: ONE Stripe payment covering three services.</p>
    ${card('Customer', `${row('Artist', o.customer_name)}${row('Email', o.customer_email)}${row('Instagram', o.instagram_url)}${row('Genre', o.genre)}`)}
    ${card('Articles: Cry808 + ArtistHeat', `
      ${row('Title', o.article_title)}
      ${streaming(o)}
      ${row('Cry808 submission', o.cry808_submission_id != null ? `#${o.cry808_submission_id}` : 'n/a')}
      ${row('ArtistHeat submission', `#${o.artistheat_submission_id}`)}
      <p style="margin:10px 0 4px;"><strong>Story:</strong></p>
      <p style="white-space:pre-wrap;margin:0;">${escapeHtml(o.article_content)}</p>`)}
    ${card('Artwork', `${row('Article artwork', o.artwork_url ? link(o.artwork_url) : 'none uploaded', { raw: true })}${row('Genius artwork', g.artwork_url ? link(g.artwork_url) : 'none', { raw: true })}${row('Genius uses', g.separate_artwork ? 'its own artwork' : 'the article artwork')}`)}
    ${card('Genius lyrics page', `
      ${row('Artist', g.artist_name)}${row('Song', g.song_title)}${row('Featured artists', g.featured_artists)}
      ${row('Producers', g.producer_credits)}${row('Release date', g.release_date ? String(g.release_date).slice(0, 10) : null)}
      ${row('Streaming', g.streaming_url ? link(g.streaming_url) : null, { raw: true })}
      ${row('Genius artist profile', g.genius_artist_url ? link(g.genius_artist_url) : 'none given', { raw: true })}
      ${row('Additional credits / info', g.additional_info)}
      <p style="margin:10px 0 4px;"><strong>Complete lyrics:</strong></p>
      <pre style="white-space:pre-wrap;word-wrap:break-word;font-family:Menlo,Consolas,monospace;font-size:13px;background:#fafafa;border:1px solid #eee;padding:12px;margin:0;">${escapeHtml(g.lyrics)}</pre>`)}
    ${card('Payment', `
      ${row('Subtotal', money(o.subtotal_cents))}${row('Sales tax (not revenue)', money(o.tax_cents || 0))}${row('Total charged', money(o.total_cents ?? o.subtotal_cents))}
      ${row('Split', 'Cry808 $5.00 · ArtistHeat $5.00 · PluggPress Genius $5.00')}
      ${row('Checkout session', o.stripe_session_id)}${row('Payment intent', o.stripe_payment_intent)}${row('Order', `#${o.id} (${o.bundle_ref})`)}`)}`;
  return {
    replyTo: oneLine(o.customer_email) || undefined,
    subject: `💸 Complete Press Bundle paid: ${oneLine(o.customer_name)} - ${oneLine(o.article_title)}`,
    html: shell('New Complete Press Bundle order', body, 'Manage it in the PluggPress admin → Genius orders. Reply to reach the customer.'),
  };
}

const transporter = () => nodemailer.createTransport({
  host: 'mail.privateemail.com', port: 587, secure: false,
  auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASSWORD },
});

/**
 * Sends ONE of the two emails ('customer' | 'owner'). Throws on failure (the
 * caller releases that email's claim and retries later -- the other email is
 * never re-sent).
 */
export async function sendCompletePressEmails(order, which, { transport = transporter } = {}) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASSWORD || !process.env.OWNER_EMAIL) throw new Error('email not configured');
  if (process.env.EMAIL_DRY_RUN === '1') {
    console.log(`📭 EMAIL_DRY_RUN: Complete Press ${which} email for order ${order.id} not sent`);
    return;
  }
  if (which === 'customer') {
    const m = buildCompletePressCustomerEmail(order);
    await transport().sendMail({ from: process.env.EMAIL_USER, to: oneLine(order.customer_email), replyTo: process.env.OWNER_EMAIL, subject: m.subject, html: m.html });
  } else if (which === 'owner') {
    const m = buildCompletePressOwnerEmail(order);
    await transport().sendMail({ from: process.env.EMAIL_USER, to: process.env.OWNER_EMAIL, replyTo: m.replyTo, subject: m.subject, html: m.html });
  } else {
    throw new Error(`unknown email ${which}`);
  }
}
