-- Add optional supporter-uploaded payment evidence.
-- Supported formats are validated by the application: JPEG, PNG, WebP and PDF.
-- Maximum upload size is enforced by the application at 2 MiB.
ALTER TABLE contributions
  ADD COLUMN IF NOT EXISTS proof_data TEXT,
  ADD COLUMN IF NOT EXISTS proof_mime VARCHAR(40),
  ADD COLUMN IF NOT EXISTS proof_filename VARCHAR(120);
