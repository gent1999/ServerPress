import express from 'express';
import pool from '../config/db.js';
import auth from '../middleware/auth.js';

// PluggPress blog: SEO articles and guest posts.
//   Public : GET /api/blog            published posts (newest first, paginated, no body)
//            GET /api/blog/sitemap    slugs + dates of every published post (for sitemap.xml)
//            GET /api/blog/:slug      one published post
//   Admin  : GET/POST /api/blog/admin/posts, GET/PUT/DELETE /api/blog/admin/posts/:id
// Bodies are Markdown; images are plain http(s) links (no upload/storage yet).

const router = express.Router();

// Blog categories (one per post, optional). Slugs are stored; labels live in the site.
export const BLOG_CATEGORIES = ['artist-features', 'music-promotion', 'genius-lyrics', 'artist-guides'];
// Additive and idempotent: a nullable column, so existing rows are untouched.
export const CATEGORY_DDL = `ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS category VARCHAR(40)
      CHECK (category IN (${BLOG_CATEGORIES.map((c) => `'${c}'`).join(', ')}));`;

let tableReady = false;
export async function ensureBlogTable(db = pool) {
  if (tableReady || !db) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS blog_posts (
      id               SERIAL PRIMARY KEY,
      slug             VARCHAR(200) NOT NULL UNIQUE,
      title            VARCHAR(300) NOT NULL,
      excerpt          TEXT,
      content          TEXT NOT NULL DEFAULT '',
      cover_image_url  TEXT,
      cover_image_alt  VARCHAR(300),
      author_name      VARCHAR(150) NOT NULL DEFAULT 'PluggPress',
      author_url       TEXT,
      is_guest_post    BOOLEAN NOT NULL DEFAULT false,
      sponsored_links  BOOLEAN NOT NULL DEFAULT false,
      tags             TEXT[] NOT NULL DEFAULT '{}',
      seo_title        VARCHAR(300),
      seo_description  TEXT,
      canonical_url    TEXT,
      status           VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
      published_at     TIMESTAMPTZ,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS blog_posts_published_idx ON blog_posts (status, published_at DESC);
  `);
  await db.query(CATEGORY_DDL);
  tableReady = true;
}

const LIST_COLUMNS = `id, slug, title, excerpt, cover_image_url, cover_image_alt, author_name,
  is_guest_post, tags, category, published_at, updated_at`;
const FULL_COLUMNS = `id, slug, title, excerpt, content, cover_image_url, cover_image_alt, author_name,
  author_url, is_guest_post, sponsored_links, tags, category, seo_title, seo_description, canonical_url,
  status, published_at, created_at, updated_at`;

export function slugify(text) {
  return String(text || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
    .replace(/-+$/g, '');
}

const isHttpUrl = (v) => {
  try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
};

// Validates and normalises an admin create/update body. Returns { data } or { error }.
export function parsePostInput(body = {}, { partial = false } = {}) {
  const data = {};
  const text = (key, max, { required = false } = {}) => {
    if (body[key] === undefined) {
      if (required && !partial) throw new Error(`${key} is required`);
      return;
    }
    if (body[key] === null || body[key] === '') {
      if (required) throw new Error(`${key} is required`);
      data[key] = null;
      return;
    }
    if (typeof body[key] !== 'string') throw new Error(`${key} must be text`);
    const v = body[key].trim();
    if (required && !v) throw new Error(`${key} is required`);
    if (max && v.length > max) throw new Error(`${key} is too long (max ${max} characters)`);
    data[key] = v || null;
  };
  const url = (key) => {
    text(key, 2000);
    if (data[key] && !isHttpUrl(data[key])) throw new Error(`${key} must be an http(s) link`);
  };
  const bool = (key) => {
    if (body[key] === undefined) return;
    if (typeof body[key] !== 'boolean') throw new Error(`${key} must be true or false`);
    data[key] = body[key];
  };

  try {
    text('title', 300, { required: true });
    text('slug', 200);
    text('excerpt', 1000);
    if (body.content !== undefined) {
      if (typeof body.content !== 'string') throw new Error('content must be text');
      if (body.content.length > 150_000) throw new Error('content is too long');
      data.content = body.content;
    }
    url('cover_image_url');
    text('cover_image_alt', 300);
    text('author_name', 150);
    url('author_url');
    bool('is_guest_post');
    bool('sponsored_links');
    text('seo_title', 300);
    text('seo_description', 500);
    url('canonical_url');
    if (body.tags !== undefined) {
      const list = Array.isArray(body.tags) ? body.tags : String(body.tags || '').split(',');
      data.tags = [...new Set(list.map((t) => String(t).trim()).filter(Boolean))].slice(0, 20);
      if (data.tags.some((t) => t.length > 50)) throw new Error('tags must be 50 characters or less');
    }
    text('category', 40);
    if (data.category && !BLOG_CATEGORIES.includes(data.category)) throw new Error('category is not a known blog category');
    if (body.status !== undefined) {
      if (!['draft', 'published'].includes(body.status)) throw new Error('status must be draft or published');
      data.status = body.status;
    }
  } catch (err) {
    return { error: err.message };
  }

  if (data.slug !== undefined || (!partial && data.title)) {
    const slug = slugify(data.slug || data.title);
    if (!slug) return { error: 'slug must contain letters or numbers' };
    data.slug = slug;
  }
  if (data.author_name === null) data.author_name = 'PluggPress';
  return { data };
}

const noDb = (res) => res.status(503).json({ message: 'Blog is not available right now.' });
const serverError = (res, err, what) => {
  if (err.code === '23505') return res.status(409).json({ message: 'Another post already uses that URL slug.' });
  console.error(`Blog ${what} error:`, err.message);
  return res.status(500).json({ message: 'Server error' });
};
const parseId = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);

// ── Admin ─────────────────────────────────────────────────────────────────────
// Registered before /:slug so "admin" is never treated as a slug.

router.get('/admin/posts', auth, async (req, res) => {
  if (!pool) return noDb(res);
  try {
    await ensureBlogTable();
    const { rows } = await pool.query(
      `SELECT ${LIST_COLUMNS}, status, created_at FROM blog_posts ORDER BY COALESCE(published_at, created_at) DESC, id DESC`
    );
    res.json({ posts: rows });
  } catch (err) { serverError(res, err, 'admin list'); }
});

router.get('/admin/posts/:id', auth, async (req, res) => {
  if (!pool) return noDb(res);
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ message: 'Post not found' });
  try {
    await ensureBlogTable();
    const { rows } = await pool.query(`SELECT ${FULL_COLUMNS} FROM blog_posts WHERE id = $1`, [id]);
    if (!rows.length) return res.status(404).json({ message: 'Post not found' });
    res.json({ post: rows[0] });
  } catch (err) { serverError(res, err, 'admin get'); }
});

router.post('/admin/posts', auth, async (req, res) => {
  if (!pool) return noDb(res);
  const { data, error } = parsePostInput(req.body);
  if (error) return res.status(400).json({ message: error });
  data.status = data.status || 'draft';
  if (data.status === 'published') data.published_at = new Date();
  const keys = Object.keys(data);
  try {
    await ensureBlogTable();
    const { rows } = await pool.query(
      `INSERT INTO blog_posts (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})
       RETURNING ${FULL_COLUMNS}`,
      keys.map((k) => data[k])
    );
    res.status(201).json({ post: rows[0] });
  } catch (err) { serverError(res, err, 'create'); }
});

router.put('/admin/posts/:id', auth, async (req, res) => {
  if (!pool) return noDb(res);
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ message: 'Post not found' });
  const { data, error } = parsePostInput(req.body, { partial: true });
  if (error) return res.status(400).json({ message: error });
  const keys = Object.keys(data);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`);
  // First publish stamps the date; going back to draft keeps it, so re-publishing
  // doesn't move an old post to the top of the blog.
  if (data.status === 'published') sets.push('published_at = COALESCE(published_at, now())');
  sets.push('updated_at = now()');
  try {
    await ensureBlogTable();
    const { rows } = await pool.query(
      `UPDATE blog_posts SET ${sets.join(', ')} WHERE id = $1 RETURNING ${FULL_COLUMNS}`,
      [id, ...keys.map((k) => data[k])]
    );
    if (!rows.length) return res.status(404).json({ message: 'Post not found' });
    res.json({ post: rows[0] });
  } catch (err) { serverError(res, err, 'update'); }
});

router.delete('/admin/posts/:id', auth, async (req, res) => {
  if (!pool) return noDb(res);
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ message: 'Post not found' });
  try {
    await ensureBlogTable();
    const { rows } = await pool.query('DELETE FROM blog_posts WHERE id = $1 RETURNING id', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Post not found' });
    res.json({ message: 'Post deleted' });
  } catch (err) { serverError(res, err, 'delete'); }
});

// ── Public ────────────────────────────────────────────────────────────────────

router.get('/', async (req, res) => {
  if (!pool) return res.json({ posts: [], total: 0, page: 1, pageSize: 12 });
  const pageSize = Math.min(Math.max(parseInt(req.query.limit, 10) || 12, 1), 50);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  try {
    await ensureBlogTable();
    const [{ rows }, count] = await Promise.all([
      pool.query(
        `SELECT ${LIST_COLUMNS} FROM blog_posts WHERE status = 'published'
         ORDER BY published_at DESC, id DESC LIMIT $1 OFFSET $2`,
        [pageSize, (page - 1) * pageSize]
      ),
      pool.query(`SELECT count(*)::int AS n FROM blog_posts WHERE status = 'published'`),
    ]);
    res.json({ posts: rows, total: count.rows[0].n, page, pageSize });
  } catch (err) { serverError(res, err, 'list'); }
});

router.get('/sitemap', async (req, res) => {
  if (!pool) return res.json({ posts: [] });
  try {
    await ensureBlogTable();
    const { rows } = await pool.query(
      `SELECT slug, published_at, updated_at FROM blog_posts WHERE status = 'published' ORDER BY published_at DESC LIMIT 5000`
    );
    res.json({ posts: rows });
  } catch (err) { serverError(res, err, 'sitemap'); }
});

router.get('/:slug', async (req, res) => {
  if (!pool) return res.status(404).json({ message: 'Post not found' });
  const slug = String(req.params.slug || '').toLowerCase();
  if (!/^[a-z0-9-]{1,200}$/.test(slug)) return res.status(404).json({ message: 'Post not found' });
  try {
    await ensureBlogTable();
    const { rows } = await pool.query(
      `SELECT ${FULL_COLUMNS} FROM blog_posts WHERE slug = $1 AND status = 'published'`,
      [slug]
    );
    if (!rows.length) return res.status(404).json({ message: 'Post not found' });
    res.json({ post: rows[0] });
  } catch (err) { serverError(res, err, 'get'); }
});

export default router;
