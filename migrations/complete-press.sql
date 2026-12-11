-- Complete Press Bundle (PluggPress side). ADDITIVE ONLY: two new tables, no
-- change to any existing table. The API also creates them on first use
-- (utils/completePress.js ensureCompletePressTables), exactly like this file.
--
--   complete_press_orders  the ONE parent order of a $15 (pre-tax) bundle:
--                          customer + article snapshot, the Cry808 and
--                          ArtistHeat submission ids, the ONE Stripe payment,
--                          tax kept apart from revenue, and each service's
--                          own fulfillment status.
--   genius_submissions     the Genius lyrics page part (one per order). Lyrics
--                          are stored exactly as typed (line breaks, spacing,
--                          section headers).
CREATE TABLE IF NOT EXISTS complete_press_orders (
  id                        SERIAL PRIMARY KEY,
  bundle_ref                VARCHAR(64)  NOT NULL UNIQUE,
  customer_name             VARCHAR(255) NOT NULL,
  customer_email            VARCHAR(255) NOT NULL,
  article_title             VARCHAR(500) NOT NULL,
  article_content           TEXT         NOT NULL,
  genre                     VARCHAR(100),
  instagram_url             VARCHAR(200),
  youtube_url               VARCHAR(500),
  spotify_url               VARCHAR(500),
  soundcloud_url            VARCHAR(500),
  apple_music_url           VARCHAR(500),
  artwork_url               TEXT,
  cry808_submission_id      BIGINT,
  artistheat_submission_id  BIGINT       NOT NULL,
  stripe_session_id         VARCHAR(255) UNIQUE,
  stripe_payment_intent     VARCHAR(255),
  subtotal_cents            INTEGER      NOT NULL DEFAULT 1500,
  tax_cents                 INTEGER,
  total_cents               INTEGER,
  fee_cents                 INTEGER,
  payment_status            VARCHAR(20)  NOT NULL DEFAULT 'pending'
                            CHECK (payment_status IN ('pending', 'paid', 'expired', 'abandoned')),
  paid_at                   TIMESTAMPTZ,
  emails_sent_at            TIMESTAMPTZ,  -- customer confirmation sent
  owner_email_sent_at       TIMESTAMPTZ,  -- internal notification sent
  finance_entry_id          INTEGER,
  cry808_status             VARCHAR(20)  NOT NULL DEFAULT 'pending' CHECK (cry808_status IN ('pending', 'in_progress', 'completed')),
  cry808_url                TEXT,
  cry808_completed_at       TIMESTAMPTZ,
  artistheat_status         VARCHAR(20)  NOT NULL DEFAULT 'pending' CHECK (artistheat_status IN ('pending', 'in_progress', 'completed')),
  artistheat_url            TEXT,
  artistheat_completed_at   TIMESTAMPTZ,
  created_at                TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS complete_press_orders_status_idx ON complete_press_orders (payment_status, created_at DESC);

CREATE TABLE IF NOT EXISTS genius_submissions (
  id                  SERIAL PRIMARY KEY,
  order_id            INTEGER      NOT NULL UNIQUE REFERENCES complete_press_orders(id) ON DELETE CASCADE,
  artist_name         VARCHAR(255) NOT NULL,
  song_title          VARCHAR(500) NOT NULL,
  featured_artists    VARCHAR(500),
  producer_credits    VARCHAR(1000),
  release_date        DATE,
  genius_artist_url   VARCHAR(500),
  streaming_url       VARCHAR(500) NOT NULL,
  lyrics              TEXT         NOT NULL,
  additional_info     TEXT,
  same_song_as_article BOOLEAN     NOT NULL DEFAULT false,
  separate_artwork    BOOLEAN      NOT NULL DEFAULT false,
  artwork_url         TEXT,
  payment_status      VARCHAR(20)  NOT NULL DEFAULT 'pending'
                      CHECK (payment_status IN ('pending', 'paid', 'expired', 'abandoned')),
  fulfillment_status  VARCHAR(20)  NOT NULL DEFAULT 'pending' CHECK (fulfillment_status IN ('pending', 'in_progress', 'completed')),
  genius_url          TEXT,
  completed_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now()
);
