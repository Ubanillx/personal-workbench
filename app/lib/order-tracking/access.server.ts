import { db, one, type Db, type User } from "../db.server";

export type OrganizationKind = "department" | "leadership";

export function organizationKind(orgId: string | null, database?: Db): OrganizationKind {
  if (!orgId) return "department";
  const row = one<{ kind: string }>(database ?? db(), "SELECT kind FROM organizations WHERE id=?", orgId);
  return row?.kind === "leadership" ? "leadership" : "department";
}

/** 领导组：订单全局只读，可看全部字段，不参与节点操作 */
export function isLeadershipUser(user: User): boolean {
  return user.role !== "admin" && organizationKind(user.orgId) === "leadership";
}

/**
 * 订单可见性 SQL 判据（列表、通知与日历共用）：
 * admin 全部；领导组全部只读；管理者本组织 + 本组织成员被授权的订单；成员本人导入/被指派/被授权；
 * 任何角色的**销售员**都能看到自己名下的订单（只读，见 `salespersonView`）。
 */
export function orderVisibilityClause(user: User, alias = "o", database?: Db): { clause: string; params: unknown[] } {
  if (user.role === "admin") return { clause: "1=1", params: [] };
  if (!user.orgId) return { clause: "1=0", params: [] };
  if (organizationKind(user.orgId, database) === "leadership") return { clause: "1=1", params: [] };
  if (user.role === "manager") {
    return {
      clause: `(${alias}.org_id=? OR EXISTS (SELECT 1 FROM order_access_grants g JOIN users gu ON gu.id=g.user_id WHERE g.order_id=${alias}.id AND g.revoked_at IS NULL AND gu.org_id=?) OR ${alias}.salesperson_id=?)`,
      params: [user.orgId, user.orgId, user.id],
    };
  }
  return {
    clause: `((${alias}.org_id=? AND (${alias}.created_by=? OR EXISTS (SELECT 1 FROM order_nodes n WHERE n.order_id=${alias}.id AND n.assignee_id=?))) OR EXISTS (SELECT 1 FROM order_access_grants g WHERE g.order_id=${alias}.id AND g.user_id=? AND g.revoked_at IS NULL) OR ${alias}.salesperson_id=?)`,
    params: [user.orgId, user.id, user.id, user.id, user.id],
  };
}
