-- Blog categories for the PluggPress blog redesign (ppdb).
-- ADDITIVE ONLY: one nullable column on blog_posts; no existing row, slug,
-- SEO field or published date changes (every current post starts uncategorised).
-- Idempotent: safe to run twice. The API runs the same DDL on first use
-- (routes/blog.js ensureBlogTable -> CATEGORY_DDL).
--
-- Rollback (drops only the category assignments):
--   ALTER TABLE blog_posts DROP COLUMN IF EXISTS category;
BEGIN;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS category VARCHAR(40)
      CHECK (category IN ('artist-features', 'music-promotion', 'genius-lyrics', 'artist-guides'));
COMMIT;
