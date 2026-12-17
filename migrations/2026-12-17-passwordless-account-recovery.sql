-- Admin-approved, browser-bound passwordless account recovery.
-- The browser session hash binds approval to the same browser that submitted the request.
CREATE TABLE IF NOT EXISTS passwordless_recovery_requests (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_hash VARCHAR(64) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  expires_at TIMESTAMPTZ NOT NULL,
  approved_by INTEGER REFERENCES users(id),
  approved_at TIMESTAMPTZ,
  rejected_by INTEGER REFERENCES users(id),
  rejected_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  admin_note VARCHAR(1000) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_passwordless_recovery_status_created
  ON passwordless_recovery_requests(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_passwordless_recovery_session
  ON passwordless_recovery_requests(session_hash, expires_at DESC);
