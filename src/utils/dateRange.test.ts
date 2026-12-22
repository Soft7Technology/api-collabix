import assert from "node:assert/strict";
import test from "node:test";
import { validateDateRange } from "./dateRange.js";
import { taskDateRangeQuerySchema, activityDateRangeQuerySchema, teamDateRangeQuerySchema } from "../schemas/index.js";
import { TaskService } from "../services/taskService.js";
import { DashboardService } from "../services/dashboardService.js";
import { db } from "../db/index.js";
import { ProjectService } from "../services/projectService.js";
import { MemberService } from "../services/memberService.js";

test("accepts inclusive one-sided and two-sided date bounds", () => {
  assert.equal(validateDateRange({ startDate: "2026-02-28" }), null);
  assert.equal(validateDateRange({ endDate: "2026-03-01" }), null);
  assert.equal(validateDateRange({ startDate: "2026-02-28", endDate: "2026-03-01" }), null);
});

test("rejects malformed dates, impossible dates, and reversed ranges", () => {
  assert.notEqual(validateDateRange({ startDate: "2026-2-01" }), null);
  assert.notEqual(validateDateRange({ startDate: "2026-02-30" }), null);
  assert.notEqual(validateDateRange({ startDate: "2026-03-02", endDate: "2026-03-01" }), null);
  assert.equal(taskDateRangeQuerySchema.safeParse({ query: { startDate: "2026-02-30" } }).success, false);
  assert.equal(activityDateRangeQuerySchema.safeParse({ query: { startDate: "2026-03-02", endDate: "2026-03-01" } }).success, false);
  assert.equal(teamDateRangeQuerySchema.safeParse({ query: { endDate: "2026-02-30" } }).success, false);
});

test("team metrics apply independent inclusive date bounds in Asia/Kolkata and retain access filters", async () => {
  const originalQuery = db.query;
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  db.query = async (sql: string, params?: any[]) => {
    calls.push({ sql, params: params || [] });
    return { rows: [] } as any;
  };
  const userCtx = {
    id: "user", roleName: "Teammate", roleRank: 4, departmentId: "dept", organizationId: "org",
  };
  try {
    await MemberService.getAll("org", userCtx, { startDate: "2026-01-01" }, "dept");
    await MemberService.getAll("org", userCtx, { endDate: "2026-01-31" }, "dept");

    // getAll also runs a monitoring-scope lookup; keep only the team metric queries.
    const allCalls = calls.splice(0);
    calls.push(...allCalls.filter((c) => c.sql.includes("FROM screen_logs sl")));
    assert.equal(calls.length, 2);
    assert.match(calls[0].sql, /sl\.captured_at >= \(\$2::date::timestamp AT TIME ZONE 'Asia\/Kolkata'\)/);
    assert.doesNotMatch(calls[0].sql, /sl\.captured_at < \(\$\d+::date::timestamp AT TIME ZONE/);
    assert.deepEqual(calls[0].params, ["org", "2026-01-01", "user", "dept"]);

    assert.match(calls[1].sql, /sl\.captured_at < \(\$2::date::timestamp AT TIME ZONE 'Asia\/Kolkata'\)/);
    assert.doesNotMatch(calls[1].sql, /sl\.captured_at >= \(\$\d+::date::timestamp AT TIME ZONE/);
    assert.deepEqual(calls[1].params, ["org", "2026-02-01", "user", "dept"]);
    assert.match(calls[1].sql, /u\.organization_id = \$1/);
    assert.match(calls[1].sql, /u\.id = \$3/);
    assert.match(calls[1].sql, /u\.department_id = \$4/);
  } finally {
    db.query = originalQuery;
  }
});

test("task SQL keeps project and organization filters alongside due-date bounds", async () => {
  const originalQuery = db.query;
  const originalGetAll = ProjectService.getAll;
  let sql = "";
  let params: unknown[] = [];
  db.query = async (query: string, queryParams?: any[]) => {
    sql = query;
    params = queryParams || [];
    return { rows: [] } as any;
  };
  ProjectService.getAll = async () => [{ id: "visible-project" }] as any;
  try {
    await TaskService.getAll("requested-project", {
      id: "user", roleName: "Teammate", roleRank: 4, departmentId: "dept", organizationId: "org",
    }, { startDate: "2026-01-01", endDate: "2026-01-31" });
    assert.match(sql, /organization_id = \$1/);
    assert.match(sql, /project_id = \$2/);
    assert.match(sql, /due_date >= \$3/);
    assert.match(sql, /due_date <= \$4/);
    assert.match(sql, /project_id = ANY\(\$5\)/);
    assert.deepEqual(params, ["org", "requested-project", "2026-01-01", "2026-01-31", ["visible-project"]]);
  } finally {
    db.query = originalQuery;
    ProjectService.getAll = originalGetAll;
  }
});

test("activity SQL applies date bounds and retains department and project visibility", async () => {
  const originalQuery = db.query;
  const originalGetAll = ProjectService.getAll;
  let sql = "";
  let params: unknown[] = [];
  db.query = async (query: string, queryParams?: any[]) => {
    sql = query;
    params = queryParams || [];
    return { rows: [] } as any;
  };
  ProjectService.getAll = async () => [{ id: "visible-project" }] as any;
  try {
    await DashboardService.getActivityItems("org", {
      id: "user", roleName: "Teammate", roleRank: 4, departmentId: "dept", organizationId: "org",
    }, { startDate: "2026-01-01", endDate: "2026-01-31" });
    assert.match(sql, /u\.organization_id = \$1/);
    assert.match(sql, /a\.timestamp >= \$2/);
    assert.match(sql, /a\.timestamp < \$3/);
    assert.match(sql, /a\.project_id = ANY\(\$4\)/);
    assert.match(sql, /u\.department_id = \$5/);
    assert.match(sql, /u\.id = \$6/);
    assert.deepEqual(params, ["org", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", ["visible-project"], "dept", "user"]);
  } finally {
    db.query = originalQuery;
    ProjectService.getAll = originalGetAll;
  }
});

test("completed analytics filters completed_at while retaining organization and project access", async () => {
  const originalQuery = db.query;
  const originalGetAll = ProjectService.getAll;
  let sql = "";
  let params: unknown[] = [];
  db.query = async (query: string, queryParams?: any[]) => {
    sql = query;
    params = queryParams || [];
    return { rows: [{ id: "task-1", project_id: "visible-project", completed_at: "2026-01-15T12:00:00.000Z" }] } as any;
  };
  ProjectService.getAll = async () => [{ id: "visible-project" }] as any;
  try {
    const result = await TaskService.getCompletedAnalytics({ startDate: "2026-01-01", endDate: "2026-01-31" }, {
      id: "user", roleName: "Teammate", roleRank: 4, departmentId: "dept", organizationId: "org",
    });
    assert.match(sql, /status = 'done'/);
    assert.match(sql, /organization_id = \$1/);
    assert.match(sql, /completed_at >= \(\$2::date::timestamp AT TIME ZONE 'UTC'\)/);
    assert.match(sql, /completed_at < \(\$3::date::timestamp AT TIME ZONE 'UTC'\)/);
    assert.match(sql, /project_id = ANY\(\$4\)/);
    assert.deepEqual(params, ["org", "2026-01-01", "2026-02-01", ["visible-project"]]);
    assert.equal(result.total, 1);
    assert.equal(result.tasks[0].completedAt, "2026-01-15T12:00:00.000Z");
  } finally {
    db.query = originalQuery;
    ProjectService.getAll = originalGetAll;
  }
});
