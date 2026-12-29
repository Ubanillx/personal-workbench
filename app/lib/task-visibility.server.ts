import type { UserRole } from "../../shared/types/domain";
import { assistantIds, EXCLUSIVE_ASSISTANTS_SQL } from "./product-role.server";

type Actor = { id: string; role: UserRole; orgId: string | null };
type Target = { createdBy: string; ownerId: string | null; isPrivate: boolean };

/** 单条资源调用方先校验组织边界；列表、通知与去重共享同一 SQL 判据。 */
export function canViewTask(task: Target, user: Actor): boolean {
  if (user.role === "admin") return true;
  if (task.createdBy === user.id || task.ownerId === user.id) return true;
  if (task.isPrivate) return false;
  return user.role === "manager" || (task.ownerId !== null && assistantIds(user, true).includes(task.ownerId));
}

export function taskVisibilityClauses(user: Actor): { clauses: string[]; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (user.role !== "admin") {
    if (user.orgId) {
      clauses.push("t.org_id=?");
      params.push(user.orgId);
    } else clauses.push("1=0");
    const conditions = ["t.created_by=?", "t.owner_id=?"];
    params.push(user.id, user.id);
    if (user.role === "manager") conditions.push("t.is_private=0");
    if (user.role === "member" && user.orgId) {
      conditions.push(`(t.is_private=0 AND t.owner_id IN (${EXCLUSIVE_ASSISTANTS_SQL}))`);
      params.push(user.orgId, user.id);
    }
    clauses.push(`(${conditions.join(" OR ")})`);
  }
  return { clauses, params };
}
