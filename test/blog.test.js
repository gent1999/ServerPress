// Blog API: input parsing (always) + the whole route set against a THROWAWAY local
// PostgreSQL when TEST_DATABASE_URL is set (same harness as migrationPrep.test.js).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const TEST_DB = process.env.TEST_DATABASE_URL;
const { slugify, parsePostInput, CATEGORY_DDL } = await import('../routes/blog.js');

describe('slugify / parsePostInput', () => {
  test('slugify', () => {
    assert.equal(slugify('How To Get On  Genius — Fast & Free!'), 'how-to-get-on-genius-fast-and-free');
    assert.equal(slugify('Beyoncé’s new album'), 'beyonce-s-new-album');
    assert.equal(slugify('!!!'), '');
  });
  test('create: title required, slug from title, defaults', () => {
    assert.match(parsePostInput({}).error, /title is required/);
    const { data } = parsePostInput({ title: 'Hello World', content: '# Hi', tags: 'Music, Promo, music , ' });
    assert.equal(data.slug, 'hello-world');
    assert.deepEqual(data.tags, ['Music', 'Promo', 'music']);
  });
  test('links must be http(s)', () => {
    assert.match(parsePostInput({ title: 'x', cover_image_url: 'javascript:alert(1)' }).error, /http/);
    assert.match(parsePostInput({ title: 'x', canonical_url: 'ftp://a/b' }).error, /http/);
    assert.ok(parsePostInput({ title: 'x', cover_image_url: 'https://i.imgur.com/a.jpg' }).data);
  });
  test('partial update keeps the slug unless one is given; bad status/booleans rejected', () => {
    assert.equal(parsePostInput({ title: 'New title' }, { partial: true }).data.slug, undefined);
    assert.equal(parsePostInput({ slug: 'My Slug' }, { partial: true }).data.slug, 'my-slug');
    assert.match(parsePostInput({ status: 'live' }, { partial: true }).error, /status/);
    assert.match(parsePostInput({ is_guest_post: 'yes' }, { partial: true }).error, /true or false/);
    assert.match(parsePostInput({ title: '' }, { partial: true }).error, /title is required/);
  });
  test('category: one of the four, or cleared', () => {
    assert.equal(parsePostInput({ category: 'genius-lyrics' }, { partial: true }).data.category, 'genius-lyrics');
    assert.equal(parsePostInput({ category: '' }, { partial: true }).data.category, null);
    assert.equal(parsePostInput({ category: null }, { partial: true }).data.category, null);
    assert.equal('category' in parsePostInput({ title: 'x' }, { partial: true }).data, false, 'untouched when absent');
    assert.match(parsePostInput({ category: 'playlists' }, { partial: true }).error, /category/);
    assert.match(CATEGORY_DDL, /ADD COLUMN IF NOT EXISTS category/);
  });
});

describe('blog routes against a throwaway PostgreSQL', { skip: !TEST_DB && 'TEST_DATABASE_URL not set' }, () => {
  let child, base, out = '', token;
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|sp-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    const { default: pg } = await import('pg');
    const p = new pg.Pool({ connectionString: TEST_DB, ssl: false });
    await p.query(`DROP TABLE IF EXISTS blog_posts; DROP TABLE IF EXISTS leads; DROP TABLE IF EXISTS admins;
      CREATE TABLE admins (id SERIAL PRIMARY KEY, username VARCHAR(255) UNIQUE NOT NULL, email VARCHAR(255) UNIQUE NOT NULL,
                           password VARCHAR(255) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE blog_posts (id SERIAL PRIMARY KEY, slug VARCHAR(200) NOT NULL UNIQUE, title VARCHAR(300) NOT NULL, excerpt TEXT,
        content TEXT NOT NULL DEFAULT '', cover_image_url TEXT, cover_image_alt VARCHAR(300), author_name VARCHAR(150) NOT NULL DEFAULT 'PluggPress',
        author_url TEXT, is_guest_post BOOLEAN NOT NULL DEFAULT false, sponsored_links BOOLEAN NOT NULL DEFAULT false, tags TEXT[] NOT NULL DEFAULT '{}',
        seo_title VARCHAR(300), seo_description TEXT, canonical_url TEXT,
        status VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')), published_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await p.end();
    const port = 18000 + Math.floor(Math.random() * 2000);
    child = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url),
      env: { ...process.env, PORT: String(port), DATABASE_URL: TEST_DB, DATABASE_SSL: 'disable', TRUST_PROXY: '1', JWT_SECRET: 'test-only-' + 'j'.repeat(40),
             EMAIL_USER: 'dry@example.invalid', EMAIL_PASSWORD: 'x', OWNER_EMAIL: 'owner@example.invalid', EMAIL_DRY_RUN: '1',
             GOOGLE_SERVICE_ACCOUNT_KEY: '', GA_PROPERTY_ID: '', GSC_SITE_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
    base = `http://127.0.0.1:${port}`;
    const reg = await req('/api/auth/register', { method: 'POST', body: { username: 'blogadmin', email: 'blog@example.invalid', password: 'correct-horse-battery' } });
    assert.ok([200, 201].includes(reg.status), out);
    token = (await (await req('/api/auth/login', { method: 'POST', body: { email: 'blog@example.invalid', password: 'correct-horse-battery' } })).json()).token;
    assert.ok(token);
  });
  after(() => child?.kill());
  const req = (path, { method = 'GET', body, token: t, origin } = {}) => fetch(base + path, { method,
    headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}), ...(origin ? { Origin: origin } : {}) },
    body: body ? JSON.stringify(body) : undefined });

  let draftId, pubId;
  test('admin routes need a token', async () => {
    assert.equal((await req('/api/blog/admin/posts')).status, 401);
    assert.equal((await req('/api/blog/admin/posts', { method: 'POST', body: { title: 'x' } })).status, 401);
    assert.equal((await req('/api/blog/admin/posts/1', { method: 'DELETE' })).status, 401);
  });
  test('create a draft (hidden publicly) and a published guest post', async () => {
    const d = await req('/api/blog/admin/posts', { method: 'POST', token, body: { title: 'Draft Post', content: 'wip' } });
    assert.equal(d.status, 201, out); const dj = (await d.json()).post; draftId = dj.id;
    assert.equal(dj.status, 'draft'); assert.equal(dj.published_at, null); assert.equal(dj.author_name, 'PluggPress');
    const p = await req('/api/blog/admin/posts', { method: 'POST', token, body: {
      title: 'How to Pitch Your Song', content: '## Step 1\nWrite **well**.', status: 'published', is_guest_post: true,
      sponsored_links: true, author_name: 'Guest Writer', cover_image_url: 'https://example.com/a.jpg', tags: ['Promo'] } });
    assert.equal(p.status, 201); const pj = (await p.json()).post; pubId = pj.id;
    assert.equal(pj.slug, 'how-to-pitch-your-song'); assert.ok(pj.published_at);
    assert.equal((await req('/api/blog/admin/posts', { method: 'POST', token, body: { title: 'How to pitch your song!' } })).status, 409, 'duplicate slug');
    assert.equal((await req('/api/blog/admin/posts', { method: 'POST', token, body: { title: 'x', cover_image_url: 'data:x' } })).status, 400);
  });
  test('public list / get / sitemap only show published posts', async () => {
    const l = await (await req('/api/blog')).json();
    assert.equal(l.total, 1); assert.equal(l.posts[0].slug, 'how-to-pitch-your-song'); assert.equal(l.posts[0].content, undefined);
    const g = await req('/api/blog/how-to-pitch-your-song'); assert.equal(g.status, 200);
    assert.equal((await g.json()).post.content, '## Step 1\nWrite **well**.');
    assert.equal((await req('/api/blog/draft-post')).status, 404);
    assert.equal((await req('/api/blog/no-such-post')).status, 404);
    assert.equal((await req('/api/blog/..%2Fadmin')).status, 404);
    const s = await (await req('/api/blog/sitemap')).json(); assert.deepEqual(s.posts.map((x) => x.slug), ['how-to-pitch-your-song']);
    const a = await (await req('/api/blog/admin/posts', { token })).json(); assert.equal(a.posts.length, 2);
  });
  test('update: publish stamps the date once; slug stays unless changed; CORS allows PUT', async () => {
    const pf = await fetch(base + `/api/blog/admin/posts/${draftId}`, { method: 'OPTIONS', headers: { Origin: 'https://pluggpress.com', 'Access-Control-Request-Method': 'PUT' } });
    assert.match(pf.headers.get('access-control-allow-methods'), /PUT/);
    const u = await req(`/api/blog/admin/posts/${draftId}`, { method: 'PUT', token, body: { title: 'Renamed', status: 'published' } });
    assert.equal(u.status, 200); const uj = (await u.json()).post;
    assert.equal(uj.slug, 'draft-post'); assert.equal(uj.title, 'Renamed'); assert.ok(uj.published_at);
    const back = await (await req(`/api/blog/admin/posts/${draftId}`, { method: 'PUT', token, body: { status: 'draft' } })).json();
    const again = await (await req(`/api/blog/admin/posts/${draftId}`, { method: 'PUT', token, body: { status: 'published' } })).json();
    assert.equal(again.post.published_at, back.post.published_at, 're-publishing keeps the original date');
    assert.equal((await req(`/api/blog/admin/posts/${draftId}`, { method: 'PUT', token, body: { slug: 'how-to-pitch-your-song' } })).status, 409);
    assert.equal((await req('/api/blog/admin/posts/99999', { method: 'PUT', token, body: { title: 'x' } })).status, 404);
  });
  test('category: set, listed publicly, cleared; unknown rejected; pre-category table upgraded', async () => {
    const set = await req(`/api/blog/admin/posts/${pubId}`, { method: 'PUT', token, body: { category: 'music-promotion' } });
    assert.equal(set.status, 200, out); const sj = (await set.json()).post;
    assert.equal(sj.category, 'music-promotion'); assert.equal(sj.slug, 'how-to-pitch-your-song'); assert.deepEqual(sj.tags, ['Promo']);
    assert.equal((await (await req('/api/blog')).json()).posts.find((p) => p.slug === 'how-to-pitch-your-song').category, 'music-promotion');
    assert.equal((await (await req('/api/blog/how-to-pitch-your-song')).json()).post.category, 'music-promotion');
    assert.equal((await req(`/api/blog/admin/posts/${pubId}`, { method: 'PUT', token, body: { category: 'playlists' } })).status, 400);
    const keep = await (await req(`/api/blog/admin/posts/${pubId}`, { method: 'PUT', token, body: { title: 'How to Pitch Your Song' } })).json();
    assert.equal(keep.post.category, 'music-promotion', 'saving without category keeps it');
    const clr = await (await req(`/api/blog/admin/posts/${pubId}`, { method: 'PUT', token, body: { category: '' } })).json();
    assert.equal(clr.post.category, null);
  });
  test('a long article (100k characters) is accepted', async () => {
    const r = await req(`/api/blog/admin/posts/${draftId}`, { method: 'PUT', token, body: { content: 'word '.repeat(20_000) } });
    assert.equal(r.status, 200, out);
  });
  test('delete', async () => {
    assert.equal((await req(`/api/blog/admin/posts/${pubId}`, { method: 'DELETE', token })).status, 200);
    assert.equal((await req('/api/blog/how-to-pitch-your-song')).status, 404);
    assert.equal((await req(`/api/blog/admin/posts/${pubId}`, { method: 'DELETE', token })).status, 404);
  });
});
