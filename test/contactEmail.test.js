// Contact notification e-mail: HTML injection is neutralised, ordinary messages look the same as before.
// Pure tests -- buildContactEmail() never opens a network connection, nothing is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContactEmail, escapeHtml, sendContactNotification } from '../utils/email.js';

const ordinary = { name: 'Ana Núñez', email: 'ana@example.com', service: 'Playlist placement', message: 'Hi!\nI love your work.' };

test('ordinary message: same fields, mailto link, reply-to and subject as before', () => {
  const m = buildContactEmail(ordinary);
  assert.equal(m.subject, '📬 New contact form message — Ana Núñez (Playlist placement)');
  assert.equal(m.replyTo, 'ana@example.com');
  assert.match(m.html, /<strong>Name:<\/strong> Ana Núñez<\/p>/);
  assert.match(m.html, /<strong>Email:<\/strong> <a href="mailto:ana@example.com">ana@example.com<\/a><\/p>/);
  assert.match(m.html, /<strong>Service:<\/strong> Playlist placement<\/p>/);
  assert.match(m.html, /white-space: pre-wrap; line-height: 1.6; margin: 0;">Hi!\nI love your work.<\/p>/); // newlines kept
  assert.match(m.html, /Reply directly to this email to respond to Ana Núñez\./);
  assert.match(m.html, /New message from the PluggPress contact form/);
});

test('no service: the Service line is omitted (unchanged behaviour)', () => {
  const m = buildContactEmail({ ...ordinary, service: '' });
  assert.doesNotMatch(m.html, /Service:/);
  assert.equal(m.subject, '📬 New contact form message — Ana Núñez');
});

test('HTML injection in every field is escaped', () => {
  const evil = '<script>alert(1)</script><img src=x onerror="steal()"><a href=\'https://evil.example\'>click</a>&';
  const m = buildContactEmail({ name: evil, email: 'a@example.com', service: evil, message: evil });
  assert.doesNotMatch(m.html, /<script|<img|<a href='https:\/\/evil|onerror="/);
  const escaped = '&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=&quot;steal()&quot;&gt;&lt;a href=&#39;https://evil.example&#39;&gt;click&lt;/a&gt;&amp;';
  assert.equal(m.html.split(escaped).length - 1, 4); // name, service, message, footer name
});

test('malicious "email" cannot break out of the mailto link or become Reply-To', () => {
  const m = buildContactEmail({ ...ordinary, email: 'x@example.com"><img src=x onerror=alert(1)>' });
  assert.equal(m.replyTo, undefined);
  assert.doesNotMatch(m.html, /mailto:|<img/);
  assert.match(m.html, /<strong>Email:<\/strong> x@example.com&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;<\/p>/);
});

test('header injection: CR/LF removed from subject and reply-to', () => {
  const m = buildContactEmail({ ...ordinary, name: 'Bob\r\nBcc: victim@example.com', email: 'bob@example.com\r\nBcc: x@example.com' });
  assert.doesNotMatch(m.subject, /[\r\n]/);
  assert.equal(m.replyTo, undefined); // not a plain address any more
});

test('non-string values (JSON arrays/objects/numbers) are rendered as escaped text', () => {
  const m = buildContactEmail({ name: ['<b>a</b>', 'b'], email: { x: 1 }, service: 42, message: null });
  assert.match(m.html, /&lt;b&gt;a&lt;\/b&gt;,b/);
  assert.equal(m.replyTo, undefined);
  assert.equal(escapeHtml(undefined), '');
});

test('dry-run still sends nothing', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { EMAIL_USER: 'u@example.invalid', EMAIL_PASSWORD: 'x', OWNER_EMAIL: 'o@example.invalid', EMAIL_DRY_RUN: '1' });
  const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
  try { await sendContactNotification(ordinary); } finally { console.log = orig; process.env = saved; }
  assert.ok(logs.some((l) => l.includes('EMAIL_DRY_RUN')));
});
