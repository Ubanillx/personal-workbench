import { randomUUID } from "node:crypto";
import { db, now, one, rows, run, type User } from "../db.server";
import { organizationKind } from "./access.server";

export type ReceiverOption = { id: string; name: string; orgId: string; orgName: string };

/** 组织成员 + 是否在协作接收人名单里（用于设置抽屉） */
export function listOrgReceivers(orgId: string): Array<{ userId: string; name: string; active: boolean }> {
  return rows<Record<string, unknown>>(
    db(),
    `SELECT u.id AS userId, u.name AS name, CASE WHEN r.active=1 THEN 1 ELSE 0 END AS active
       FROM users u
       LEFT JOIN collaboration_receivers r ON r.user_id = u.id AND r.org_id = ?
      WHERE u.org_id=? AND u.is_active=1 ORDER BY u.name`,
    orgId,
    orgId,
  ).map((row) => ({ userId: String(row.userId), name: String(row.name ?? ""), active: Number(row.active) === 1 }));
}

export function isActiveReceiver(orgId: string, userId: string): boolean {
  return Boolean(one(db(), "SELECT id FROM collaboration_receivers WHERE org_id=? AND user_id=? AND active=1", orgId, userId));
}

/** 管理员或本部门管理者维护接收人名单；领导组不能作为接收方 */
export function setReceiver(
  user: User,
  orgId: string,
  targetUserId: string,
  active: boolean,
): { ok: true } | { ok: false; message: string; status: number } {
  if (!orgId) return { ok: false, message: "缺少组织", status: 400 };
  if (organizationKind(orgId) === "leadership") return { ok: false, message: "领导组不能作为协作接收方", status: 400 };
  const manager = user.role === "admin" || (user.role === "manager" && user.orgId === orgId);
  if (!manager) return { ok: false, message: "只有本部门管理者可以维护接收人名单", status: 403 };
  const target = one<{ id: string; orgId: string | null; isActive: number }>(
    db(),
    "SELECT id, org_id AS orgId, is_active AS isActive FROM users WHERE id=?",
    targetUserId,
  );
  if (!target || target.orgId !== orgId) return { ok: false, message: "只能选择该组织成员", status: 400 };
  if (Number(target.isActive) !== 1) return { ok: false, message: "该成员已停用", status: 400 };
  run(
    db(),
    `INSERT INTO collaboration_receivers(id,org_id,user_id,created_by,created_at,active) VALUES(?,?,?,?,?,?)
     ON CONFLICT(org_id,user_id) DO UPDATE SET active=excluded.active`,
    randomUUID(),
    orgId,
    targetUserId,
    user.id,
    now(),
    active ? 1 : 0,
  );
  return { ok: true };
}

/** 订单所属方可选的协作接收人：所有普通部门维护的启用名单，按组织分组 */
export function crossOrgReceiverOptions(excludeOrgId?: string): ReceiverOption[] {
  return rows<Record<string, unknown>>(
    db(),
    `SELECT u.id AS id, u.name AS name, u.org_id AS orgId, o.name AS orgName
       FROM collaboration_receivers r
       JOIN users u ON u.id = r.user_id
       JOIN organizations o ON o.id = r.org_id
      WHERE r.active=1 AND u.is_active=1 AND o.kind='department' ${excludeOrgId ? "AND r.org_id<>?" : ""}
      ORDER BY o.name, u.name`,
    ...(excludeOrgId ? [excludeOrgId] : []),
  ).map((row) => ({
    id: String(row.id),
    name: String(row.name ?? ""),
    orgId: String(row.orgId),
    orgName: String(row.orgName ?? ""),
  }));
}

/** 接收人模式关闭时：本组织全部启用成员都可作为协作责任人 */
export function activeOrgMembers(orgId: string): ReceiverOption[] {
  return rows<Record<string, unknown>>(
    db(),
    `SELECT u.id AS id, u.name AS name, u.org_id AS orgId, o.name AS orgName
       FROM users u JOIN organizations o ON o.id = u.org_id
      WHERE u.is_active=1 AND u.org_id=? ORDER BY u.name`,
    orgId,
  ).map((row) => ({
    id: String(row.id),
    name: String(row.name ?? ""),
    orgId: String(row.orgId),
    orgName: String(row.orgName ?? ""),
  }));
}

/** 接收人模式关闭时：其他普通部门的全部启用成员都可被指派 */
export function crossOrgMembers(excludeOrgId: string): ReceiverOption[] {
  return rows<Record<string, unknown>>(
    db(),
    `SELECT u.id AS id, u.name AS name, u.org_id AS orgId, o.name AS orgName
       FROM users u JOIN organizations o ON o.id = u.org_id
      WHERE u.is_active=1 AND o.kind='department' AND u.org_id<>?
      ORDER BY o.name, u.name`,
    excludeOrgId,
  ).map((row) => ({
    id: String(row.id),
    name: String(row.name ?? ""),
    orgId: String(row.orgId),
    orgName: String(row.orgName ?? ""),
  }));
}

export function orgReceiverOptions(orgId: string): ReceiverOption[] {
  return rows<Record<string, unknown>>(
    db(),
    `SELECT u.id AS id, u.name AS name, r.org_id AS orgId, o.name AS orgName
       FROM collaboration_receivers r
       JOIN users u ON u.id = r.user_id
       JOIN organizations o ON o.id = r.org_id
      WHERE r.active=1 AND u.is_active=1 AND r.org_id=?
      ORDER BY u.name`,
    orgId,
  ).map((row) => ({
    id: String(row.id),
    name: String(row.name ?? ""),
    orgId: String(row.orgId),
    orgName: String(row.orgName ?? ""),
  }));
}
