import { db, one, rows, run, type User } from "./db.server";
import { assertOrgManage, orgIsActive } from "./session.server";

type Actor = Pick<User, "role" | "orgId" | "id">;

export function isProductMember(user: Actor): boolean {
  return Boolean(
    user.orgId &&
    one(
      db(),
      `SELECT 1 FROM organization_memberships m JOIN users u ON u.id=m.user_id
     JOIN organizations o ON o.id=m.org_id
     WHERE m.org_id=? AND m.user_id=? AND m.is_product=1 AND m.ended_at IS NULL
       AND u.is_active=1 AND o.status='active'`,
      user.orgId,
      user.id,
    ),
  );
}

const ACTIVE_LINKS = `SELECT w.org_id,w.viewer_id,w.subject_id FROM work_visibility w
  JOIN organization_memberships p ON p.org_id=w.org_id AND p.user_id=w.viewer_id
  JOIN organization_memberships a ON a.org_id=w.org_id AND a.user_id=w.subject_id
  JOIN users viewer ON viewer.id=p.user_id AND viewer.is_active=1
  JOIN users assistant ON assistant.id=a.user_id AND assistant.is_active=1
  JOIN organizations o ON o.id=w.org_id AND o.status='active'
  WHERE (p.role='manager' OR p.is_product=1) AND p.ended_at IS NULL
    AND a.role='member' AND a.is_product=0 AND a.ended_at IS NULL`;

// 共享关系仍可派单。只有独享关系额外授予助理非私密任务的只读权。
export const EXCLUSIVE_ASSISTANTS_SQL = `SELECT subject_id FROM (${ACTIVE_LINKS})
  WHERE org_id=? GROUP BY subject_id HAVING COUNT(*)=1 AND MAX(viewer_id)=?`;

export function assistantIds(user: Actor, exclusive = false): string[] {
  if (!user.orgId || user.role === "admin") return [];
  const sql = exclusive ? EXCLUSIVE_ASSISTANTS_SQL : `SELECT subject_id FROM (${ACTIVE_LINKS}) WHERE org_id=? AND viewer_id=?`;
  return rows<{ subject_id: string }>(db(), sql, user.orgId, user.id).map((row) => row.subject_id);
}

type ProductMember = { id: string; name: string; username: string; role: "manager" | "member"; isProduct: number };
export function activeMembers(orgId: string) {
  return rows<ProductMember>(
    db(),
    `SELECT u.id,u.name,u.username,m.role,m.is_product AS isProduct
     FROM organization_memberships m JOIN users u ON u.id=m.user_id
     WHERE m.org_id=? AND m.ended_at IS NULL AND u.is_active=1 ORDER BY u.name,u.username`,
    orgId,
  );
}

function eligibleAssistant(member: ProductMember): boolean {
  return member.role === "member" && !member.isProduct;
}

export function myAssistants(user: User) {
  const isProduct = isProductMember(user);
  if (!user.orgId || (user.role !== "manager" && !isProduct)) return null;
  const candidates = activeMembers(user.orgId)
    .filter(eligibleAssistant)
    .map(({ id, name, username }) => ({ value: id, label: name + "（" + username + "）" }));
  return { orgId: user.orgId, isProduct, candidates, ids: assistantIds(user) };
}

export function productMembers(user: User, orgId: string) {
  if (assertOrgManage(user, orgId) || !orgIsActive(user, orgId)) return [];
  const links = rows<{ viewer_id: string; subject_id: string }>(db(), `SELECT * FROM (${ACTIVE_LINKS}) WHERE org_id=?`, orgId);
  const stats = rows<{ ownerId: string; total: number; completed: number; pending: number }>(
    db(),
    `SELECT owner_id AS ownerId, COUNT(*) AS total, SUM(status='completed') AS completed, SUM(status='pending_review') AS pending
     FROM tasks WHERE org_id=? AND archived_at IS NULL AND owner_id IS NOT NULL
       AND (?='admin' OR is_private=0 OR owner_id=? OR created_by=?) GROUP BY owner_id`,
    orgId,
    user.role,
    user.id,
    user.id,
  );
  const counts = new Map(stats.map((row) => [row.ownerId, row]));
  return activeMembers(orgId).map((member) => ({
    id: member.id,
    name: member.name,
    username: member.username,
    role: member.role,
    isProduct: member.isProduct,
    orgId,
    assistantIds: links.filter((link) => link.viewer_id === member.id).map((link) => link.subject_id),
    stats: counts.get(member.id) ?? { total: 0, completed: 0, pending: 0 },
  }));
}

type Change = { kind: "self"; previous: unknown } | { kind: "managed"; product: boolean; previous: unknown; previousProduct: unknown };

function saveAssistants(user: User, orgId: string, memberId: string, assistants: unknown, change: Change): string | null {
  if (!Array.isArray(assistants) || !assistants.every((id) => typeof id === "string")) return "请选择有效的助理名单";
  const database = db();
  database.exec("BEGIN IMMEDIATE");
  try {
    const members = activeMembers(orgId);
    const target = members.find((m) => m.id === memberId);
    if (!target || !orgIsActive(user, orgId)) return "成员或组织已失效，请刷新";
    if (change.kind === "self") {
      if (user.id !== memberId || user.orgId !== orgId || eligibleAssistant(target)) return "仅本组织经理或产品员可以维护自己的助理";
    } else if (assertOrgManage(user, orgId) || (user.role !== "admin" && !members.some((m) => m.id === user.id && m.role === "manager"))) {
      return "只能管理本组织成员";
    }
    if (change.kind === "managed" && change.previousProduct !== undefined && change.previousProduct !== Boolean(target.isProduct))
      return "产品员身份已变更，请刷新后重试";
    const current = assistantIds({ id: memberId, orgId, role: target.role });
    const previous = change.previous;
    if (change.kind === "self" || previous !== undefined) {
      if (!Array.isArray(previous) || previous.length !== current.length || current.some((id) => !previous.includes(id)))
        return "助理名单已变更，请关闭并刷新后重试";
    }
    const removeProduct = change.kind === "managed" && !change.product && target.role === "member";
    const ids = new Set<string>(removeProduct ? [] : assistants);
    const eligible = new Set(members.filter(eligibleAssistant).map((m) => m.id));
    if ([...ids].some((id) => id === memberId || !eligible.has(id))) return "请选择本组织中已启用的普通成员作为助理";
    // 044 的身份变更触发器清理双向关联，切换经理兼任标记时需重建其提交的名单。
    const roleChanged = change.kind === "managed" && change.product !== Boolean(target.isProduct);
    if (change.kind === "managed" && roleChanged) {
      run(
        database,
        "UPDATE organization_memberships SET is_product=? WHERE org_id=? AND user_id=?",
        Number(change.product),
        orgId,
        memberId,
      );
    }
    for (const id of current) {
      if (!ids.has(id)) run(database, "DELETE FROM work_visibility WHERE org_id=? AND viewer_id=? AND subject_id=?", orgId, memberId, id);
    }
    for (const id of ids) {
      if (roleChanged || !current.includes(id))
        run(database, "INSERT INTO work_visibility(org_id,viewer_id,subject_id) VALUES(?,?,?)", orgId, memberId, id);
    }
    database.exec("COMMIT");
    return null;
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
  }
}

export function saveMyAssistants(user: User, payload: Record<string, unknown>): string | null {
  if (!user.orgId || payload.orgId !== user.orgId || payload.memberId !== undefined || payload.role !== undefined)
    return "请在当前组织维护自己的助理";
  return saveAssistants(user, user.orgId, user.id, payload.assistantIds, { kind: "self", previous: payload.previous });
}

export function setProductRole(
  user: User,
  orgId: string,
  memberId: string,
  role: unknown,
  assistants: unknown,
  previous?: unknown,
  previousProduct?: unknown,
): string | null {
  if (role !== "product" && role !== "member") return "请选择角色和助理";
  return saveAssistants(user, orgId, memberId, assistants, { kind: "managed", product: role === "product", previous, previousProduct });
}
