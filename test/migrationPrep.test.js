// Tests for the Dell-migration preparation of ServerPress:
//   config/pgSsl.js, config/trustProxy.js, routes/health.js, EMAIL_DRY_RUN, CORS DELETE,
//   and the whole API (contact form, auth, leads, analytics answers) booted against a
//   THROWAWAY local PostgreSQL when TEST_DATABASE_URL is set. No real e-mail is ever sent:
//   the boot test runs with EMAIL_DRY_RUN=1 (and the test network has no internet).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import express from 'express';

const TEST_DB = process.env.TEST_DATABASE_URL;
const { pgSslOption } = await import('../config/pgSsl.js');
const { trustProxySetting } = await import('../config/trustProxy.js');
const { createHealthHandler } = await import('../routes/health.js');

describe('pgSslOption / trustProxySetting', () => {
  test('Neon default unchanged; disable only for local hosts', () => {
    const neon = 'postgresql://u:p@ep-x.us-east-1.aws.neon.tech/pluggpress?sslmode=require';
    assert.deepEqual(pgSslOption(neon, {}), { rejectUnauthorized: false });
    assert.equal(pgSslOption('postgresql://u:p@serverpress-postgres:5432/ppdb', { DATABASE_SSL: 'disable' }), false);
    assert.throws(() => pgSslOption(neon, { DATABASE_SSL: 'disable' }), /local/);
  });
  test('trust proxy parsing', () => {
    assert.equal(trustProxySetting(undefined), null);
    assert.equal(trustProxySetting('1'), 1);
    assert.deepEqual(trustProxySetting('172.30.141.1'), ['172.30.141.1']);
    assert.throws(() => trustProxySetting('true'), /spoof/);
  });
});

describe('GET /api/health handler', () => {
  const run = async (db, env = {}) => {
    const a = express(); a.get('/h', createHealthHandler({ db, timeoutMs: 100, emailMode: () => env.mode || 'live' }));
    const s = a.listen(0, '127.0.0.1'); await new Promise((r) => s.once('listening', r));
    try { const r = await fetch(`http://127.0.0.1:${s.address().port}/h`); return { status: r.status, body: await r.json() }; } finally { s.close(); }
  };
  test('ok / unavailable / not configured, no error text', async () => {
    assert.deepEqual(Object.keys((await run({ query: async () => ({}) }, { mode: 'dry-run' })).body).sort(), ['database', 'email', 'status', 'uptimeSeconds']);
    assert.equal((await run({ query: async () => ({}) })).status, 200);
    const bad = await run({ query: async () => { throw new Error('password authentication failed for user "x"'); } });
    assert.equal(bad.status, 503); assert.ok(!JSON.stringify(bad.body).includes('password'));
    assert.equal((await run(null)).body.database, 'not_configured');
  });
});

describe('EMAIL_DRY_RUN', () => {
  test('a notification is not sent (no SMTP connection attempted)', async () => {
    Object.assign(process.env, { EMAIL_USER: 'dry@example.invalid', EMAIL_PASSWORD: 'x', OWNER_EMAIL: 'owner@example.invalid', EMAIL_DRY_RUN: '1' });
    const { sendContactNotification } = await import('../utils/email.js');
    const logs = []; const l = console.log, e = console.error;
    console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => logs.push('ERR ' + a.join(' '));
    const t0 = Date.now();
    try { await sendContactNotification({ name: 'n', email: 'v@example.invalid', message: 'm' }); } finally { console.log = l; console.error = e; }
    assert.ok(logs.some((x) => x.includes('EMAIL_DRY_RUN')), logs.join('|'));
    assert.ok(!logs.some((x) => x.startsWith('ERR') || x.includes('sent successfully')));
    assert.ok(Date.now() - t0 < 500, 'returned immediately (no network)');
    delete process.env.EMAIL_DRY_RUN;
  });
});

describe('ServerPress against a throwaway PostgreSQL (server.js booted)', { skip: !TEST_DB && 'TEST_DATABASE_URL not set' }, () => {
  let child, base, out = '';
  const ORIGIN = 'https://pluggpress.com';
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|sp-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    const { default: pg } = await import('pg');
    const p = new pg.Pool({ connectionString: TEST_DB, ssl: false });
    // Same shape as production's admins table (the API creates leads itself).
    await p.query(`DROP TABLE IF EXISTS leads; DROP TABLE IF EXISTS admins;
      CREATE TABLE admins (id SERIAL PRIMARY KEY, username VARCHAR(255) UNIQUE NOT NULL, email VARCHAR(255) UNIQUE NOT NULL,
                           password VARCHAR(255) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await p.end();
    const port = 16000 + Math.floor(Math.random() * 2000);
    child = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url),
      env: { ...process.env, PORT: String(port), DATABASE_URL: TEST_DB, DATABASE_SSL: 'disable', TRUST_PROXY: '1', JWT_SECRET: 'test-only-' + 'j'.repeat(40),
             EMAIL_USER: 'dry@example.invalid', EMAIL_PASSWORD: 'x', OWNER_EMAIL: 'owner@example.invalid', EMAIL_DRY_RUN: '1',
             GOOGLE_SERVICE_ACCOUNT_KEY: '', GA_PROPERTY_ID: '', GSC_SITE_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
    base = `http://127.0.0.1:${port}`;
  });
  after(() => child?.kill());
  const req = (path, { method = 'GET', body, token, ip = '203.0.113.1', origin } = {}) => fetch(base + path, { method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(origin ? { Origin: origin } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  let token, leadId;

  test('/api/health: database ok, e-mail dry-run', async () => {
    const r = await req('/api/health'); const j = await r.json();
    assert.equal(r.status, 200, out); assert.equal(j.database, 'ok'); assert.equal(j.email, 'dry-run');
  });
  test('CORS: DELETE allowed for pluggpress.com (fix), unknown origins get nothing', async () => {
    const pf = await fetch(base + '/api/leads/1', { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'DELETE' } });
    assert.equal(pf.status, 204);
    assert.equal(pf.headers.get('access-control-allow-origin'), ORIGIN);
    assert.match(pf.headers.get('access-control-allow-methods'), /DELETE/);
    const evil = await fetch(base + '/api/leads/1', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'DELETE' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
  });
  test('contact form: validation, stored lead, no e-mail sent', async () => {
    assert.equal((await req('/api/contact', { method: 'POST', body: { name: 'x' }, ip: '198.51.100.1' })).status, 400);
    const r = await req('/api/contact', { method: 'POST', body: { name: 'Test', email: 'lead@example.invalid', service: 'pr', message: 'hello' }, ip: '198.51.100.1', origin: ORIGIN });
    assert.equal(r.status, 200, out);
    assert.ok(out.includes('EMAIL_DRY_RUN'), 'dry-run notification logged');
    assert.ok(!out.includes('sent successfully'));
  });
  test('contact rate limit is per visitor (X-Forwarded-For, TRUST_PROXY=1)', async () => {
    const codes = []; for (let i = 0; i < 6; i++) codes.push((await req('/api/contact', { method: 'POST', body: {}, ip: '198.51.100.9' })).status);
    assert.equal(codes.at(-1), 429, codes.join(','));
    assert.equal((await req('/api/contact', { method: 'POST', body: {}, ip: '198.51.100.10' })).status, 400, 'another visitor is not limited');
  });
  test('auth: first admin registration, login, /me, registration closed', async () => {
    const reg = await req('/api/auth/register', { method: 'POST', body: { username: 'testadmin', email: 'admin@example.invalid', password: 'correct-horse-battery' } });
    assert.ok([200, 201].includes(reg.status), await reg.text());
    assert.equal((await req('/api/auth/login', { method: 'POST', body: { email: 'admin@example.invalid', password: 'wrong' } })).status, 400);
    const ok = await req('/api/auth/login', { method: 'POST', body: { email: 'admin@example.invalid', password: 'correct-horse-battery' } });
    assert.equal(ok.status, 200); token = (await ok.json()).token; assert.ok(token);
    const me = await req('/api/auth/me', { token }); assert.equal(me.status, 200); assert.equal((await me.json()).email, 'admin@example.invalid');
    assert.equal((await req('/api/auth/register', { method: 'POST', body: { username: 'second', email: 'b@example.invalid', password: 'xxxxxxxx' } })).status, 403);
  });
  test('leads: list requires a token; DELETE removes a lead', async () => {
    assert.equal((await req('/api/leads')).status, 401);
    const l = await req('/api/leads', { token }); assert.equal(l.status, 200);
    const j = await l.json(); const leads = Array.isArray(j) ? j : j.leads || [];
    assert.equal(leads.length, 1); leadId = leads[0].id;
    const d = await req(`/api/leads/${leadId}`, { method: 'DELETE', token, origin: ORIGIN });
    assert.equal(d.status, 200); assert.equal(d.headers.get('access-control-allow-origin'), ORIGIN);
    const after = await (await req('/api/leads', { token })).json();
    assert.equal((Array.isArray(after) ? after : after.leads || []).length, 0);
  });
  test('analytics endpoints answer "not configured" (no Google settings in this test)', async () => {
    const a = await req('/api/analytics/visitors', { token }); assert.equal(a.status, 503);
    const g = await req('/api/search-console/performance', { token }); assert.equal(g.status, 503);
  });
});
