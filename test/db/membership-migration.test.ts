import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDatabaseClient } from "../../server/src/db/client";

const migrationsDirectory = path.resolve(process.cwd(), "server/src/db/migrations");
const STAMP = "2026-12-01T00:00:00.000Z";
const JOINED_STAMP = "2026-12-02T08:30:00.000Z";

/** 只复制 001–032：让 033/034 在造好旧数据之后才执行，才能验证回填 */
async function stagePreMembershipMigrations(directory: string): Promise<string> {
  const target = path.join(directory, "migrations");
  await mkdir(target, { recursive: true });
  for (const file of await readdir(migrationsDirectory)) {
    if (!file.endsWith(".sql") || Number.parseInt(file, 10) > 32) continue;
    await copyFile(path.join(migrationsDirectory, file), path.join(target, file));
  }
  return target;
}

function seed(database: DatabaseSync): void {
  const insertUser = database.prepare(
    "INSERT INTO users(id,username,email,name,role,org_id,password_hash,must_change_password,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,0,1,?,?)",
  );
  // organizations.created_by 是 NOT NULL 外键，先有管理员才能建组织
  insertUser.run("user-admin", "admin", "admin@test.invalid", "管理员", "admin", null, "locked$", STAMP, STAMP);
  database
    .prepare(
      "INSERT INTO organizations(id,name,description,status,created_by,created_at,updated_at,archived_at) VALUES(?,?,?,?,?,?,?,NULL)",
    )
    .run("org-a", "甲组", "", "active", "user-admin", STAMP, STAMP);
  database
    .prepare(
      "INSERT INTO organizations(id,name,description,status,created_by,created_at,updated_at,archived_at) VALUES(?,?,?,?,?,?,?,NULL)",
    )
    .run("org-b", "乙组", "", "active", "user-admin", STAMP, STAMP);

  insertUser.run("user-manager-a", "manager-a", "manager-a@test.invalid", "甲组管理者", "manager", "org-a", "locked$", STAMP, STAMP);
  insertUser.run("user-member-a", "member-a", "member-a@test.invalid", "甲组成员", "member", "org-a", "locked$", STAMP, STAMP);

  database
    .prepare(
      "INSERT INTO organization_join_requests(id,kind,user_id,org_id,status,message,created_at,decided_at,decided_by,decision_note) VALUES(?,?,?,?,?,?,?,?,?,?)",
    )
    .run("join-1", "join", "user-member-a", "org-a", "approved", "", STAMP, JOINED_STAMP, "user-admin", "");

  database
    .prepare("INSERT INTO access_sessions(id,user_id,session_hash,created_at,expires_at,revoked_at) VALUES(?,?,?,?,?,NULL)")
    .run("session-1", "user-member-a", "hash-1", STAMP, STAMP);

  database
    .prepare("INSERT INTO order_team_members(supervisor_id,member_id,created_at) VALUES(?,?,?)")
    .run("user-manager-a", "user-member-a", STAMP);
  // 销售员没有组织（管理员）时，组织应退回跟单员所在组织
  database
    .prepare("INSERT INTO order_team_members(supervisor_id,member_id,created_at) VALUES(?,?,?)")
    .run("user-admin", "user-member-a", STAMP);
}

function columnNames(database: DatabaseSync, table: string): string[] {
  return (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
}

test("033/034 从 users.org_id 回填成员关系与跟单组组织，且不丢旧数据", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "workbench-membership-"));
  const databasePath = path.join(directory, "workbench.sqlite");
  const oldMigrations = await stagePreMembershipMigrations(directory);

  const before = createDatabaseClient({ databasePath, migrationsDirectory: oldMigrations });
  try {
    seed(before.getDatabase());
  } finally {
    await before.close();
  }

  const after = createDatabaseClient({ databasePath, migrationsDirectory });
  try {
    const database = after.getDatabase();

    const memberships = database
      .prepare("SELECT user_id, org_id, role, joined_at, ended_at FROM organization_memberships ORDER BY user_id")
      .all() as Array<{ user_id: string; org_id: string; role: string; joined_at: string; ended_at: string | null }>;
    assert.deepEqual(
      memberships.map((row) => [row.user_id, row.org_id, row.role, row.joined_at, row.ended_at]),
      [
        ["user-manager-a", "org-a", "manager", STAMP, null],
        ["user-member-a", "org-a", "member", JOINED_STAMP, null],
      ],
    );

    assert.ok(columnNames(database, "access_sessions").includes("active_org_id"));
    const session = database.prepare("SELECT active_org_id FROM access_sessions WHERE id='session-1'").get() as {
      active_org_id: string | null;
    };
    assert.equal(session.active_org_id, null);

    const team = database.prepare("SELECT org_id, supervisor_id, member_id FROM order_team_members ORDER BY supervisor_id").all() as Array<{
      org_id: string;
      supervisor_id: string;
      member_id: string;
    }>;
    assert.deepEqual(
      team.map((row) => [row.org_id, row.supervisor_id, row.member_id]),
      [
        ["org-a", "user-admin", "user-member-a"],
        ["org-a", "user-manager-a", "user-member-a"],
      ],
    );

    // 同一个人可以同时向两个组织申请；同一组织内仍只能有一条 pending
    const pending = database.prepare(
      "INSERT INTO organization_join_requests(id,kind,user_id,org_id,status,message,created_at,decided_at,decided_by,decision_note) VALUES(?,?,?,?,?,?,?,NULL,NULL,'')",
    );
    pending.run("join-a", "join", "user-member-a", "org-a", "pending", "", STAMP);
    pending.run("join-b", "join", "user-member-a", "org-b", "pending", "", STAMP);
    assert.throws(() => pending.run("join-b-2", "join", "user-member-a", "org-b", "pending", "", STAMP));

    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    await after.close();
    await rm(directory, { recursive: true, force: true });
  }
});
