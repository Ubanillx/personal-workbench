import type { DatabaseSync } from "node:sqlite";

/**
 * 用户-组织成员关系（多组织 P2），框架无关的数据访问。
 *
 * 成员表是「谁属于哪个组织、在组织里是什么角色」的唯一真相；`users.org_id / users.role`
 * 在过渡期仍由组织流程双写。app 层通过 `app/lib/memberships.server.ts` 传入共享连接调用这里，
 * 数据层测试也可以直接传入临时库连接。
 */

export type MembershipRole = "manager" | "member";

export type MembershipRow = {
  orgId: string;
  orgName: string;
  role: MembershipRole;
  isProduct: number;
  joinedAt: string;
  endedAt: string | null;
  orgStatus: string;
};

export type ResolvedOrg = { orgId: string; orgName: string; role: MembershipRole };

const MEMBERSHIP_SELECT = `SELECT m.org_id AS orgId, o.name AS orgName, m.role AS role, m.is_product AS isProduct,
                                   m.joined_at AS joinedAt, m.ended_at AS endedAt, o.status AS orgStatus
                              FROM organization_memberships m
                              JOIN organizations o ON o.id = m.org_id`;

function now(): string {
  return new Date().toISOString();
}

export function listMemberships(database: DatabaseSync, userId: string): MembershipRow[] {
  return database
    .prepare(`${MEMBERSHIP_SELECT} WHERE m.user_id=? ORDER BY m.joined_at, m.org_id`)
    .all(userId) as unknown as MembershipRow[];
}

export function findActiveMembership(database: DatabaseSync, userId: string, orgId: string): MembershipRow | null {
  const row = database.prepare(`${MEMBERSHIP_SELECT} WHERE m.user_id=? AND m.org_id=? AND m.ended_at IS NULL`).get(userId, orgId) as
    MembershipRow | undefined;
  return row ?? null;
}

/**
 * 加入组织 / 重新加入：同一 (user, org) 只有一行。
 * 重新加入时清空 `ended_at` 并刷新 `joined_at`，角色回到本次加入时的角色。
 */
export function upsertMembership(
  database: DatabaseSync,
  userId: string,
  orgId: string,
  role: MembershipRole,
  createdBy: string | null = null,
): void {
  database
    .prepare(
      `INSERT INTO organization_memberships(user_id, org_id, role, joined_at, ended_at, created_by)
       VALUES(?,?,?,?,NULL,?)
       ON CONFLICT(user_id, org_id) DO UPDATE SET
         role = excluded.role,
         joined_at = excluded.joined_at,
         ended_at = NULL,
         created_by = COALESCE(organization_memberships.created_by, excluded.created_by)`,
    )
    .run(userId, orgId, role, now(), createdBy);
}

/** 移出组织：只写结束时间，保留成员历史 */
export function endMembership(database: DatabaseSync, userId: string, orgId: string): void {
  database
    .prepare("UPDATE organization_memberships SET ended_at=? WHERE user_id=? AND org_id=? AND ended_at IS NULL")
    .run(now(), userId, orgId);
}

/** 组织归档：该组织全部成员关系写结束时间，保留历史 */
export function endOrganizationMemberships(database: DatabaseSync, orgId: string): void {
  database.prepare("UPDATE organization_memberships SET ended_at=? WHERE org_id=? AND ended_at IS NULL").run(now(), orgId);
}

/** 组织内改角色：只影响当前仍有效的成员关系 */
export function setMembershipRole(database: DatabaseSync, userId: string, orgId: string, role: MembershipRole): void {
  database.prepare("UPDATE organization_memberships SET role=? WHERE user_id=? AND org_id=? AND ended_at IS NULL").run(role, userId, orgId);
}

export function findActiveOrganization(database: DatabaseSync, orgId: string): { id: string; name: string } | null {
  const row = database.prepare("SELECT id, name FROM organizations WHERE id=? AND status='active'").get(orgId) as
    { id: string; name: string } | undefined;
  return row ?? null;
}

/**
 * 解析当前组织：优先会话里指定的组织，其次第一条有效成员关系（未结束且组织 active）；
 * 都没有时，只有**完全没有成员历史**的账号才退回 `users.org_id`（夹具与尚未双写的旧路径）。
 * 有历史但全部结束（移出 / 归档）时返回 null，避免权限“复活”。
 */
export function resolveActiveOrg(
  database: DatabaseSync,
  userId: string,
  activeOrgId: string | null,
  legacy: { orgId: string | null; role: string },
): ResolvedOrg | null {
  const all = listMemberships(database, userId);
  const memberships = all.filter((row) => row.endedAt === null && row.orgStatus === "active");
  if (activeOrgId) {
    const hit = memberships.find((row) => row.orgId === activeOrgId);
    if (hit) return { orgId: hit.orgId, orgName: hit.orgName, role: hit.role };
  }
  const first = memberships[0];
  if (first) return { orgId: first.orgId, orgName: first.orgName, role: first.role };
  if (all.length > 0) return null;
  if (!legacy.orgId) return null;
  const org = database.prepare("SELECT name, status FROM organizations WHERE id=?").get(legacy.orgId) as
    { name: string; status: string } | undefined;
  if (!org || org.status !== "active") return null;
  return { orgId: legacy.orgId, orgName: org.name, role: legacy.role === "manager" ? "manager" : "member" };
}
