-- First-party anonymous visitor sessions and page-view history.
-- No raw IP address, query string, or chat content is stored.
CREATE TABLE IF NOT EXISTS site_visitors (
  visitor_id VARCHAR(80) PRIMARY KEY,
  country VARCHAR(2),
  city VARCHAR(100),
  region VARCHAR(100),
  current_path VARCHAR(500),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_site_visitors_last_seen
  ON site_visitors(last_seen_at DESC);
CREATE TABLE IF NOT EXISTS site_visitor_page_views (
  id BIGSERIAL PRIMARY KEY,
  visitor_id VARCHAR(80) NOT NULL REFERENCES site_visitors(visitor_id) ON DELETE CASCADE,
  page_path VARCHAR(500) NOT NULL,
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_site_visitor_page_views_visitor_viewed
  ON site_visitor_page_views(visitor_id, viewed_at DESC);
