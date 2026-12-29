import type { UserRole } from "../../shared/types/domain";

/**
 * 任务「谁能动」的判据，**前后端共用**。
 *
 * 为什么是普通 `.ts` 而不是 `.server.ts`：页面要在渲染按钮之前算出「这个人能不能验收这条任务」，
 * 判据必须能进浏览器包。这里只有入参与返回、不碰数据库，所以是纯函数；服务端的
 * `tasks.server.ts` / `task-service.server.ts` 也 import 同一份，规则不会两边各写一遍而漂移。
 */

/** 能管理任务的角色：admin（全局）/ manager（组织管理者）。具体到某个组织管不管得着由 `assertOrgAccess` 判定 */
export function canManageRole(role: UserRole): boolean {
  return role === "admin" || role === "manager";
}

/** 验收判据要看的两个字段（都来自 `tasks` 行）：发布人 `created_by` 与负责人 `owner_id` */
export type ReviewTarget = { createdBy: string; ownerId: string | null };

export function canCommentTask(actor: { id: string; role: UserRole }, task: ReviewTarget): boolean {
  return canManageRole(actor.role) || task.createdBy === actor.id || task.ownerId === actor.id;
}

/**
 * 任务元信息编辑权（标题 / 说明 / 优先级 / 截止日期）：
 * - admin / manager：可以改，组织边界由 `assertOrgAccess` 另判；
 * - member：只可改自己发布的任务。产品员改派另按有效助理名单校验。
 */
export function canEditTask(actor: { id: string; role: UserRole }, task: { createdBy: string }): boolean {
  return canManageRole(actor.role) || task.createdBy === actor.id;
}

type Publisher = { id: string; role: UserRole; isProduct: boolean };

/** 仅在任经理或产品员可验收本人发布的任务。解除协作不会转移发布权。 */
export function canReviewTask(actor: Publisher, task: ReviewTarget): boolean {
  if (task.ownerId === actor.id) return false;
  return actor.role === "admin" || ((actor.role === "manager" || actor.isProduct) && task.createdBy === actor.id);
}

export function canReassignTask(
  actor: Publisher,
  task: ReviewTarget & { status: string; isPrivate: boolean; archivedAt: string | null },
  ids: readonly string[],
): boolean {
  if (task.archivedAt) return false;
  if (canManageRole(actor.role)) return !task.isPrivate || actor.role === "admin" || task.createdBy === actor.id;
  return (
    actor.isProduct &&
    task.createdBy === actor.id &&
    !task.isPrivate &&
    (task.status === "todo" || task.status === "in_progress") &&
    task.ownerId !== null &&
    ids.includes(task.ownerId) &&
    ids.length > 1
  );
}
