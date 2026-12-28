import crypto from "crypto";
import { db, pool } from "../db/index.js";
import { hashToken } from "./authService.js";
import { emailService } from "./emailService.js";
import { config } from "../config/index.js";
import { DateRange, nextDate } from "../utils/dateRange.js";
import { isOrgAdmin, monitoringScopeSql, type PolicyViewer } from "../utils/accessPolicy.js";

export interface TeamMemberInput {
  name: string;
  role: string;
  email: string;
  avatarColor: string;
  initials: string;
}

export class MemberService {
  /**
   * IDs of the members whose screen captures the requester may view, or null when
   * unrestricted (org admins and internal calls without a user context).
   * Work-time metrics are visible to everyone in the organization.
   */
  private static async getMonitorableIds(
    organizationId: string | null | undefined,
    userCtx?: { id: string; roleName?: string; roleRank?: number; organizationId?: string | null; isSuperAdmin?: boolean },
  ): Promise<Set<string> | null> {
    if (!userCtx) return null;
    const viewer: PolicyViewer = {
      id: userCtx.id,
      organization_id: userCtx.organizationId ?? organizationId ?? null,
      role_rank: userCtx.roleRank,
      role_name: userCtx.roleName,
      is_super_admin: userCtx.isSuperAdmin,
    };
    if (isOrgAdmin(viewer)) return null;
    const params: unknown[] = [];
    const scope = monitoringScopeSql(viewer, params, "u.id");
    const { rows } = await db.query(`SELECT u.id FROM users u WHERE ${scope};`, params);
    return new Set(rows.map((r: any) => r.id));
  }

  /** Flags members whose screen captures the requester may not view (work time stays visible). */
  private static redactMonitoring<T extends Record<string, any>>(member: T, allowed: Set<string> | null): T {
    if (!allowed || allowed.has(member.id)) return member;
    return { ...member, screenshotsRestricted: true };
  }

  private static mapMemberWithMonitoring(r: any, includeOngoing: boolean) {
    const screenshotInterval = Number(r.org_screenshot_interval) || 300;
    const staleWindowMs = Math.max(7 * 60 * 1000, (screenshotInterval + 180) * 1000);
    const nowMs = Date.now();

    const latestLogMs = r.latest_log_time ? new Date(r.latest_log_time).getTime() : 0;
    const activePingMs = r.active_session_last_ping ? new Date(r.active_session_last_ping).getTime() : 0;

    const isLunch =
      r.latest_log_status === "lunch" && r.latest_log_path === "LUNCH_START";
    const isStopped =
      r.latest_log_status === "stopped" || r.latest_log_path === "SESSION_STOPPED";
    const isWorkingLog =
      r.latest_log_status === "active" || r.latest_log_status === "inactive";

    const hasRecentSession =
      !isLunch &&
      !isStopped &&
      ((latestLogMs > 0 && nowMs - latestLogMs < staleWindowMs && isWorkingLog) ||
        (activePingMs > 0 && nowMs - activePingMs < staleWindowMs));

    const status = hasRecentSession ? "Active" : isLunch ? "Break" : "Offline";

    const todayIst = new Date(nowMs).toLocaleDateString("en-CA", {
      timeZone: "Asia/Kolkata",
    });
    const latestLogIst = r.latest_log_time
      ? new Date(r.latest_log_time).toLocaleDateString("en-CA", {
          timeZone: "Asia/Kolkata",
        })
      : "";
    const activePingIst = r.active_session_last_ping
      ? new Date(r.active_session_last_ping).toLocaleDateString("en-CA", {
          timeZone: "Asia/Kolkata",
        })
      : "";

    let ongoingSeconds = 0;
    let ongoingIdleSeconds = 0;
    let ongoingLunchSeconds = 0;

    if (includeOngoing && status === "Active") {
      // Measure elapsed time in the current unflushed capture interval so
      // teammate timers update continuously between screenshot uploads.
      const anchorMs =
        latestLogMs > 0 && latestLogIst === todayIst && isWorkingLog
          ? latestLogMs
          : activePingMs > 0 && activePingIst === todayIst
            ? activePingMs
            : 0;

      if (anchorMs > 0) {
        const rawOngoing = Math.max(0, Math.floor((nowMs - anchorMs) / 1000));
        ongoingSeconds = Math.min(rawOngoing, Math.floor(staleWindowMs / 1000));
        if (r.latest_log_status === "inactive") {
          ongoingIdleSeconds = ongoingSeconds;
        }
      }
    } else if (
      includeOngoing &&
      status === "Break" &&
      latestLogMs > 0 &&
      latestLogIst === todayIst
    ) {
      const rawLunch = Math.max(0, Math.floor((nowMs - latestLogMs) / 1000));
      ongoingLunchSeconds = Math.min(rawLunch, 4 * 3600);
    }

    return {
      id: r.id,
      name: r.name,
      role: r.system_role_name || r.role || "Teammates",
      designation: r.role,
      position: r.role,
      email: r.email,
      avatarColor: r.avatar_color,
      initials: r.initials,
      roleId: r.role_id,
      roleRank: r.system_role_rank ?? 4,
      isSuperAdmin: !!r.is_super_admin,
      departmentId: r.department_id,
      department: r.department_name,
      managerId: r.manager_id || null,
      managerName: r.manager_name || null,
      status,
      latestLogStatus: r.latest_log_status || null,
      serverNow: new Date(nowMs).toISOString(),
      todaySeconds: (r.today_seconds || 0) + ongoingSeconds,
      todayLunchSeconds: (r.today_lunch_seconds || 0) + ongoingLunchSeconds,
      todayIdleSeconds: (r.today_idle_seconds || 0) + ongoingIdleSeconds,
      clockInTime: r.first_clock_in
        ? new Date(r.first_clock_in).toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
            timeZone: "Asia/Kolkata",
          })
        : null,
      clockOutTime: r.last_clock_out
        ? new Date(r.last_clock_out).toLocaleTimeString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
            timeZone: "Asia/Kolkata",
          })
        : null,
      firstClockIn: r.first_clock_in || null,
      lastClockOut: r.last_clock_out || null,
      canCreateTasks: !!r.can_create_tasks,
    };
  }

  static async getAll(
    organizationId: string | null,
    userCtx?: {
      id: string;
      roleName: string;
      roleRank: number;
      departmentId: string | null;
      organizationId?: string | null;
      isSuperAdmin?: boolean;
    },
    dateRange?: DateRange,
    departmentId?: string,
    filters?: {
      projectId?: string;
      search?: string;
      role?: string;
      status?: string;
      taskAssignment?: string;
      performance?: string;
    },
  ) {
    if (!organizationId) {
      return [];
    }

    const params: any[] = [organizationId];
    const dateConditions: string[] = [];
    if (dateRange?.startDate) {
      params.push(dateRange.startDate);
      dateConditions.push(`sl.captured_at >= ($${params.length}::date::timestamp AT TIME ZONE 'Asia/Kolkata')`);
    }
    if (dateRange?.endDate) {
      params.push(nextDate(dateRange.endDate));
      dateConditions.push(`sl.captured_at < ($${params.length}::date::timestamp AT TIME ZONE 'Asia/Kolkata')`);
    }
    if (dateConditions.length === 0) {
      dateConditions.push(`sl.captured_at >= (date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')`);
      dateConditions.push(`sl.captured_at < ((date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') + INTERVAL '1 day') AT TIME ZONE 'Asia/Kolkata')`);
    }
    const dateCondition = dateConditions.join(" AND ");

    const todayIst = new Date().toLocaleDateString("en-CA", {
      timeZone: "Asia/Kolkata",
    });
    const includeOngoing =
      (!dateRange?.startDate || dateRange.startDate <= todayIst) &&
      (!dateRange?.endDate || dateRange.endDate >= todayIst);

    let queryStr = `
    SELECT u.*, d.name as department_name, sys_role.name as system_role_name, sys_role.rank as system_role_rank,
      mgr.name as manager_name,
      o.screenshot_interval as org_screenshot_interval,
      (SELECT status FROM screen_logs sl WHERE sl.user_id = u.id ORDER BY sl.captured_at DESC LIMIT 1) as latest_log_status,
      (SELECT screenshot_path FROM screen_logs sl WHERE sl.user_id = u.id ORDER BY sl.captured_at DESC LIMIT 1) as latest_log_path,
      (SELECT captured_at FROM screen_logs sl WHERE sl.user_id = u.id ORDER BY sl.captured_at DESC LIMIT 1) as latest_log_time,
      (SELECT GREATEST(ms.started_at, COALESCE((SELECT MAX(mh.captured_at) FROM monitoring_heartbeats mh WHERE mh.session_id = ms.id), ms.started_at))
       FROM monitoring_sessions ms
       WHERE ms.user_id = u.id AND ms.stopped_at IS NULL
       ORDER BY ms.started_at DESC LIMIT 1) as active_session_last_ping,
      (SELECT COALESCE(SUM(sl.duration_seconds), 0)::int FROM screen_logs sl WHERE sl.user_id = u.id AND (sl.status = 'active' OR sl.status = 'inactive' OR (sl.status = 'stopped' AND sl.duration_seconds > 0)) AND ${dateCondition}) as today_seconds,
      (SELECT COALESCE(SUM(sl.duration_seconds), 0)::int FROM screen_logs sl WHERE sl.user_id = u.id AND sl.status = 'lunch' AND ${dateCondition}) as today_lunch_seconds,
      (SELECT COALESCE(SUM(CASE WHEN COALESCE(sl.idle_seconds, 0) > 0 THEN sl.idle_seconds WHEN sl.status = 'inactive' THEN sl.duration_seconds ELSE 0 END), 0)::int FROM screen_logs sl WHERE sl.user_id = u.id AND ${dateCondition}) as today_idle_seconds,
      (SELECT MIN(sl.captured_at) FROM screen_logs sl WHERE sl.user_id = u.id AND ${dateCondition}) as first_clock_in,
      (SELECT MAX(sl.captured_at) FROM screen_logs sl WHERE sl.user_id = u.id AND ${dateCondition}) as last_clock_out
    FROM users u
    LEFT JOIN organizations o ON u.organization_id = o.id
    LEFT JOIN departments d ON u.department_id = d.id
    LEFT JOIN roles sys_role ON u.role_id = sys_role.id
    LEFT JOIN users mgr ON u.manager_id = mgr.id
    WHERE u.organization_id = $1 AND u.status = 'ACTIVE'
  `;

    const isAdminOrManager =
      !userCtx ||
      userCtx.isSuperAdmin ||
      (userCtx.roleRank !== undefined && userCtx.roleRank <= 2) ||
      (userCtx.roleName &&
        ["admin", "super admin", "manager"].includes(
          userCtx.roleName.toLowerCase(),
        ));

    if (!isAdminOrManager && userCtx?.id) {
      params.push(userCtx.id);
      const userIdx = params.length;

      queryStr += ` AND (
      u.id = $${userIdx}
      OR u.id IN (
        SELECT pm2.member_id
        FROM project_members pm2
        WHERE pm2.project_id IN (
          SELECT pm1.project_id
          FROM project_members pm1
          WHERE pm1.member_id = $${userIdx}
        )
      )
    )`;
    }

    queryStr += " AND u.status = 'ACTIVE'";

    // Project membership is constrained in the database, not by a frontend array.
    if (filters?.projectId) {
      params.push(filters.projectId);
      queryStr += ` AND EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = $${params.length}
          AND pm.member_id = u.id
      )`;
    }

    // Role filter supports both the system role and the user's job designation.
    if (filters?.role && filters.role !== "all") {
      params.push(filters.role);
      queryStr += ` AND (LOWER(COALESCE(sys_role.name, '')) = LOWER($${params.length})
        OR LOWER(COALESCE(u.role, '')) = LOWER($${params.length}))`;
    }

    // Department dropdown sends the visible department name on Project Workspace,
    // while other Team pages may send a department UUID.
    const selectedDepartment = departmentId || undefined;
    if (selectedDepartment && selectedDepartment !== "all") {
      params.push(selectedDepartment);
      queryStr += ` AND (u.department_id::text = $${params.length}
        OR LOWER(COALESCE(d.name, '')) = LOWER($${params.length}))`;
    }

    if (filters?.search?.trim()) {
      const searchParam = `%${filters.search.trim()}%`;
      params.push(searchParam);
      const searchIndex = params.length;
      let taskSearch = "";
      if (filters.projectId) {
        params.push(filters.projectId);
        const taskProjectIndex = params.length;
        taskSearch = ` OR EXISTS (
          SELECT 1 FROM tasks search_task
          WHERE search_task.project_id = $${taskProjectIndex}
            AND search_task.title ILIKE $${searchIndex}
            AND POSITION(',' || u.id || ',' IN ',' || REGEXP_REPLACE(COALESCE(search_task.assignee_id, ''), '\\s+', '', 'g') || ',') > 0
        )`;
      }
      queryStr += ` AND (
        u.name ILIKE $${searchIndex}
        OR COALESCE(u.email, '') ILIKE $${searchIndex}
        OR COALESCE(sys_role.name, '') ILIKE $${searchIndex}
        OR COALESCE(u.role, '') ILIKE $${searchIndex}
        OR COALESCE(d.name, '') ILIKE $${searchIndex}
        ${taskSearch}
      )`;
    }

    const { rows } = await db.query(queryStr, params);

    const allowed = await MemberService.getMonitorableIds(organizationId, userCtx);
    let members = rows.map((r: any) =>
      MemberService.redactMonitoring(this.mapMemberWithMonitoring(r, includeOngoing), allowed)
    );

    // Resolve approved leave status server-side for the selected members.
    if (members.length > 0 && filters?.status === "On Leave") {
      const memberIds = members.map((member: any) => String(member.id));
      const { rows: leaveRows } = await db.query(
        `SELECT DISTINCT member_id::text AS member_id
         FROM leaves
         WHERE member_id::text = ANY($1::text[])
           AND status = 'APPROVED'
           AND start_date <= CURRENT_DATE
           AND end_date >= CURRENT_DATE
           AND ($2::text IS NULL OR organization_id::text = $2::text);`,
        [memberIds, organizationId || null],
      );
      const onLeaveIds = new Set(leaveRows.map((row: any) => row.member_id));
      members = members
        .filter((member: any) => onLeaveIds.has(String(member.id)))
        .map((member: any) => ({ ...member, status: "On Leave" }));
    } else if (filters?.status && filters.status !== "all") {
      members = members.filter((member: any) => {
        if (filters.status === "Busy") return member.status === "Busy" || member.status === "Break";
        return String(member.status || "").toLowerCase() === String(filters.status).toLowerCase();
      });
    }

    // Assignment and performance are based on this project's tasks and are
    // evaluated on the server so the browser never filters the full team list.
    if (
      filters?.projectId &&
      ((filters.taskAssignment && filters.taskAssignment !== "all") ||
        (filters.performance && filters.performance !== "all"))
    ) {
      const { rows: taskRows } = await db.query(
        `SELECT assignee_id, status FROM tasks WHERE project_id = $1;`,
        [filters.projectId],
      );
      const taskStats = new Map<string, { total: number; completed: number }>();
      for (const member of members as any[]) {
        taskStats.set(String(member.id), { total: 0, completed: 0 });
      }
      for (const task of taskRows) {
        const assigneeIds = String(task.assignee_id || "")
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        for (const assigneeId of assigneeIds) {
          const stats = taskStats.get(assigneeId);
          if (stats) {
            stats.total += 1;
            if (task.status === "done") stats.completed += 1;
          }
        }
      }

      members = members.filter((member: any) => {
        const stats = taskStats.get(String(member.id)) || { total: 0, completed: 0 };
        if (filters.taskAssignment === "assigned" && stats.total === 0) return false;
        if (filters.taskAssignment === "unassigned" && stats.total > 0) return false;
        if (filters.performance && filters.performance !== "all") {
          const rate = stats.total > 0 ? (stats.completed / stats.total) * 100 : 0;
          if (filters.performance === "high" && rate < 80) return false;
          if (filters.performance === "medium" && (rate < 40 || rate >= 80)) return false;
          if (filters.performance === "low" && rate >= 40) return false;
        }
        return true;
      });
    }

    return members;
  }

  static async getById(
    id: string,
    organizationId?: string | null,
    userCtx?: {
      id: string;
      roleName: string;
      roleRank: number;
      departmentId: string | null;
      organizationId?: string | null;
      isSuperAdmin?: boolean;
    },
  ) {
    let queryStr = `
      SELECT u.*, d.name as department_name, sys_role.name as system_role_name, sys_role.rank as system_role_rank,
        mgr.name as manager_name,
        o.screenshot_interval as org_screenshot_interval,
        (SELECT status FROM screen_logs sl WHERE sl.user_id = u.id ORDER BY sl.captured_at DESC LIMIT 1) as latest_log_status,
        (SELECT screenshot_path FROM screen_logs sl WHERE sl.user_id = u.id ORDER BY sl.captured_at DESC LIMIT 1) as latest_log_path,
        (SELECT captured_at FROM screen_logs sl WHERE sl.user_id = u.id ORDER BY sl.captured_at DESC LIMIT 1) as latest_log_time,
        (SELECT GREATEST(ms.started_at, COALESCE((SELECT MAX(mh.captured_at) FROM monitoring_heartbeats mh WHERE mh.session_id = ms.id), ms.started_at))
         FROM monitoring_sessions ms
         WHERE ms.user_id = u.id AND ms.stopped_at IS NULL
         ORDER BY ms.started_at DESC LIMIT 1) as active_session_last_ping,
        (SELECT COALESCE(SUM(sl.duration_seconds), 0)::int FROM screen_logs sl WHERE sl.user_id = u.id AND (sl.status = 'active' OR sl.status = 'inactive' OR (sl.status = 'stopped' AND sl.duration_seconds > 0)) AND (sl.captured_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) as today_seconds,
        (SELECT COALESCE(SUM(sl.duration_seconds), 0)::int FROM screen_logs sl WHERE sl.user_id = u.id AND sl.status = 'lunch' AND (sl.captured_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) as today_lunch_seconds,
        (SELECT COALESCE(SUM(CASE WHEN COALESCE(sl.idle_seconds, 0) > 0 THEN sl.idle_seconds WHEN sl.status = 'inactive' THEN sl.duration_seconds ELSE 0 END), 0)::int FROM screen_logs sl WHERE sl.user_id = u.id AND (sl.captured_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) as today_idle_seconds,
        (SELECT MIN(sl.captured_at) FROM screen_logs sl WHERE sl.user_id = u.id AND (sl.captured_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) as first_clock_in,
        (SELECT MAX(sl.captured_at) FROM screen_logs sl WHERE sl.user_id = u.id AND (sl.captured_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) as last_clock_out
      FROM users u
      LEFT JOIN organizations o ON u.organization_id = o.id
      LEFT JOIN departments d ON u.department_id = d.id
      LEFT JOIN roles sys_role ON u.role_id = sys_role.id
      LEFT JOIN users mgr ON u.manager_id = mgr.id
      WHERE u.id = $1
    `;
    const params: any[] = [id];

    if (organizationId && !userCtx?.isSuperAdmin) {
      queryStr += ` AND u.organization_id = $2`;
      params.push(organizationId);
    } else if (!userCtx?.isSuperAdmin) {
      return null;
    }

    if (!userCtx?.isSuperAdmin && userCtx?.roleName?.toLowerCase() !== "admin") {
      queryStr += " AND u.status = 'ACTIVE'";
    }

    const isTargetAdminOrManager =
      !userCtx ||
      userCtx.isSuperAdmin ||
      (userCtx.roleRank !== undefined && userCtx.roleRank <= 2) ||
      (userCtx.roleName &&
        (userCtx.roleName.toLowerCase() === "admin" ||
          userCtx.roleName.toLowerCase() === "super admin" ||
          userCtx.roleName.toLowerCase() === "manager"));

    if (!isTargetAdminOrManager && userCtx?.id && userCtx.id !== id) {
      params.push(userCtx.id);
      const userIdx = params.length;
      queryStr += ` AND u.id IN (
        SELECT pm2.member_id 
        FROM project_members pm2 
        WHERE pm2.project_id IN (
          SELECT pm1.project_id 
          FROM project_members pm1 
          WHERE pm1.member_id = $${userIdx}
        )
      )`;
    }

    const { rows } = await db.query(queryStr, params);
    if (!rows[0]) return null;
    const allowed = await MemberService.getMonitorableIds(organizationId, userCtx);
    return MemberService.redactMonitoring(this.mapMemberWithMonitoring(rows[0], true), allowed);
  }

  static async updateTaskRights(
    id: string,
    organizationId: string,
    canCreateTasks: boolean,
  ) {
    const { rows } = await db.query(
      `UPDATE users
       SET can_create_tasks = $1
       WHERE id = $2 AND organization_id = $3
       RETURNING id, name, can_create_tasks AS "canCreateTasks";`,
      [canCreateTasks, id, organizationId],
    );

    if (!rows[0]) {
      throw new Error(`Member with ID '${id}' not found in organization.`);
    }

    return rows[0];
  }

  static async create(member: TeamMemberInput, organizationId?: string | null) {
    const id = `u${Date.now()}`;

    // Resolve Member Role ID
    const roleName =
      member.role.toLowerCase() === "admin" ? "Admin" : "Teammates";
    const roleRes = await db.query("SELECT id FROM roles WHERE name = $1;", [
      roleName,
    ]);
    const roleId = roleRes.rows[0]?.id;

    const { rows } = await db.query(
      `INSERT INTO users (id, name, role, email, avatar_color, initials, role_id, status, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8)
       RETURNING *;`,
      [
        id,
        member.name,
        member.role,
        member.email.toLowerCase().trim(),
        member.avatarColor,
        member.initials,
        roleId,
        organizationId || null,
      ],
    );
    const r = rows[0];
    return {
      id: r.id,
      name: r.name,
      role: r.role,
      email: r.email,
      avatarColor: r.avatar_color,
      initials: r.initials,
      roleId: r.role_id,
      status: r.status,
    };
  }

  static async resolveValidManagerId(
    managerId: string | null | undefined,
    organizationId: string | null | undefined,
    excludeUserId?: string,
  ): Promise<string | null> {
    if (!managerId || managerId === "none") {
      return null;
    }

    if (excludeUserId && managerId === excludeUserId) {
      const error = new Error("A user cannot be their own manager.") as any;
      error.status = 400;
      throw error;
    }

    const { rows } = await db.query(
      `SELECT u.id
       FROM users u
       JOIN roles r ON u.role_id = r.id
       WHERE u.id = $1
         AND u.organization_id = $2
         AND u.status = 'ACTIVE'
         AND u.is_super_admin = false
         AND r.name IN ('Manager', 'Admin')
       LIMIT 1;`,
      [managerId, organizationId || null],
    );

    if (!rows[0]) {
      const error = new Error(
        "Selected manager must be an active Manager or Admin in your organization.",
      ) as any;
      error.status = 400;
      throw error;
    }

    return rows[0].id;
  }

  /**
   * Invites a new team member. Creates a user as PENDING_INVITATION,
   * generates a secure invitation token, hashes it, and emails the onboarding link.
   */
  static async invite(
    member: {
      name: string;
      email: string;
      roleId: string;
      role?: string;
      departmentId?: string;
      projectId?: string;
      managerId?: string | null;
    },
    organizationId?: string | null,
  ) {
    const emailLower = member.email.toLowerCase().trim();

    const existing = await db.query("SELECT id FROM users WHERE email = $1;", [
      emailLower,
    ]);

    if (existing.rows[0]) {
      const error = new Error(
        "A user with this email address is already registered.",
      ) as any;
      error.status = 400;
      throw error;
    }

    const roleId = member.roleId;

    const roleRes = await db.query("SELECT name FROM roles WHERE id = $1;", [
      roleId,
    ]);

    const roleName = roleRes.rows[0]?.name;

    if (!roleName) {
      const error = new Error("Invalid role ID.") as any;
      error.status = 400;
      throw error;
    }

    const departmentId =
      member.departmentId && member.departmentId !== "none"
        ? member.departmentId
        : null;

    const managerId = await this.resolveValidManagerId(
      member.managerId,
      organizationId,
    );

    // Generate random avatar color and initials
    const colors = [
      "var(--terracotta)",
      "var(--mustard)",
      "var(--sage)",
      "var(--plum)",
      "var(--ink)",
      "#3b82f6",
    ];
    const avatarColor = colors[Math.floor(Math.random() * colors.length)];
    const initials = member.name
      .split(" ")
      .map((n) => n[0])
      .join("")
      .toUpperCase()
      .slice(0, 2);

    const userId = `u${Date.now()}`;
    const client = await pool.connect();

    try {
      await client.query("BEGIN;");

      // Create pending user
      const userRes = await client.query(
        `INSERT INTO users (id, name, role, email, avatar_color, initials, role_id, department_id, manager_id, status, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_INVITATION', $10)
         RETURNING *;`,
        [
          userId,
          member.name,
          member.role ?? roleName,
          emailLower,
          avatarColor,
          initials,
          roleId,
          departmentId,
          managerId,
          organizationId || null,
        ],
      );
      const user = userRes.rows[0];

      // Generate secure random token
      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = hashToken(rawToken);

      // Expiry is 24 hours from now
      const expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + 24);

      // Save invitation details in DB
      await client.query(
        `INSERT INTO user_invitations (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3);`,
        [userId, tokenHash, expiresAt],
      );

      if (member.projectId) {
        await client.query(
          `INSERT INTO project_members (project_id, member_id)
           VALUES ($1, $2)
           ON CONFLICT DO NOTHING;`,
          [member.projectId, userId],
        );
      }

      await client.query("COMMIT;");

      // Send invitation link
      const invitationUrl = `${config.FRONTEND_URL}/setup-password?token=${rawToken}`;
      try {
        await emailService.sendInvitationEmail(emailLower, invitationUrl);
      } catch (emailError) {
        console.error(
          "⚠️ Failed to send invitation email, but user was created:",
          emailError,
        );
        console.log(
          `\n✉️  [Onboarding Fallback Link] Invitation Link for ${emailLower}:`,
        );
        console.log(`\n${invitationUrl}\n`);
      }

      return {
        id: user.id,
        name: user.name,
        role: user.role,
        email: user.email,
        avatarColor: user.avatar_color,
        initials: user.initials,
        roleId: user.role_id,
        departmentId: user.department_id,
        managerId: user.manager_id || null,
        status: user.status,
      };
    } catch (error) {
      await client.query("ROLLBACK;");
      throw error;
    } finally {
      client.release();
    }
  }

  static async updateRole(
    id: string,
    role: string,
    organizationId?: string | null,
    userCtx?: { id: string; is_super_admin?: boolean; role_rank?: number },
  ) {
    if (!organizationId && !userCtx?.is_super_admin) return null;

    // 1. Self-editing check: non-super-admin users cannot edit their own role
    if (userCtx && !userCtx.is_super_admin && userCtx.id === id) {
      const error: any = new Error(
        "You cannot edit your own role or position.",
      );
      error.status = 403;
      throw error;
    }

    // 2. Fetch target user's current role rank
    const targetUserRes = await db.query(
      `SELECT u.id, u.name, r.rank as role_rank FROM users u JOIN roles r ON u.role_id = r.id WHERE u.id = $1 AND u.organization_id = $2 AND u.status = 'ACTIVE';`,
      [id, organizationId],
    );
    const targetUser = targetUserRes.rows[0];
    if (!targetUser) return null;

    if (userCtx && !userCtx.is_super_admin) {
      const requesterRank = userCtx.role_rank ?? 4;
      const targetRank = targetUser.role_rank ?? 4;
      if (targetRank <= requesterRank) {
        const error: any = new Error(
          "You can only edit roles for team members below you in the hierarchy.",
        );
        error.status = 403;
        throw error;
      }
    }

    // 3. Resolve target role & ensure requester cannot assign a role with rank equal/higher than theirs
    const roleRes = await db.query(
      "SELECT id, name, rank FROM roles WHERE LOWER(name) = LOWER($1);",
      [role.trim()],
    );
    const matchedRole = roleRes.rows[0];
    if (!matchedRole) {
      throw new Error(`Role '${role}' not found.`);
    }

    if (userCtx && !userCtx.is_super_admin) {
      const requesterRank = userCtx.role_rank ?? 4;
      if (matchedRole.rank <= requesterRank) {
        const error: any = new Error(
          "You cannot assign a role with rank equal to or higher than your own.",
        );
        error.status = 403;
        throw error;
      }
    }

    const roleId = matchedRole.id;
    const roleName = matchedRole.name;

    const { rows } = await db.query(
      "UPDATE users SET role = $1, role_id = $2, updated_at = NOW() WHERE id = $3 AND organization_id = $4 AND status = 'ACTIVE' RETURNING *;",
      [roleName, roleId, id, organizationId],
    );
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      id: r.id,
      name: r.name,
      role: r.role,
      email: r.email,
      avatarColor: r.avatar_color,
      initials: r.initials,
      roleId: r.role_id,
      status: r.status,
    };
  }

  static async updatePosition(
    id: string,
    designation: string,
    organizationId?: string | null,
    userCtx?: { id: string; is_super_admin?: boolean; role_rank?: number },
  ) {
    // 1. Self-editing check: non-super-admin users cannot edit their own position
    if (userCtx && !userCtx.is_super_admin && userCtx.id === id) {
      const error: any = new Error(
        "You cannot edit your own role or position.",
      );
      error.status = 403;
      throw error;
    }

    // 2. Fetch target user's current role rank
    const targetUserRes = await db.query(
      `SELECT u.id, u.name, r.rank as role_rank FROM users u JOIN roles r ON u.role_id = r.id WHERE u.id = $1 AND u.organization_id = $2 AND u.status = 'ACTIVE';`,
      [id, organizationId],
    );
    const targetUser = targetUserRes.rows[0];
    if (!targetUser) return null;

    if (userCtx && !userCtx.is_super_admin) {
      const requesterRank = userCtx.role_rank ?? 4;
      const targetRank = targetUser.role_rank ?? 4;
      if (targetRank <= requesterRank) {
        const error: any = new Error(
          "You can only edit positions for team members below you in the hierarchy.",
        );
        error.status = 403;
        throw error;
      }
    }

    let queryStr =
      "UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2 AND status = 'ACTIVE'";
    const params: any[] = [designation.trim(), id];
    if (organizationId && !userCtx?.is_super_admin) {
      queryStr += " AND organization_id = $3";
      params.push(organizationId);
    }
    queryStr += " RETURNING *;";

    const { rows } = await db.query(queryStr, params);
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      id: r.id,
      name: r.name,
      role: r.role,
      designation: r.role,
      email: r.email,
      avatarColor: r.avatar_color,
      initials: r.initials,
      roleId: r.role_id,
      status: r.status,
    };
  }

  static async updateDepartment(
    id: string,
    departmentId: string | null,
    organizationId?: string | null,
    userCtx?: { id: string; is_super_admin?: boolean; role_rank?: number },
  ) {
    let queryStr =
      "UPDATE users SET department_id = $1, updated_at = NOW() WHERE id = $2 AND status = 'ACTIVE'";
    const params: any[] = [departmentId, id];
    if (organizationId && !userCtx?.is_super_admin) {
      queryStr += " AND organization_id = $3";
      params.push(organizationId);
    }
    queryStr += " RETURNING *;";

    const { rows } = await db.query(queryStr, params);
    if (!rows[0]) return null;
    return this.getById(id, organizationId, userCtx as any);
  }

  static async updateManager(
    id: string,
    managerId: string | null,
    organizationId?: string | null,
    userCtx?: { id: string; is_super_admin?: boolean; role_rank?: number },
  ) {
    if (!organizationId && !userCtx?.is_super_admin) {
      return null;
    }

    const resolvedManagerId = await this.resolveValidManagerId(
      managerId,
      organizationId,
      id,
    );

    let queryStr =
      "UPDATE users SET manager_id = $1, updated_at = NOW() WHERE id = $2";
    const params: any[] = [resolvedManagerId, id];
    if (organizationId && !userCtx?.is_super_admin) {
      queryStr += " AND organization_id = $3";
      params.push(organizationId);
    }
    queryStr += " RETURNING id;";

    const { rows } = await db.query(queryStr, params);
    if (!rows[0]) return null;
    return this.getById(id, organizationId, userCtx as any);
  }

  static async delete(id: string, organizationId: string | null, actorId: string) {
    if (!organizationId) {
      const error: any = new Error("Organization context is required.");
      error.status = 403;
      throw error;
    }
    if (actorId === id) {
      const error: any = new Error("You cannot remove your own account.");
      error.status = 403;
      throw error;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const requester = await client.query(
        `SELECT u.role_id, u.is_super_admin, u.status, u.department_id, r.name AS role_name, r.rank AS role_rank
         FROM users u JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1 AND u.organization_id = $2 FOR UPDATE OF u`,
        [actorId, organizationId],
      );
      const requesterRow = requester.rows[0];
      const requesterRoleName = requesterRow?.role_name?.toLowerCase();
      const isOwnerOrManager =
        requesterRow &&
        !requesterRow.is_super_admin &&
        requesterRow.status === "ACTIVE" &&
        (requesterRoleName === "admin" || requesterRoleName === "manager");

      if (!isOwnerOrManager) {
        const error: any = new Error("Only an organization Owner (Admin) or Manager can remove employees.");
        error.status = 403;
        throw error;
      }

      const targetResult = await client.query(
        `SELECT u.id, u.name, u.email, u.status, u.is_super_admin, u.department_id, u.removed_at, r.name AS role_name, r.rank AS role_rank
         FROM users u JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1 AND u.organization_id = $2 FOR UPDATE OF u`,
        [id, organizationId],
      );
      const target = targetResult.rows[0];
      if (!target) {
        const error: any = new Error("Employee not found in this organization.");
        error.status = 404;
        throw error;
      }
      if (
        target.is_super_admin ||
        target.role_name?.toLowerCase() === "admin"
      ) {
        const error: any = new Error(
          "Organization Admin and platform Super Admin accounts cannot be removed here.",
        );
        error.status = 403;
        throw error;
      }
      if (requesterRoleName === "manager") {
        if (
          !requesterRow.department_id ||
          !target.department_id ||
          requesterRow.department_id !== target.department_id
        ) {
          const error: any = new Error(
            "Managers can only remove employees in their own department.",
          );
          error.status = 403;
          throw error;
        }
        if ((target.role_rank ?? 4) <= (requesterRow.role_rank ?? 2)) {
          const error: any = new Error(
            "Managers can only remove team members below them in the hierarchy.",
          );
          error.status = 403;
          throw error;
        }
      }
      if (target.status === "INACTIVE") {
        if (target.removed_at) {
          await client.query(
            "UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL",
            [id],
          );
          await client.query("COMMIT");
          return {
            id: target.id,
            name: target.name,
            status: "INACTIVE",
            alreadyRemoved: true,
          };
        }
      }

      const removed =
        target.status === "INACTIVE"
          ? await client.query(
              `UPDATE users SET removed_at = NOW(), removed_by = $1, updated_at = NOW()
               WHERE id = $2 AND organization_id = $3 AND status = 'INACTIVE' AND removed_at IS NULL
               RETURNING id, name, email, status, removed_at, removed_by`,
              [actorId, id, organizationId],
            )
          : await client.query(
              `UPDATE users SET status = 'INACTIVE', removed_at = NOW(), removed_by = $1, updated_at = NOW()
               WHERE id = $2 AND organization_id = $3 AND status <> 'INACTIVE'
               RETURNING id, name, email, status, removed_at, removed_by`,
              [actorId, id, organizationId],
            );
      if (!removed.rows[0]) {
        const error: any = new Error("Employee is not active or was already removed.");
        error.status = 409;
        throw error;
      }
      await client.query(
        "UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL",
        [id],
      );
      const activityId = `act-${Date.now()}-${crypto.randomUUID()}`;
      await client.query(
        "INSERT INTO activity_items (id, actor_id, action, target, timestamp) VALUES ($1, $2, $3, $4, $5)",
        [activityId, actorId, "removed employee", `${target.name} (${target.id})`, new Date().toISOString()],
      );
      await client.query("COMMIT");
      return { ...removed.rows[0], alreadyRemoved: false };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  static async getRoles() {
    const { rows } = await db.query(
      "SELECT id, name FROM roles ORDER BY name;",
    );
    return rows;
  }

  static async getDepartments(userCtx?: {
    id: string;
    roleName: string;
    roleRank: number;
    departmentId: string | null;
    organizationId?: string | null;
    isSuperAdmin?: boolean;
  }) {
    if (userCtx && userCtx.roleRank >= 3) {
      const { rows } = await db.query(
        "SELECT id, name FROM departments WHERE id = $1 ORDER BY name;",
        [userCtx.departmentId || null],
      );
      return rows;
    }
    const { rows } = await db.query(
      "SELECT id, name FROM departments ORDER BY name;",
    );
    return rows;
  }
}
