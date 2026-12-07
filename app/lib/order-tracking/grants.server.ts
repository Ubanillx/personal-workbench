import { randomUUID } from "node:crypto";
import { db, now, one, rows, run, type Db } from "../db.server";

export type GrantSource = "node" | "collaboration";

export type OrderGrantRow = {
  id: string;
  orderId: string;
  userId: string;
  userName: string;
  userOrgId: string;
  userOrgName: string;
  source: GrantSource;
  createdAt: string;
};

export function activeGrant(orderId: string, userId: string): { id: string; source: GrantSource } | null {
  const row = one<{ id: string; source: GrantSource }>(
    db(),
    "SELECT id, source FROM order_access_grants WHERE order_id=? AND user_id=? AND revoked_at IS NULL",
    orderId,
    userId,
  );
  return row ?? null;
}

/** 跨组织授权：同一订单 + 用户只保留一条有效记录；已有记录不重复插入 */
export function grantOrderToUser(database: Db, orderId: string, userId: string, grantedBy: string | null, source: GrantSource): void {
  const existing = one<{ id: string; source: GrantSource }>(
    database,
    "SELECT id, source FROM order_access_grants WHERE order_id=? AND user_id=? AND revoked_at IS NULL",
    orderId,
    userId,
  );
  if (existing) {
    // 审批并入的授权不能被更弱的节点授权覆盖
    if (source === "collaboration" && existing.source !== "collaboration") {
      run(database, "UPDATE order_access_grants SET source='collaboration' WHERE id=?", existing.id);
    }
    return;
  }
  run(
    database,
    "INSERT INTO order_access_grants(id,order_id,user_id,source,granted_by,created_at,revoked_at) VALUES(?,?,?,?,?,?,NULL)",
    randomUUID(),
    orderId,
    userId,
    source,
    grantedBy,
    now(),
  );
}

/** 回收「因节点指派」产生、但当前在该订单上已无任何节点的授权；审批并入的授权保留 */
export function revokeEmptyNodeGrants(database: Db, orderId: string): void {
  run(
    database,
    `UPDATE order_access_grants SET revoked_at=?
      WHERE order_id=? AND source='node' AND revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM order_nodes n WHERE n.order_id=order_access_grants.order_id AND n.assignee_id=order_access_grants.user_id)`,
    now(),
    orderId,
  );
}

export function grantsForOrder(orderId: string): OrderGrantRow[] {
  return rows<Record<string, unknown>>(
    db(),
    `SELECT g.id AS id, g.order_id AS orderId, g.user_id AS userId, u.name AS userName,
            u.org_id AS userOrgId, o.name AS userOrgName, g.source AS source, g.created_at AS createdAt
       FROM order_access_grants g
       JOIN users u ON u.id = g.user_id
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE g.order_id=? AND g.revoked_at IS NULL
      ORDER BY g.created_at`,
    orderId,
  ).map((row) => ({
    id: String(row.id),
    orderId: String(row.orderId),
    userId: String(row.userId),
    userName: String(row.userName ?? ""),
    userOrgId: String(row.userOrgId ?? ""),
    userOrgName: String(row.userOrgName ?? ""),
    source: row.source === "collaboration" ? "collaboration" : "node",
    createdAt: String(row.createdAt),
  }));
}

/** 当前账号在哪些订单上有跨组织授权（一次查完，列表判权用） */
export function grantOrderIdsForUser(userId: string): Set<string> {
  return new Set(
    rows<{ orderId: string }>(
      db(),
      "SELECT order_id AS orderId FROM order_access_grants WHERE user_id=? AND revoked_at IS NULL",
      userId,
    ).map((row) => row.orderId),
  );
}

/** 给定订单里存在有效跨组织授权的集合（列表上的「协作」标记） */
export function collaboratingOrderIds(orderIds: string[]): Set<string> {
  const result = new Set<string>();
  const database = db();
  for (let start = 0; start < orderIds.length; start += 400) {
    const chunk = orderIds.slice(start, start + 400);
    for (const row of rows<{ orderId: string }>(
      database,
      `SELECT DISTINCT order_id AS orderId FROM order_access_grants
        WHERE revoked_at IS NULL AND order_id IN (${chunk.map(() => "?").join(",")})`,
      ...chunk,
    )) {
      result.add(row.orderId);
    }
  }
  return result;
}

/** 某组织（产品部门）成员被授权的订单集合：部门管理者的可见范围 */
export function grantOrderIdsForOrg(orgId: string): Set<string> {
  return new Set(
    rows<{ orderId: string }>(
      db(),
      `SELECT DISTINCT g.order_id AS orderId
         FROM order_access_grants g JOIN users u ON u.id = g.user_id
        WHERE u.org_id=? AND g.revoked_at IS NULL`,
      orgId,
    ).map((row) => row.orderId),
  );
}

export function orgManagerNames(orgId: string): string[] {
  return rows<{ name: string }>(
    db(),
    `SELECT u.name AS name
       FROM organization_memberships m
       JOIN users u ON u.id = m.user_id
      WHERE m.org_id=? AND m.role='manager' AND m.ended_at IS NULL AND u.is_active=1
      ORDER BY u.name`,
    orgId,
  ).map((row) => row.name);
}
