/**
 * Central access policy for privacy-sensitive data (screen monitoring and
 * support tickets). Every query that returns another employee's monitoring
 * records or tickets must be scoped through these helpers so the rules live in
 * one place and are enforced in SQL, never only in the UI.
 *
 * Role ranks (see migrations/0002): 1 = Admin, 2 = Manager, 3 = Team leader / Hr,
 * 4 = Teammates. Lower rank number = more authority.
 */

export interface PolicyViewer {
  id: string;
  organization_id?: string | null;
  role_rank?: number | null;
  role_name?: string | null;
  is_super_admin?: boolean | null;
  permissions?: string[];
}

export function viewerRank(viewer: PolicyViewer): number {
  const rank = Number(viewer.role_rank);
  return Number.isFinite(rank) && rank > 0 ? rank : 4;
}

/** Organization administrator (rank 1 / wildcard permission) or platform super admin. */
export function isOrgAdmin(viewer: PolicyViewer): boolean {
  if (viewer.is_super_admin) return true;
  if (viewerRank(viewer) <= 1) return true;
  if (viewer.permissions?.includes("*")) return true;
  const name = (viewer.role_name || "").toLowerCase();
  return name === "admin" || name === "super admin";
}

/**
 * Users in the viewer's reporting chain (direct and indirect reports via
 * users.manager_id), restricted to the viewer's organization.
 * Returns a SQL sub-select producing a single `id` column.
 */
function reportingChainSql(viewerIdx: number, orgIdx: number): string {
  return `(
    WITH RECURSIVE reports AS (
      SELECT ru.id, 1 AS depth FROM users ru
      WHERE ru.manager_id = $${viewerIdx} AND ru.organization_id = $${orgIdx}
      UNION
      SELECT ru2.id, reports.depth + 1 FROM users ru2
      JOIN reports ON ru2.manager_id = reports.id
      WHERE ru2.organization_id = $${orgIdx} AND reports.depth < 10
    )
    SELECT id FROM reports
  )`;
}

/**
 * Returns a SQL condition restricting `userIdColumn` to the employees whose
 * monitoring data (screenshots, work/idle/break time, clock in/out) the viewer
 * may see. Parameters are appended to `params`.
 *
 * - Admin / super admin: everyone in the viewer's organization.
 * - Manager / Team leader / Hr (rank 2-3): themselves, plus employees with a
 *   strictly lower authority (higher rank number) who either share a project
 *   with them or are in their reporting chain. Peers and superiors are never
 *   visible.
 * - Teammates: only themselves.
 *
 * The caller is still responsible for the organization filter on the target
 * rows; this condition additionally pins targets to the viewer's organization.
 */
export function monitoringScopeSql(
  viewer: PolicyViewer,
  params: unknown[],
  userIdColumn: string,
): string {
  // Only push parameters that the returned SQL actually references: Postgres
  // rejects untyped parameters that never appear in the statement.
  if (isOrgAdmin(viewer)) {
    if (viewer.is_super_admin && !viewer.organization_id) return "TRUE";
    params.push(viewer.organization_id ?? null);
    return `${userIdColumn} IN (SELECT ou.id FROM users ou WHERE ou.organization_id = $${params.length})`;
  }

  const rank = viewerRank(viewer);
  params.push(viewer.id);
  const viewerIdx = params.length;

  if (rank >= 4) {
    return `${userIdColumn} = $${viewerIdx}`;
  }

  params.push(viewer.organization_id ?? null);
  const orgIdx = params.length;
  params.push(rank);
  const rankIdx = params.length;

  return `(
    ${userIdColumn} = $${viewerIdx}
    OR ${userIdColumn} IN (
      SELECT tu.id
      FROM users tu
      JOIN roles tr ON tr.id = tu.role_id
      WHERE tu.organization_id = $${orgIdx}
        AND tr.rank > $${rankIdx}
        AND (
          tu.id IN (
            SELECT pm2.member_id FROM project_members pm2
            WHERE pm2.project_id IN (
              SELECT pm1.project_id FROM project_members pm1 WHERE pm1.member_id = $${viewerIdx}
            )
          )
          OR tu.id IN ${reportingChainSql(viewerIdx, orgIdx)}
        )
    )
  )`;
}

/**
 * Returns a SQL condition restricting support tickets (aliased `ticketAlias`)
 * to those the viewer may see. Always pins tickets to the viewer's organization.
 *
 * - Admin / super admin: every ticket of the organization.
 * - Manager (rank 2): their own tickets and tickets opened by their reporting chain.
 * - Everyone else: only tickets they opened.
 *
 * Legacy tickets without a recorded owner (user_id IS NULL) are visible to
 * organization admins only.
 */
export function ticketScopeSql(
  viewer: PolicyViewer,
  params: unknown[],
  ticketAlias = "t",
): string {
  params.push(viewer.organization_id ?? null);
  const orgIdx = params.length;
  const orgCondition = `${ticketAlias}.organization_id = $${orgIdx}`;

  if (isOrgAdmin(viewer)) {
    return orgCondition;
  }

  params.push(viewer.id);
  const viewerIdx = params.length;

  if (viewerRank(viewer) === 2) {
    return `(${orgCondition} AND (
      ${ticketAlias}.user_id = $${viewerIdx}
      OR ${ticketAlias}.user_id IN ${reportingChainSql(viewerIdx, orgIdx)}
    ))`;
  }

  return `(${orgCondition} AND ${ticketAlias}.user_id = $${viewerIdx})`;
}
