import crypto from "crypto";
import { db } from "../db/index.js";

/**
 * Tenant-ownership checks for IDs supplied by clients (project, sprint, member).
 * Records must never be attached to, or recount, another organization's data.
 */

export class OwnershipError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Collision-resistant ID with the existing "<prefix><timestamp>" shape (still sorts by time). */
export function newEntityId(prefix: string): string {
  return `${prefix}${Date.now()}${crypto.randomBytes(3).toString("hex")}`;
}

export async function assertProjectInOrg(projectId: unknown, organizationId: string | null | undefined) {
  if (typeof projectId !== "string" || !projectId) {
    throw new OwnershipError("Project is required.");
  }
  if (!organizationId) return;
  const { rows } = await db.query(
    "SELECT 1 FROM projects WHERE id = $1 AND organization_id = $2 LIMIT 1;",
    [projectId, organizationId],
  );
  if (!rows.length) throw new OwnershipError("Project not found.", 404);
}

/** A sprint must belong to the organization and, when given, to the task's project. */
export async function assertSprintInOrg(
  sprintId: unknown,
  organizationId: string | null | undefined,
  projectId?: string | null,
) {
  if (sprintId === undefined || sprintId === null || sprintId === "") return;
  if (typeof sprintId !== "string") throw new OwnershipError("Invalid sprint.");
  const params: unknown[] = [sprintId];
  let sql = "SELECT project_id FROM sprints WHERE id = $1";
  if (organizationId) {
    params.push(organizationId);
    sql += ` AND organization_id = $${params.length}`;
  }
  const { rows } = await db.query(`${sql} LIMIT 1;`, params);
  if (!rows.length) throw new OwnershipError("Sprint not found.", 404);
  if (projectId && rows[0].project_id && rows[0].project_id !== projectId) {
    throw new OwnershipError("Sprint belongs to a different project.");
  }
}

/** De-duplicates member IDs and rejects any that are not active users of the organization. */
export async function normalizeOrgMemberIds(
  ids: unknown,
  organizationId: string | null | undefined,
): Promise<string[]> {
  if (!Array.isArray(ids)) return [];
  const unique = [...new Set(ids.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()))];
  if (!unique.length || !organizationId) return unique;
  const { rows } = await db.query(
    "SELECT id FROM users WHERE id = ANY($1::varchar[]) AND organization_id = $2;",
    [unique, organizationId],
  );
  const valid = new Set(rows.map((r: any) => r.id));
  const invalid = unique.filter((id) => !valid.has(id));
  if (invalid.length) throw new OwnershipError("Some members do not belong to your organization.");
  return unique;
}
