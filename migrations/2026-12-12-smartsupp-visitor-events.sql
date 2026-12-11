-- Smartsupp visitor activity: pseudonymous visitor IDs and event metadata only.
-- Apply through the controlled Neon migration process before deploying the Worker.
CREATE TABLE IF NOT EXISTS visitor_events (
  id BIGSERIAL PRIMARY KEY,
  webhook_id VARCHAR(200) UNIQUE NOT NULL,
  visitor_id VARCHAR(80) NOT NULL,
  event_type VARCHAR(40) NOT NULL CHECK (event_type IN ('visitor.connected', 'visitor.disconnected')),
  page_path VARCHAR(500),
  event_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_visitor_events_visitor_received
  ON visitor_events(visitor_id, received_at DESC);
