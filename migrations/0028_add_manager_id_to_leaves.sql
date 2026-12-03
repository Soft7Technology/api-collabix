-- 0028_add_manager_id_to_leaves.sql
-- Store the target approving manager on each leave request so teammates can
-- specify their manager in the apply-leave payload and route approvals to them.

ALTER TABLE leaves
  ADD COLUMN IF NOT EXISTS manager_id VARCHAR NULL;

ALTER TABLE leaves
  DROP CONSTRAINT IF EXISTS leaves_manager_id_fkey;

ALTER TABLE leaves
  ADD CONSTRAINT leaves_manager_id_fkey
    FOREIGN KEY (manager_id)
    REFERENCES users(id)
    ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_leaves_manager_id
  ON leaves(manager_id);

-- Backfill existing leave records from the employee's assigned manager where missing
UPDATE leaves l
SET manager_id = u.manager_id
FROM users u
WHERE l.member_id = u.id
  AND l.manager_id IS NULL
  AND u.manager_id IS NOT NULL;
