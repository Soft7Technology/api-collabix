-- Migration 0029: Support ticket ownership for per-user access control.
--
-- Tickets were only scoped by organization, so every member of a workspace could
-- read every ticket. support_tickets.user_id already existed but was never set.
-- This migration backfills the owner of existing tickets from the opening
-- message of each ticket (the earliest reply written by a member of the same
-- organization) and indexes the column used by the new access checks.
--
-- Non-destructive: only fills NULL user_id values; no rows are deleted.
-- Rollback (if ever required):
--   DROP INDEX IF EXISTS idx_support_tickets_org_user;
--   (backfilled user_id values may be left in place; they are not used by older code)

UPDATE support_tickets t
SET user_id = first_reply.sender_id
FROM (
  SELECT DISTINCT ON (r.ticket_id) r.ticket_id, r.sender_id
  FROM support_ticket_replies r
  JOIN support_tickets st ON st.id = r.ticket_id
  JOIN users u ON u.id = r.sender_id
  WHERE r.sender_id IS NOT NULL
    AND u.organization_id = st.organization_id
    AND COALESCE(u.is_super_admin, FALSE) = FALSE
  ORDER BY r.ticket_id, r.created_at ASC
) AS first_reply
WHERE t.id = first_reply.ticket_id
  AND t.user_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_support_tickets_org_user
  ON support_tickets(organization_id, user_id);
