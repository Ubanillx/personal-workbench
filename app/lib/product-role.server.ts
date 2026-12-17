import { db, rows, run, type User } from "./db.server";
import { assertOrgManage, orgIsActive } from "./session.server";

// 仅按当前组织的产品员和助理关系取数，允许多位产品员共用助理。
export const ASSISTANT_IDS_SQL = `SELECT w.subject_id FROM work_visibility w
  JOIN organization_memberships p ON p.org_id=w.org_id AND p.user_id=w.viewer_id
  JOIN organization_memberships a ON a.org_id=w.org_id AND a.user_id=w.subject_id
  JOIN users u ON u.id=a.user_id
  WHERE w.org_id=? AND w.viewer_id=? AND u.is_active=1
    AND p.role='member' AND p.is_product=1 AND p.ended_at IS NULL
    AND a.role='member' AND a.is_product=0 AND a.ended_at IS NULL`;

export function assistantIds(user: Pick<User, "role" | "orgId" | "id">): string[] {
  if (user.role !== "member" || !user.orgId) return [];
  return rows<{ subject_id: string }>(db(), ASSISTANT_IDS_SQL, user.orgId, user.id).map((row) => row.subject_id);
}

export function productMembers(orgId: string) {
  return rows<{ id: string; name: string; username: string; isProduct: number; assistantIds: string }>(
    db(),
    `SELECT u.id,u.name,u.username,m.is_product AS isProduct,
     (SELECT json_group_array(w.subject_id) FROM work_visibility w WHERE w.viewer_id=u.id AND w.org_id=m.org_id) AS assistantIds
   FROM organization_memberships m JOIN users u ON u.id=m.user_id
   WHERE m.org_id=? AND m.ended_at IS NULL AND m.role='member' AND u.is_active=1 ORDER BY u.name`,
    orgId,
  ).map(({ id, name, username, isProduct, assistantIds: encodedIds }) => ({
    id,
    name,
    username,
    isProduct,
    assistantIds: JSON.parse(encodedIds) as string[],
  }));
}

export function setProductRole(user: User, orgId: string, memberId: string, role: unknown, assistants: unknown): string | null {
  if (assertOrgManage(user, orgId) || !orgIsActive(user, orgId)) return "只能管理本组织成员";
  if ((role !== "product" && role !== "member") || !Array.isArray(assistants)) return "请选择角色和助理";
  const database = db();
  database.exec("BEGIN IMMEDIATE");
  try {
    const members = productMembers(orgId);
    const ids = new Set<string>(role === "product" ? assistants : []);
    const eligible = new Set(members.filter((m) => !m.isProduct && m.id !== memberId).map((m) => m.id));
    if (!members.some((m) => m.id === memberId) || [...ids].some((id) => !eligible.has(id))) {
      database.exec("ROLLBACK");
      return "请选择本组织中已启用的普通成员作为助理";
    }
    run(
      database,
      "UPDATE organization_memberships SET is_product=? WHERE org_id=? AND user_id=?",
      Number(role === "product"),
      orgId,
      memberId,
    );
    run(database, "DELETE FROM work_visibility WHERE org_id=? AND viewer_id=?", orgId, memberId);
    for (const id of ids) run(database, "INSERT INTO work_visibility(org_id,viewer_id,subject_id) VALUES(?,?,?)", orgId, memberId, id);
    database.exec("COMMIT");
    return null;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
