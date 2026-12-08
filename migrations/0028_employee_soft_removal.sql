-- Preserve employee records and record who removed an account.
ALTER TABLE users ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS removed_by VARCHAR REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_users_org_active
  ON users (organization_id, status);
