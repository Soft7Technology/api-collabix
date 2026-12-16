import assert from "node:assert/strict";
import test from "node:test";
import { pool } from "../db/index.js";
import { MemberService } from "./memberService.js";

type UserRow = Record<string, unknown>;
type QueryRecord = { sql: string; params?: unknown[] };
type RemovalFixture = {
  requester: UserRow;
  target: UserRow | null;
  failActivityInsert?: boolean;
};

function requester(
  roleName: string,
  roleRank: number,
  overrides: UserRow = {},
): UserRow {
  return {
    role_id: "requester-role",
    is_super_admin: false,
    status: "ACTIVE",
    department_id: null,
    role_name: roleName,
    role_rank: roleRank,
    ...overrides,
  };
}

function target(overrides: UserRow = {}): UserRow {
  return {
    id: "employee-1",
    name: "Employee",
    email: "employee@example.com",
    status: "ACTIVE",
    is_super_admin: false,
    department_id: null,
    removed_at: null,
    role_name: "Teammates",
    role_rank: 4,
    ...overrides,
  };
}

async function withMockClient<T>(
  fixture: RemovalFixture,
  run: (queries: QueryRecord[]) => Promise<T>,
) {
  const originalConnect = pool.connect;
  const queries: QueryRecord[] = [];

  (pool as any).connect = async () => ({
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("SELECT u.role_id")) {
        return { rows: [fixture.requester] };
      }
      if (sql.includes("SELECT u.id, u.name, u.email")) {
        return { rows: fixture.target ? [fixture.target] : [] };
      }
      if (
        sql.includes("UPDATE users SET status = 'INACTIVE'") ||
        sql.includes("UPDATE users SET removed_at")
      ) {
        return {
          rows: fixture.target
            ? [{
                ...fixture.target,
                status: "INACTIVE",
                removed_at: new Date(),
                removed_by: params?.[0],
              }]
            : [],
        };
      }
      if (sql.includes("INSERT INTO activity_items") && fixture.failActivityInsert) {
        throw new Error("activity insert failed");
      }
      return { rows: [] };
    },
    release: () => {},
  });

  try {
    return await run(queries);
  } finally {
    (pool as any).connect = originalConnect;
  }
}

function queryIndex(queries: QueryRecord[], fragment: string) {
  return queries.findIndex(({ sql }) => sql.includes(fragment));
}

test("organization Admin removes an ordinary employee transactionally", async () => {
  await withMockClient(
    {
      requester: requester("Admin", 1),
      target: target(),
    },
    async (queries) => {
      const result = await MemberService.delete("employee-1", "org-1", "admin-1");

      assert.equal(result.alreadyRemoved, false);
      assert.equal(result.status, "INACTIVE");
      assert.deepEqual(queries[1].params, ["admin-1", "org-1"]);
      assert.deepEqual(queries[2].params, ["employee-1", "org-1"]);
      const updateIndex = queryIndex(queries, "UPDATE users SET status = 'INACTIVE'");
      const revokeIndex = queryIndex(queries, "UPDATE refresh_tokens");
      const activityIndex = queryIndex(queries, "INSERT INTO activity_items");
      const commitIndex = queryIndex(queries, "COMMIT");
      assert.ok(updateIndex > 0 && revokeIndex > updateIndex);
      assert.ok(activityIndex > revokeIndex && commitIndex > activityIndex);

      const activityParams = queries[activityIndex].params;
      assert.match(activityParams?.[0] as string, /^act-\d+-[0-9a-f-]{36}$/);
      assert.equal(activityParams?.[1], "admin-1");
      assert.equal(activityParams?.[2], "removed employee");
      assert.equal(activityParams?.[3], "Employee (employee-1)");
      assert.ok(!queries.some(({ sql }) => sql.startsWith("DELETE FROM")));
    },
  );
});

test("organization Admin cannot remove another Admin regardless of capitalization", async () => {
  await withMockClient(
    {
      requester: requester("Admin", 1),
      target: target({ role_name: "aDmIn", role_rank: 1 }),
    },
    async (queries) => {
      await assert.rejects(
        MemberService.delete("employee-1", "org-1", "admin-1"),
        (error: any) => error.status === 403,
      );
      assert.ok(!queries.some(({ sql }) => sql.includes("UPDATE users SET")));
      assert.ok(queries.some(({ sql }) => sql.includes("ROLLBACK")));
    },
  );
});

test("platform Super Admin cannot be removed through the employee endpoint", async () => {
  await withMockClient(
    {
      requester: requester("Admin", 1),
      target: target({ is_super_admin: true }),
    },
    async (queries) => {
      await assert.rejects(
        MemberService.delete("employee-1", "org-1", "admin-1"),
        (error: any) => error.status === 403,
      );
      assert.ok(!queries.some(({ sql }) => sql.includes("UPDATE users SET")));
      assert.ok(queries.some(({ sql }) => sql.includes("ROLLBACK")));
    },
  );
});

test("Manager can remove a lower-ranked employee in the same assigned department", async () => {
  await withMockClient(
    {
      requester: requester("Manager", 2, { department_id: "marketing" }),
      target: target({ department_id: "marketing", role_rank: 4 }),
    },
    async () => {
      const result = await MemberService.delete("employee-1", "org-1", "manager-1");
      assert.equal(result.alreadyRemoved, false);
    },
  );
});

test("Manager cannot remove an employee from another department", async () => {
  await withMockClient(
    {
      requester: requester("Manager", 2, { department_id: "marketing" }),
      target: target({ department_id: "design", role_rank: 4 }),
    },
    async (queries) => {
      await assert.rejects(
        MemberService.delete("employee-1", "org-1", "manager-1"),
        (error: any) => error.status === 403,
      );
      assert.ok(!queries.some(({ sql }) => sql.includes("UPDATE users SET")));
    },
  );
});

test("Manager cannot remove an employee when either department is unassigned", async () => {
  await withMockClient(
    {
      requester: requester("Manager", 2, { department_id: null }),
      target: target({ department_id: null, role_rank: 4 }),
    },
    async (queries) => {
      await assert.rejects(
        MemberService.delete("employee-1", "org-1", "manager-1"),
        (error: any) => error.status === 403,
      );
      assert.ok(!queries.some(({ sql }) => sql.includes("UPDATE users SET")));
    },
  );
});

for (const [description, roleName, roleRank] of [
  ["equal", "Manager", 2],
  ["higher", "Director", 1],
] as const) {
  test(`Manager cannot remove an ${description}-rank employee`, async () => {
    await withMockClient(
      {
        requester: requester("Manager", 2, { department_id: "marketing" }),
        target: target({
          department_id: "marketing",
          role_name: roleName,
          role_rank: roleRank,
        }),
      },
      async (queries) => {
        await assert.rejects(
          MemberService.delete("employee-1", "org-1", "manager-1"),
          (error: any) => error.status === 403,
        );
        assert.ok(!queries.some(({ sql }) => sql.includes("UPDATE users SET")));
      },
    );
  });
}

test("legacy INACTIVE account is recorded, logged, and has refresh tokens revoked", async () => {
  await withMockClient(
    {
      requester: requester("Admin", 1),
      target: target({ status: "INACTIVE", removed_at: null }),
    },
    async (queries) => {
      const result = await MemberService.delete("employee-1", "org-1", "admin-1");

      assert.equal(result.alreadyRemoved, false);
      assert.ok(queries.some(({ sql }) => sql.includes("UPDATE users SET removed_at")));
      assert.ok(!queries.some(({ sql }) => sql.includes("UPDATE users SET status = 'INACTIVE'")));
      assert.ok(queries.some(({ sql }) => sql.includes("UPDATE refresh_tokens")));
      assert.ok(queries.some(({ sql }) => sql.includes("INSERT INTO activity_items")));
    },
  );
});

test("repeated removal is idempotent while revoking any outstanding refresh tokens", async () => {
  await withMockClient(
    {
      requester: requester("Admin", 1),
      target: target({ status: "INACTIVE", removed_at: new Date() }),
    },
    async (queries) => {
      const result = await MemberService.delete("employee-1", "org-1", "admin-1");

      assert.equal(result.alreadyRemoved, true);
      assert.ok(queries.some(({ sql }) => sql.includes("UPDATE refresh_tokens")));
      assert.ok(!queries.some(({ sql }) => sql.includes("UPDATE users SET")));
      assert.ok(!queries.some(({ sql }) => sql.includes("INSERT INTO activity_items")));
      assert.ok(queries.some(({ sql }) => sql.includes("COMMIT")));
    },
  );
});

test("cross-organization target is not found or modified", async () => {
  await withMockClient(
    {
      requester: requester("Admin", 1),
      target: null,
    },
    async (queries) => {
      await assert.rejects(
        MemberService.delete("employee-1", "org-1", "admin-1"),
        (error: any) => error.status === 404,
      );
      assert.deepEqual(queries[1].params, ["admin-1", "org-1"]);
      assert.deepEqual(queries[2].params, ["employee-1", "org-1"]);
      assert.match(queries[2].sql, /u\.organization_id = \$2/);
      assert.ok(!queries.some(({ sql }) => sql.includes("UPDATE users SET")));
    },
  );
});

test("activity logging failure rolls back the status and token changes", async () => {
  await withMockClient(
    {
      requester: requester("Admin", 1),
      target: target(),
      failActivityInsert: true,
    },
    async (queries) => {
      await assert.rejects(
        MemberService.delete("employee-1", "org-1", "admin-1"),
        /activity insert failed/,
      );
      const updateIndex = queryIndex(queries, "UPDATE users SET status = 'INACTIVE'");
      const revokeIndex = queryIndex(queries, "UPDATE refresh_tokens");
      const activityIndex = queryIndex(queries, "INSERT INTO activity_items");
      assert.ok(updateIndex > 0 && revokeIndex > updateIndex);
      assert.ok(activityIndex > revokeIndex);
      assert.ok(queries.some(({ sql }) => sql.includes("ROLLBACK")));
      assert.ok(!queries.some(({ sql }) => sql.includes("COMMIT")));
    },
  );
});
