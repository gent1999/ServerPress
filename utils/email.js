import nodemailer from 'nodemailer';

// contact@pluggpress.com is hosted on Namecheap Private Email (mx1/mx2.privateemail.com).
const createTransporter = () => {
  return nodemailer.createTransport({
    host: 'mail.privateemail.com',
    port: 587,
    secure: false, // STARTTLS
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASSWORD,
    },
  });
};

// Visitor input is untrusted: every value is HTML-escaped before it goes into the e-mail body,
// and CR/LF are removed from anything that ends up in a header (Subject / Reply-To).
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
// Only a plain address gets a mailto: link and becomes Reply-To; anything else is shown as escaped text.
const PLAIN_EMAIL = /^[^\s@<>"'()[\]\\,;:]+@[^\s@<>"'()[\]\\,;:]+\.[^\s@<>"'()[\]\\,;:]+$/;

/** Builds the notification (pure -- no network); exported for tests. */
export function buildContactEmail({ name, email, service, message }) {
  const rawEmail = oneLine(email);
  const linkable = PLAIN_EMAIL.test(rawEmail);
  const n = escapeHtml(name);
  const e = escapeHtml(rawEmail);
  const s = service ? escapeHtml(service) : '';
  const m = escapeHtml(message);
  const emailHtml = linkable ? `<a href="mailto:${e}">${e}</a>` : e;
  return {
    replyTo: linkable ? rawEmail : undefined,
    subject: `📬 New contact form message — ${oneLine(name)}${service ? ` (${oneLine(service)})` : ''}`,
    html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); padding: 24px 30px; color: #000;">
            <h1 style="margin: 0; font-size: 20px;">New message from the PluggPress contact form</h1>
          </div>
          <div style="padding: 24px 30px; background: #f9f9f9;">
            <p style="margin: 0 0 6px;"><strong>Name:</strong> ${n}</p>
            <p style="margin: 0 0 6px;"><strong>Email:</strong> ${emailHtml}</p>
            ${s ? `<p style="margin: 0 0 6px;"><strong>Service:</strong> ${s}</p>` : ''}
            <div style="margin-top: 16px; padding: 16px; background: white; border-radius: 8px;">
              <p style="white-space: pre-wrap; line-height: 1.6; margin: 0;">${m}</p>
            </div>
          </div>
          <div style="padding: 16px 30px; text-align: center; color: #666; font-size: 12px;">
            Reply directly to this email to respond to ${n}.
          </div>
        </div>
      `,
  };
}

/**
 * Notify the PluggPress owner inbox that someone submitted the contact form.
 * Never throws -- a failed notification shouldn't fail the contact form submission.
 */
export async function sendContactNotification({ name, email, service, message }) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASSWORD || !process.env.OWNER_EMAIL) return;
  // EMAIL_DRY_RUN=1 (Dell rehearsal/tests): build nothing, send nothing -- log that a notification
  // WOULD have been sent (no message content in the log).
  if (process.env.EMAIL_DRY_RUN === '1') {
    console.log('📭 EMAIL_DRY_RUN: contact notification not sent (would go to the owner inbox)');
    return;
  }
  try {
    const mail = buildContactEmail({ name, email, service, message });
    await createTransporter().sendMail({
      from: process.env.EMAIL_USER,
      to: process.env.OWNER_EMAIL,
      replyTo: mail.replyTo,
      subject: mail.subject,
      html: mail.html,
    });
    console.log('✅ Contact notification email sent successfully');
  } catch (error) {
    console.error('❌ Error sending contact notification email:', error.message);
  }
}
