-- Record completion transitions. Existing completed tasks intentionally remain NULL
-- because their historical completion date cannot be recovered reliably.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- Support organization-scoped task date ranges and ordered activity feeds.
CREATE INDEX IF NOT EXISTS idx_tasks_org_due_date
  ON tasks (organization_id, due_date);
CREATE INDEX IF NOT EXISTS idx_tasks_org_completed_at
  ON tasks (organization_id, completed_at)
  WHERE completed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_activity_items_timestamp
  ON activity_items (timestamp);
