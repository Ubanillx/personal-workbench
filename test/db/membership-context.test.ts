import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDatabaseClient } from "../../server/src/db/client";
import { endMembership, resolveActiveOrg, setMembershipRole, upsertMembership } from "../../server/src/db/memberships";

const migrationsDirectory = path.resolve(process.cwd(), "server/src/db/migrations");
const STAMP = "2026-12-01T00:00:00.000Z";

function seed(database: DatabaseSync): void {
  const insertUser = database.prepare(
    "INSERT INTO users(id,username,email,name,role,org_id,password_hash,must_change_password,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,0,1,?,?)",
  );
  insertUser.run("user-admin", "admin", "admin@test.invalid", "管理员", "admin", null, "locked$", STAMP, STAMP);
  const insertOrg = database.prepare(
    "INSERT INTO organizations(id,name,description,status,created_by,created_at,updated_at,archived_at) VALUES(?,?,?,?,?,?,?,NULL)",
  );
  insertOrg.run("org-a", "甲组", "", "active", "user-admin", STAMP, STAMP);
  insertOrg.run("org-b", "乙组", "", "active", "user-admin", STAMP, STAMP);
  insertUser.run("user-alice", "alice", "alice@test.invalid", "爱丽丝", "member", "org-a", "locked$", STAMP, STAMP);
  insertUser.run("user-bob", "bob", "bob@test.invalid", "鲍勃", "member", "org-a", "locked$", STAMP, STAMP);

  const insertMembership = database.prepare(
    "INSERT INTO organization_memberships(user_id,org_id,role,joined_at,ended_at,created_by) VALUES(?,?,?,?,?,NULL)",
  );
  insertMembership.run("user-alice", "org-a", "manager", STAMP, null);
  insertMembership.run("user-alice", "org-b", "member", STAMP, STAMP);
}

test("当前组织解析：有效成员优先、结束/归档不复活、旧字段只给无历史用户兜底", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "workbench-membership-context-"));
  const databasePath = path.join(directory, "workbench.sqlite");
  const client = createDatabaseClient({ databasePath, migrationsDirectory });
  try {
    const database = client.getDatabase();
    seed(database);

    const legacyAlice = { orgId: "org-a", role: "member" };
    assert.deepEqual(resolveActiveOrg(database, "user-alice", null, legacyAlice), {
      orgId: "org-a",
      orgName: "甲组",
      role: "manager",
    });
    // 会话指向已结束的 org-b 时，回落到仍有效的 org-a
    assert.equal(resolveActiveOrg(database, "user-alice", "org-b", legacyAlice)?.orgId, "org-a");
    // 没有任何成员关系的账号（夹具 / 旧数据）才走 users.org_id 兜底
    assert.deepEqual(resolveActiveOrg(database, "user-bob", null, { orgId: "org-a", role: "member" }), {
      orgId: "org-a",
      orgName: "甲组",
      role: "member",
    });

    setMembershipRole(database, "user-alice", "org-a", "member");
    assert.equal(resolveActiveOrg(database, "user-alice", null, legacyAlice)?.role, "member");

    // 移出组织后：有成员历史，但不能再退回 users.org_id
    endMembership(database, "user-alice", "org-a");
    assert.equal(resolveActiveOrg(database, "user-alice", "org-a", legacyAlice), null);

    // 重新加入：清空 ended_at、刷新组织与角色
    upsertMembership(database, "user-alice", "org-a", "manager", null);
    assert.equal(resolveActiveOrg(database, "user-alice", "org-a", legacyAlice)?.role, "manager");

    // 组织归档后：即使成员关系未结束，也不能被选为当前组织
    database.prepare("UPDATE organizations SET status='archived' WHERE id='org-b'").run();
    upsertMembership(database, "user-alice", "org-b", "member", null);
    assert.equal(resolveActiveOrg(database, "user-alice", "org-b", legacyAlice)?.orgId, "org-a");
  } finally {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  }
});
