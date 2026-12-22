/**
 * End-to-end HTTP tests for access control (support tickets, screen monitoring,
 * discussions, file serving) and work-timer integrity.
 *
 * Runs against a real, disposable Postgres database. It is skipped unless
 * TEST_DATABASE_URL points at a local server, and it refuses anything else so it
 * can never touch a shared or production database:
 *
 *   TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55432/postgres npm run test:integration
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";

const TEST_DB = process.env.TEST_DATABASE_URL || "";
const isLocalDb = /@(127\.0\.0\.1|localhost)(:\d+)?\//.test(TEST_DB);

describe("privacy and timer integration", { skip: !isLocalDb && "TEST_DATABASE_URL (local) not set" }, () => {
  let baseUrl = "";
  let server: import("node:http").Server;
  let pool: import("pg").Pool;
  let runMigrations: () => Promise<void>;
  let token: (userId: string) => string;
  const sfx = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const id = (name: string) => `it-${sfx}-${name}`;
  const createdFiles: string[] = [];

  const U = {
    admin: id("admin"),
    manager: id("manager"),
    lead: id("lead"),
    emp1: id("emp1"),
    emp2: id("emp2"),
    otherAdmin: id("other-admin"),
  };
  let orgA = "";
  let orgB = "";

  async function api(userId: string, method: string, url: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${token(userId)}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }

  async function uploadShot(userId: string, fields: Record<string, string> = {}) {
    const form = new FormData();
    form.append("screenshot", new Blob([Buffer.from("fake-image-bytes")], { type: "image/png" }), "s.png");
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    const res = await fetch(`${baseUrl}/api/monitoring/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token(userId)}` },
      body: form,
    });
    const json: any = await res.json();
    if (json?.data?.screenshotPath?.startsWith("/uploads/")) {
      createdFiles.push(path.resolve(process.cwd(), json.data.screenshotPath.replace(/^\//, "")));
    }
    return { status: res.status, body: json };
  }

  async function todaySeconds(userId: string) {
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(CASE WHEN status IN ('active','inactive') OR (status = 'stopped' AND duration_seconds > 0) THEN duration_seconds ELSE 0 END),0)::int AS work,
              COALESCE(SUM(CASE WHEN status = 'lunch' THEN duration_seconds ELSE 0 END),0)::int AS lunch
       FROM screen_logs WHERE user_id = $1;`,
      [userId],
    );
    return { work: rows[0].work as number, lunch: rows[0].lunch as number };
  }

  before(async () => {
    if (!isLocalDb) return;
    process.env.DATABASE_URL = TEST_DB;
    // Never upload test files to the real object storage.
    process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = "";
    process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = "";

    const dbMod = await import("../db/index.js");
    pool = dbMod.pool;
    runMigrations = dbMod.runMigrations;
    await runMigrations();
    const authMod = await import("../utils/auth.js");
    token = (userId: string) => authMod.generateAccessToken({ userId });

    const role = async (name: string) =>
      (await pool.query("SELECT id FROM roles WHERE name = $1;", [name])).rows[0].id as string;
    const [rAdmin, rManager, rLead, rTeam] = await Promise.all([
      role("Admin"), role("Manager"), role("Team leader"), role("Teammates"),
    ]);

    const org = async (name: string) =>
      (await pool.query(
        `INSERT INTO organizations (name, subscription_status, trial_ends_at)
         VALUES ($1, 'trial', NOW() + INTERVAL '30 days') RETURNING id;`,
        [name],
      )).rows[0].id as string;
    orgA = await org(`IT Org A ${sfx}`);
    orgB = await org(`IT Org B ${sfx}`);

    const user = async (uid: string, roleId: string, orgId: string, managerId: string | null = null) =>
      pool.query(
        `INSERT INTO users (id, name, role, email, avatar_color, initials, role_id, organization_id, manager_id, status)
         VALUES ($1, $1, 'Member', $2, '#000', 'IT', $3, $4, $5, 'ACTIVE');`,
        [uid, `${uid}@example.test`, roleId, orgId, managerId],
      );
    await user(U.admin, rAdmin, orgA);
    await user(U.manager, rManager, orgA);
    await user(U.lead, rLead, orgA);
    await user(U.emp1, rTeam, orgA, U.manager);
    await user(U.emp2, rTeam, orgA);
    await user(U.otherAdmin, rAdmin, orgB);

    // Shared project: lead, emp1, emp2 and the admin (a superior of the lead).
    const projectId = id("project");
    await pool.query(
      `INSERT INTO projects (id, name, status, due_date, color, organization_id)
       VALUES ($1, 'IT Project', 'active', '2099-01-01', '#000', $2);`,
      [projectId, orgA],
    );
    for (const member of [U.lead, U.emp1, U.emp2, U.admin]) {
      await pool.query("INSERT INTO project_members (project_id, member_id) VALUES ($1, $2);", [projectId, member]);
    }

    const { app } = await import("../app.js");
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    for (const f of createdFiles) fs.rmSync(f, { force: true });
    server?.close();
    await pool?.end();
  });

  // ---------------------------------------------------------------- tickets

  describe("support tickets", () => {
    let emp1Ticket = "";
    let emp2Ticket = "";

    before(async () => {
      const a = await api(U.emp1, "POST", "/api/support/tickets", { title: "Laptop issue", description: "private details" });
      assert.equal(a.status, 201, JSON.stringify(a.body));
      emp1Ticket = a.body.id;
      const b = await api(U.emp2, "POST", "/api/support/tickets", { title: "Payroll question", description: "salary" });
      assert.equal(b.status, 201);
      emp2Ticket = b.body.id;
    });

    test("employees list only their own tickets", async () => {
      const r = await api(U.emp2, "GET", "/api/support/tickets");
      assert.equal(r.status, 200);
      const ids = r.body.map((t: any) => t.id);
      assert.ok(ids.includes(emp2Ticket));
      assert.ok(!ids.includes(emp1Ticket), "emp2 must not see emp1's ticket");
    });

    test("direct access to another user's ticket by ID is denied", async () => {
      assert.equal((await api(U.emp2, "GET", `/api/support/tickets/${emp1Ticket}/replies`)).status, 404);
      assert.equal(
        (await api(U.emp2, "POST", `/api/support/tickets/${emp1Ticket}/replies`, { message: "hi" })).status,
        404,
      );
      assert.equal((await api(U.lead, "GET", `/api/support/tickets/${emp1Ticket}/replies`)).status, 404);
    });

    test("manager sees reporting-chain tickets only", async () => {
      const ids = (await api(U.manager, "GET", "/api/support/tickets")).body.map((t: any) => t.id);
      assert.ok(ids.includes(emp1Ticket), "emp1 reports to the manager");
      assert.ok(!ids.includes(emp2Ticket), "emp2 does not report to the manager");
    });

    test("org admin sees all org tickets; other orgs see none", async () => {
      const ids = (await api(U.admin, "GET", "/api/support/tickets")).body.map((t: any) => t.id);
      assert.ok(ids.includes(emp1Ticket) && ids.includes(emp2Ticket));
      const other = (await api(U.otherAdmin, "GET", "/api/support/tickets")).body.map((t: any) => t.id);
      assert.ok(!other.includes(emp1Ticket) && !other.includes(emp2Ticket));
      assert.equal((await api(U.otherAdmin, "GET", `/api/support/tickets/${emp1Ticket}/replies`)).status, 404);
    });

    test("owner can read the thread; only admins escalate", async () => {
      const replies = await api(U.emp1, "GET", `/api/support/tickets/${emp1Ticket}/replies`);
      assert.equal(replies.status, 200);
      assert.equal(replies.body[0].message, "private details");
      assert.equal((await api(U.emp1, "PATCH", `/api/support/tickets/${emp1Ticket}/escalate`)).status, 403);
      assert.equal((await api(U.admin, "PATCH", `/api/support/tickets/${emp1Ticket}/escalate`)).status, 200);
    });

    test("migration backfills owners of legacy tickets from the opening message", async () => {
      const { rows } = await pool.query(
        `INSERT INTO support_tickets (ticket_number, title, organization_id, status, priority)
         VALUES ($1, 'legacy', $2, 'open', 'low') RETURNING id;`,
        [`IT-${sfx}`, orgA],
      );
      await pool.query(
        `INSERT INTO support_ticket_replies (id, ticket_id, sender_id, sender_name, message)
         VALUES ($1, $2, $3, 'emp2', 'opening');`,
        [id("reply"), rows[0].id, U.emp2],
      );
      const sql = fs.readFileSync(path.resolve(process.cwd(), "migrations/0029_support_ticket_ownership.sql"), "utf8");
      await pool.query(sql);
      const owner = (await pool.query("SELECT user_id FROM support_tickets WHERE id = $1;", [rows[0].id])).rows[0];
      assert.equal(owner.user_id, U.emp2);
    });
  });

  // ------------------------------------------------------------- monitoring

  describe("screen monitoring access", () => {
    let emp1ShotId = 0;
    let emp1ShotPath = "";
    let adminShotId = 0;

    before(async () => {
      assert.equal((await api(U.emp1, "POST", "/api/monitoring/start")).status, 200);
      const s1 = await uploadShot(U.emp1, { active_seconds: "30", idle_seconds: "0" });
      assert.equal(s1.status, 200, JSON.stringify(s1.body));
      emp1ShotId = s1.body.data.id;
      emp1ShotPath = s1.body.data.screenshotPath;
      await api(U.admin, "POST", "/api/monitoring/start");
      adminShotId = (await uploadShot(U.admin)).body.data.id;
    });

    const ids = (rows: any[]) => rows.map((r) => r.id);
    // IDs of rows whose capture image the viewer actually received.
    const imageIds = (rows: any[]) => rows.filter((r) => r.screenshot_path && !r.image_restricted).map((r) => r.id);

    test("teammates see another employee's work-time rows but never the capture image", async () => {
      const r = await api(U.emp2, "GET", `/api/monitoring/screenshots?userId=${U.emp1}`);
      assert.equal(r.status, 200);
      const row = r.body.find((x: any) => x.id === emp1ShotId);
      assert.ok(row, "work-time rows are visible org-wide");
      assert.equal(row.screenshot_path, null);
      assert.equal(row.image_restricted, true);
      assert.equal(typeof row.duration_seconds, "number");
      const imagesOnly = await api(U.emp2, "GET", `/api/monitoring/screenshots?userId=${U.emp1}&imagesOnly=true`);
      assert.equal(imagesOnly.body.length, 0);
      const own = await api(U.emp1, "GET", `/api/monitoring/screenshots?userId=${U.emp1}`);
      assert.ok(imageIds(own.body).includes(emp1ShotId), "employees see their own captures");
    });

    test("team leader sees captures of lower-ranked project members but not superiors", async () => {
      const rows = (await api(U.lead, "GET", "/api/monitoring/screenshots")).body;
      assert.ok(imageIds(rows).includes(emp1ShotId));
      assert.ok(ids(rows).includes(adminShotId), "the admin's work-time row is visible");
      assert.ok(!imageIds(rows).includes(adminShotId), "a team leader must not see the admin's capture image");
    });

    test("manager sees reporting chain; admin sees everyone in the org only", async () => {
      assert.ok(imageIds((await api(U.manager, "GET", "/api/monitoring/screenshots")).body).includes(emp1ShotId));
      const adminView = imageIds((await api(U.admin, "GET", "/api/monitoring/screenshots")).body);
      assert.ok(adminView.includes(emp1ShotId) && adminView.includes(adminShotId));
      assert.equal((await api(U.otherAdmin, "GET", `/api/monitoring/screenshots?userId=${U.emp1}`)).body.length, 0);
    });

    test("invalid limit is rejected cleanly, never a server error", async () => {
      assert.equal((await api(U.emp1, "GET", "/api/monitoring/screenshots?limit=abc")).status, 400);
      assert.equal((await api(U.emp1, "GET", "/api/monitoring/screenshots?limit=5")).status, 200);
    });

    test("screenshot files require an authorized viewer", async () => {
      const anon = await fetch(`${baseUrl}${emp1ShotPath}`);
      assert.equal(anon.status, 401);
      const asEmp2 = await fetch(`${baseUrl}${emp1ShotPath}`, { headers: { Authorization: `Bearer ${token(U.emp2)}` } });
      assert.equal(asEmp2.status, 404);
      const asOwner = await fetch(`${baseUrl}${emp1ShotPath}`, { headers: { Authorization: `Bearer ${token(U.emp1)}` } });
      assert.equal(asOwner.status, 200);
      const asLead = await fetch(`${baseUrl}${emp1ShotPath}`, { headers: { Authorization: `Bearer ${token(U.lead)}` } });
      assert.equal(asLead.status, 200);
    });

    test("file proxy rejects path traversal", async () => {
      for (const p of ["..%2F.env", "screenshots%2F..%2F..%2F.env", "%2E%2E%2Fpackage.json", "attachments/..%2F..%2F.env"]) {
        const r = await api(U.emp1, "GET", `/api/upload/file/${p}`);
        assert.equal(r.status, 404, `${p} -> ${r.status}`);
        assert.ok(!JSON.stringify(r.body).includes("DATABASE_URL"));
      }
    });

    test("deleting captures respects scope, organization and rank", async () => {
      assert.equal((await api(U.otherAdmin, "DELETE", `/api/monitoring/screenshots/${emp1ShotId}`)).status, 404);
      assert.equal((await api(U.emp2, "DELETE", `/api/monitoring/screenshots/${emp1ShotId}`)).status, 404);
      assert.equal((await api(U.lead, "DELETE", `/api/monitoring/screenshots/${emp1ShotId}`)).status, 403);
      assert.equal((await api(U.emp1, "DELETE", `/api/monitoring/screenshots/${emp1ShotId}`)).status, 200);
    });

    test("heartbeats cannot be written into another user's session", async () => {
      const start = await api(U.emp1, "POST", "/api/monitoring/session/start", { device_uuid: "dev-1" });
      assert.equal(start.status, 200, JSON.stringify(start.body));
      const sessionId = start.body.session_id;
      assert.equal((await api(U.emp2, "POST", "/api/monitoring/session/heartbeat", { session_id: sessionId })).status, 404);
      assert.equal((await api(U.emp1, "POST", "/api/monitoring/session/heartbeat", { session_id: sessionId })).status, 200);
    });

    test("team API shows work time org-wide but flags screen captures outside the viewer's scope", async () => {
      const team = (await api(U.emp2, "GET", "/api/team")).body;
      const emp1 = team.find((m: any) => m.id === U.emp1);
      const self = team.find((m: any) => m.id === U.emp2);
      assert.ok(emp1, "project mates remain listed");
      assert.equal(typeof emp1.todaySeconds, "number");
      assert.equal(emp1.screenshotsRestricted, true);
      assert.equal(typeof self.todaySeconds, "number");
      assert.equal(self.screenshotsRestricted, undefined);
      const leadView = (await api(U.lead, "GET", `/api/team/${U.emp1}`)).body;
      assert.equal(typeof leadView.todaySeconds, "number");
      assert.equal(leadView.screenshotsRestricted, undefined);
      const otherOrg = (await api(U.otherAdmin, "GET", "/api/team")).body;
      assert.ok(!otherOrg.some((m: any) => m.id === U.emp1), "other organizations never see these members");
    });

    test("discussions of another organization are not reachable by ID", async () => {
      const disc = await pool.query(
        `INSERT INTO project_discussions (project_id, organization_id, user_id, type, priority, title, description)
         VALUES ($1, $2, $3, 'question', 'low', 'secret', 'secret') RETURNING id;`,
        [id("project"), orgA, U.emp1],
      );
      const discId = disc.rows[0].id;
      assert.equal((await api(U.otherAdmin, "GET", `/api/discussions/${discId}/replies`)).status, 404);
      assert.equal((await api(U.otherAdmin, "POST", `/api/discussions/${discId}/replies`, { content: "x" })).status, 404);
      assert.equal((await api(U.otherAdmin, "PATCH", `/api/discussions/${discId}/resolve`)).status, 404);
      assert.equal((await api(U.emp2, "GET", `/api/discussions/${discId}/replies`)).status, 200);
    });
  });

  // ------------------------------------------------- tenant data integrity

  describe("projects, tasks, sprints, meetings, reports, account", () => {
    const projectA = () => id("project");

    test("tasks and sprints cannot be created in another organization's project", async () => {
      const task = await api(U.otherAdmin, "POST", "/api/tasks", {
        title: `foreign-${sfx}`, assigneeId: U.otherAdmin, projectId: projectA(), dueDate: "2099-01-01", status: "todo",
      });
      assert.ok(task.status >= 400 && task.status < 500, `task -> ${task.status}`);
      const { rows } = await pool.query("SELECT 1 FROM tasks WHERE title = $1;", [`foreign-${sfx}`]);
      assert.equal(rows.length, 0);
      const members = await pool.query(
        "SELECT 1 FROM project_members WHERE project_id = $1 AND member_id = $2;", [projectA(), U.otherAdmin],
      );
      assert.equal(members.rows.length, 0, "no foreign user added to the project");

      const sprint = await api(U.otherAdmin, "POST", "/api/sprints", {
        projectId: projectA(), name: "x", startDate: "2099-01-01", endDate: "2099-01-02",
      });
      assert.ok(sprint.status >= 400 && sprint.status < 500, `sprint -> ${sprint.status}`);
    });

    test("tasks can still be created in the caller's own project", async () => {
      const task = await api(U.admin, "POST", "/api/tasks", {
        title: `own-${sfx}`, assigneeId: U.emp1, projectId: projectA(), dueDate: "2099-01-01", status: "todo", priority: "medium",
      });
      assert.equal(task.status, 201, JSON.stringify(task.body));
      assert.match(task.body.id, /^t\d+[0-9a-f]{6}$/);
    });

    test("teammates cannot edit projects; foreign members are rejected", async () => {
      assert.equal((await api(U.emp2, "PATCH", `/api/projects/${projectA()}`, { name: "hijacked" })).status, 403);
      const foreign = await api(U.admin, "PATCH", `/api/projects/${projectA()}`, {
        memberIds: [U.lead, U.emp1, U.emp2, U.admin, U.otherAdmin],
      });
      assert.ok(foreign.status >= 400 && foreign.status < 500, `foreign member -> ${foreign.status}`);
      const dup = await api(U.admin, "PATCH", `/api/projects/${projectA()}`, {
        memberIds: [U.lead, U.emp1, U.emp1, U.emp2, U.admin],
      });
      assert.equal(dup.status, 200, "duplicate IDs are de-duplicated instead of failing");
    });

    test("meeting chat is limited to host, attendees and admins", async () => {
      const meetingId = id("meeting");
      await pool.query(
        `INSERT INTO meetings (id, title, date, start_time, end_time, organization_id, host_id)
         VALUES ($1, 'private 1:1', '2099-01-01', '10:00', '10:30', $2, $3);`,
        [meetingId, orgA, U.emp1],
      );
      assert.equal((await api(U.emp2, "GET", `/api/meetings/${meetingId}/messages`)).status, 404);
      assert.equal((await api(U.emp2, "POST", `/api/meetings/${meetingId}/messages`, { text: "hi" })).status, 404);
      assert.equal((await api(U.otherAdmin, "GET", `/api/meetings/${meetingId}/messages`)).status, 404);
      assert.equal((await api(U.emp1, "GET", `/api/meetings/${meetingId}/messages`)).status, 200);
      assert.equal((await api(U.admin, "GET", `/api/meetings/${meetingId}/messages`)).status, 200);
    });

    test("work reports cannot be self-approved or approved by peers/juniors", async () => {
      const report = async (author: string) =>
        (await pool.query(
          `INSERT INTO work_reports (organization_id, user_id, title, period, status)
           VALUES ($1, $2, 'weekly', 'W1', 'submitted') RETURNING id;`,
          [orgA, author],
        )).rows[0].id as string;
      const leadReport = await report(U.lead);
      const review = (uid: string, rid: string) =>
        api(uid, "POST", `/api/documentation/reports/${rid}/review`, { action: "approve" });
      assert.equal((await review(U.lead, leadReport)).status, 403, "self-approval");
      assert.equal((await review(U.manager, leadReport)).status, 200, "manager outranks team leader");
      const managerReport = await report(U.manager);
      assert.equal((await review(U.lead, managerReport)).status, 403, "junior approving superior");
      assert.equal((await review(U.admin, managerReport)).status, 200);
    });

    test("changing the sign-in email requires the current password", async () => {
      const { hashPassword } = await import("../utils/auth.js");
      await pool.query("UPDATE users SET password_hash = $1 WHERE id = $2;", [await hashPassword("Correct#Pass1"), U.emp2]);
      const newEmail = `${U.emp2}-new@example.test`;
      const noPw = await api(U.emp2, "PATCH", "/api/users/profile", { name: "Emp Two", email: newEmail });
      assert.equal(noPw.status, 403);
      const wrongPw = await api(U.emp2, "PATCH", "/api/users/profile", { name: "Emp Two", email: newEmail, currentPassword: "nope" });
      assert.equal(wrongPw.status, 403);
      const sameEmail = await api(U.emp2, "PATCH", "/api/users/profile", { name: "Emp Two", email: `${U.emp2}@example.test` });
      assert.equal(sameEmail.status, 200, "name-only changes need no password");
      const ok = await api(U.emp2, "PATCH", "/api/users/profile", { name: "Emp Two", email: newEmail, currentPassword: "Correct#Pass1" });
      assert.equal(ok.status, 200);
    });

    test("changing the password signs out other sessions", async () => {
      for (const n of [1, 2]) {
        await pool.query(
          `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '7 days');`,
          [U.emp2, `${sfx}-other-session-${n}`],
        );
      }
      const r = await api(U.emp2, "POST", "/api/users/change-password", {
        currentPassword: "Correct#Pass1", newPassword: "Another#Pass2", confirmNewPassword: "Another#Pass2",
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const { rows } = await pool.query(
        "SELECT COUNT(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL;", [U.emp2],
      );
      assert.equal(rows[0].n, 0);
    });
  });

  // ------------------------------------------------------------------ timer

  describe("work timer integrity", () => {
    test("client-reported session seconds are capped by server elapsed time", async () => {
      const uid = U.emp2;
      const before = (await todaySeconds(uid)).work;
      assert.equal((await api(uid, "POST", "/api/monitoring/start")).status, 200);
      const stop = await api(uid, "POST", "/api/monitoring/stop", { session_seconds: 36000 });
      assert.equal(stop.status, 200);
      const gained = (await todaySeconds(uid)).work - before;
      assert.ok(gained <= 10, `booked ${gained}s for a session that lasted ~0s`);
    });

    test("a duplicate stop books nothing", async () => {
      const uid = U.emp2;
      await api(uid, "POST", "/api/monitoring/start");
      await api(uid, "POST", "/api/monitoring/stop", { session_seconds: 3 });
      const afterFirst = (await todaySeconds(uid)).work;
      const second = await api(uid, "POST", "/api/monitoring/stop", { session_seconds: 3 });
      assert.equal(second.status, 200);
      assert.equal((await todaySeconds(uid)).work, afterFirst);
    });

    test("concurrent stops cannot double count", async () => {
      const uid = U.lead;
      await api(uid, "POST", "/api/monitoring/start");
      const beforeWork = (await todaySeconds(uid)).work;
      await Promise.all([
        api(uid, "POST", "/api/monitoring/stop", { session_seconds: 5 }),
        api(uid, "POST", "/api/monitoring/stop", { session_seconds: 5 }),
        api(uid, "POST", "/api/monitoring/stop", { session_seconds: 5 }),
      ]);
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM screen_logs WHERE user_id = $1 AND screenshot_path = 'SESSION_STOPPED';`,
        [uid],
      );
      assert.equal(rows[0].n, 1, "exactly one stop marker");
      assert.ok((await todaySeconds(uid)).work - beforeWork <= 10);
    });

    test("activity counters from a capture are capped to the capture window", async () => {
      const uid = U.manager;
      await api(uid, "POST", "/api/monitoring/start");
      const r = await uploadShot(uid, { active_seconds: "99999", idle_seconds: "0" });
      assert.equal(r.status, 200);
      const { rows } = await pool.query("SELECT duration_seconds FROM screen_logs WHERE id = $1;", [r.body.data.id]);
      assert.ok(rows[0].duration_seconds <= 60, `capture booked ${rows[0].duration_seconds}s`);
    });

    test("captures after a stop are kept but book no work time", async () => {
      const uid = U.manager;
      await api(uid, "POST", "/api/monitoring/stop", { session_seconds: 0 });
      const r = await uploadShot(uid, { active_seconds: "60", idle_seconds: "0" });
      const { rows } = await pool.query("SELECT duration_seconds FROM screen_logs WHERE id = $1;", [r.body.data.id]);
      assert.equal(rows[0].duration_seconds, 0);
    });

    test("future and invalid capture timestamps use the server clock", async () => {
      const uid = U.manager;
      await api(uid, "POST", "/api/monitoring/start");
      const future = await uploadShot(uid, { captured_at: "2099-01-01T00:00:00Z" });
      assert.equal(future.status, 200);
      assert.ok(new Date(future.body.data.capturedAt).getFullYear() < 2099);
      const invalid = await uploadShot(uid, { captured_at: "not-a-date" });
      assert.equal(invalid.status, 400, "malformed timestamps are rejected by validation");
      await api(uid, "POST", "/api/monitoring/stop", { session_seconds: 0 });
    });

    test("lunch: idempotent start, no stop without start, no double-counted stop", async () => {
      const uid = U.admin;
      const lunchBefore = (await todaySeconds(uid)).lunch;
      const orphanStop = await api(uid, "POST", "/api/monitoring/lunch/stop");
      assert.equal(orphanStop.body.durationSeconds, 0);

      await api(uid, "POST", "/api/monitoring/lunch/start");
      await api(uid, "POST", "/api/monitoring/lunch/start");
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM screen_logs WHERE user_id = $1 AND screenshot_path = 'LUNCH_START';`,
        [uid],
      );
      assert.equal(rows[0].n, 1, "second click must not open a second break");

      // Simulate a 10-minute break.
      await pool.query(
        `UPDATE screen_logs SET captured_at = NOW() - INTERVAL '10 minutes'
         WHERE user_id = $1 AND screenshot_path = 'LUNCH_START';`,
        [uid],
      );
      const stop1 = await api(uid, "POST", "/api/monitoring/lunch/stop");
      assert.ok(stop1.body.durationSeconds >= 595 && stop1.body.durationSeconds <= 610, String(stop1.body.durationSeconds));
      const stop2 = await api(uid, "POST", "/api/monitoring/lunch/stop");
      assert.equal(stop2.body.durationSeconds, 0);
      const gained = (await todaySeconds(uid)).lunch - lunchBefore;
      assert.ok(gained >= 595 && gained <= 610, `lunch booked ${gained}s`);
    });

    test("offline sync cannot book more work + break than wall-clock time", async () => {
      const uid = U.emp1;
      await api(uid, "POST", "/api/monitoring/stop", { session_seconds: 0 });
      await api(uid, "POST", "/api/monitoring/start");
      const before = await todaySeconds(uid);
      const r = await api(uid, "POST", "/api/monitoring/offline-break/sync", {
        session_seconds: 20000,
        break_seconds: 20000,
        resume: false,
      });
      assert.equal(r.status, 200);
      const after = await todaySeconds(uid);
      assert.ok(after.work - before.work + (after.lunch - before.lunch) <= 15);
    });
  });
});
