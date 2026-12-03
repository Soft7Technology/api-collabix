import { db } from "../db/index.js";

export interface LeaveInput {
  memberId: string;
  managerId?: string | null;
  type: string;
  startDate: string;
  endDate: string;
  reason?: string;
  attachmentUrl?: string;
  attachmentName?: string;
}

function mapLeaveRow(r: any) {
  return {
    id: r.id,
    memberId: r.member_id,
    managerId: r.manager_id ?? null,
    type: r.type,
    startDate: r.start_date,
    endDate: r.end_date,
    status: r.status,
    reason: r.reason,
    attachmentUrl: r.attachment_url,
    attachmentName: r.attachment_name,
    reviewedBy: r.reviewed_by ?? null,
    reviewedAt: r.reviewed_at ?? null,
    rejectionReason: r.rejection_reason ?? null,
  };
}

export class LeaveService {
  static async getById(
    id: string,
    organizationId?: string | null,
    isSuperAdmin?: boolean,
  ) {
    let queryStr = "SELECT * FROM leaves WHERE id = $1";
    const params: any[] = [id];
    if (organizationId && !isSuperAdmin) {
      queryStr += " AND (organization_id = $2 OR organization_id IS NULL)";
      params.push(organizationId);
    }
    queryStr += ";";

    const { rows } = await db.query(queryStr, params);
    const r = rows[0];
    if (!r) return null;
    return mapLeaveRow(r);
  }
  static async canReview(
    leaveId: string,
    organizationId: string,
    reviewerId: string,
    roleName: string,
  ) {
    const { rows } = await db.query(
      `SELECT 1
     FROM leaves l
     JOIN users employee ON employee.id = l.member_id
     WHERE l.id = $1
       AND l.organization_id = $2
       AND employee.organization_id = $2
       AND (
         $3 = 'Admin'
         OR ($3 = 'Manager' AND COALESCE(l.manager_id, employee.manager_id) = $4)
       )
     LIMIT 1`,
      [leaveId, organizationId, roleName, reviewerId],
    );

    return rows.length > 0;
  }
  static async create(leave: LeaveInput, organizationId?: string | null) {
    const empRes = await db.query(
      `SELECT id, organization_id, manager_id, status
       FROM users
       WHERE id = $1
       LIMIT 1;`,
      [leave.memberId],
    );
    const employee = empRes.rows[0];
    if (!employee) {
      const error = new Error("Employee not found.") as any;
      error.status = 404;
      throw error;
    }

    if (organizationId && employee.organization_id !== organizationId) {
      const error = new Error(
        "Employee does not belong to your organization.",
      ) as any;
      error.status = 403;
      throw error;
    }

    const resolvedOrgId = organizationId || employee.organization_id || null;
    let resolvedManagerId: string | null = employee.manager_id || null;

    if (leave.managerId !== undefined && leave.managerId !== null) {
      const trimmedManagerId = leave.managerId.trim();
      if (trimmedManagerId) {
        if (trimmedManagerId === leave.memberId) {
          const error = new Error(
            "You cannot assign yourself as the approving manager.",
          ) as any;
          error.status = 400;
          throw error;
        }

        const mgrRes = await db.query(
          `SELECT u.id
           FROM users u
           JOIN roles r ON u.role_id = r.id
           WHERE u.id = $1
             AND u.organization_id = $2
             AND u.status = 'ACTIVE'
             AND u.is_super_admin = false
             AND r.name IN ('Manager', 'Admin')
           LIMIT 1;`,
          [trimmedManagerId, resolvedOrgId],
        );

        if (!mgrRes.rows[0]) {
          const error = new Error(
            "Specified manager must be an active Manager or Admin in your organization.",
          ) as any;
          error.status = 400;
          throw error;
        }

        resolvedManagerId = mgrRes.rows[0].id;
      }
    }

    const id = `l${Date.now()}`;
    const { rows } = await db.query(
      `INSERT INTO leaves (id, member_id, manager_id, type, start_date, end_date, status, reason, attachment_url, attachment_name, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8, $9, $10)
       RETURNING *;`,
      [
        id,
        leave.memberId,
        resolvedManagerId,
        leave.type,
        leave.startDate,
        leave.endDate,
        leave.reason || null,
        leave.attachmentUrl || null,
        leave.attachmentName || null,
        resolvedOrgId,
      ],
    );
    const created = rows[0];
    if (!created) return null;
    return mapLeaveRow(created);
  }
  static async getLeaveRequestRecipients(
    memberId: string,
    organizationId: string,
    managerId?: string | null,
  ) {
    const { rows } = await db.query(
      `
    SELECT DISTINCT
      recipient.id,
      recipient.name,
      recipient.email,
      recipient_role.name AS role_name,
      employee.name AS employee_name
    FROM users employee
    INNER JOIN users recipient
      ON recipient.organization_id = employee.organization_id
    INNER JOIN roles recipient_role
      ON recipient_role.id = recipient.role_id
    WHERE employee.id = $1
      AND employee.organization_id = $2
      AND employee.status = 'ACTIVE'
      AND recipient.status = 'ACTIVE'
      AND recipient.is_super_admin = false
      AND recipient.email IS NOT NULL
      AND TRIM(recipient.email) <> ''
      AND (
        recipient_role.name = 'Admin'
        OR recipient.id = COALESCE($3, employee.manager_id)
      )
    `,
      [memberId, organizationId, managerId || null],
    );

    return rows;
  }
  static async updateStatus(
    id: string,
    status: "APPROVED" | "REJECTED",
    organizationId: string,
    reviewerId: string,
    rejectionReason?: string,
  ) {
    if (!organizationId || !reviewerId) {
      throw new Error("Organization and reviewer are required");
    }

    const { rows } = await db.query(
      `UPDATE leaves
     SET
       status = $1,
       reviewed_by = $2,
       reviewed_at = NOW(),
       rejection_reason = $3
     WHERE id = $4
       AND organization_id = $5
       AND status = 'PENDING'
     RETURNING *`,
      [
        status,
        reviewerId,
        status === "REJECTED" ? rejectionReason || null : null,
        id,
        organizationId,
      ],
    );

    const updated = rows[0];

    if (!updated) return null;

    return mapLeaveRow(updated);
  }
}
