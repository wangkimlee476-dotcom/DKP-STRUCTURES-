-- Separate payment approval from the later supporter balance credit.
-- Approval records the admin's review; only the distinct credit action changes verified totals.
ALTER TABLE contributions
  ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

ALTER TABLE contributions
  DROP CONSTRAINT IF EXISTS contributions_status_check;

ALTER TABLE contributions
  ADD CONSTRAINT contributions_status_check
  CHECK (status IN ('pending', 'approved', 'verified', 'rejected'));

CREATE INDEX IF NOT EXISTS idx_contributions_approved_created
  ON contributions(approved_at DESC)
  WHERE status = 'approved';
