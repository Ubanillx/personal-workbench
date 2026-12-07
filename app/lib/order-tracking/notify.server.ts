import { db, one, rows, type User } from "../db.server";
import { createNotification } from "../notifications.server";

type OrderContext = { orderId: string; orgId: string; createdBy: string; contract: string; factory: string };

function orderContext(orderId: string): OrderContext | null {
  return one<OrderContext>(
    db(),
    `SELECT o.id AS orderId, o.org_id AS orgId, o.created_by AS createdBy,
            o.customer_contract_no AS contract, o.factory AS factory
       FROM sales_orders o WHERE o.id=?`,
    orderId,
  );
}

function managerIds(orgId: string | null): string[] {
  if (!orgId) return [];
  return rows<{ id: string }>(
    db(),
    `SELECT u.id AS id
       FROM organization_memberships m
       JOIN users u ON u.id = m.user_id
      WHERE m.org_id=? AND m.role='manager' AND m.ended_at IS NULL AND u.is_active=1`,
    orgId,
  ).map((row) => row.id);
}

function ownerRecipients(context: OrderContext): string[] {
  return [context.createdBy, ...managerIds(context.orgId)];
}

function send(recipientIds: string[], actor: User | null, orderId: string, eventType: string, title: string, message: string): void {
  const database = db();
  for (const recipientId of new Set(recipientIds.filter((id) => Boolean(id) && id !== actor?.id))) {
    createNotification(database, { recipientId, actorId: actor?.id ?? null, orderId, eventType, title, message });
  }
}

function orderLabel(context: OrderContext): string {
  return `${context.contract}${context.factory ? ` · ${context.factory}` : ""}`;
}

/** 跨组织节点指派：通知接收人、订单所属跟单员与管理者 */
export function notifyOrderAssigned(orderId: string, actor: User, assigneeId: string, assigneeName: string, nodeName: string): void {
  const context = orderContext(orderId);
  if (!context) return;
  send(
    [assigneeId, ...ownerRecipients(context)],
    actor,
    orderId,
    "order_collaboration_assigned",
    "协作节点已指派",
    `${orderLabel(context)} · ${nodeName} 已指派给 ${assigneeName}`,
  );
}

/** 跨组织成员更新节点：通知订单所属方与操作人所属部门管理者 */
export function notifyOrderUpdated(orderId: string, actor: User, nodeName: string, actionLabel: string): void {
  const context = orderContext(orderId);
  if (!context) return;
  if (actor.orgId === context.orgId) return;
  send(
    [...ownerRecipients(context), ...managerIds(actor.orgId)],
    actor,
    orderId,
    "order_collaboration_updated",
    "协作订单节点更新",
    `${orderLabel(context)} · ${nodeName} 已由 ${actor.name} ${actionLabel}`,
  );
}

/** 重复导入触发协作申请：只通知订单的第一个导入人（审批人） */
export function notifyCollaborationRequest(orderId: string, requester: User, requesterOrgName: string): void {
  const context = orderContext(orderId);
  if (!context) return;
  send(
    [context.createdBy],
    requester,
    orderId,
    "order_collaboration_request",
    "收到协作申请",
    `${requesterOrgName || requester.name} 申请并入订单 ${orderLabel(context)}`,
  );
}

/** 管理员关闭协作审核、后导入者自动并入时，知会订单第一个导入人 */
export function notifyCollaborationJoined(orderId: string, requester: User, requesterOrgName: string): void {
  const context = orderContext(orderId);
  if (!context) return;
  send(
    [context.createdBy],
    requester,
    orderId,
    "order_collaboration_updated",
    "协作已自动并入",
    `${requesterOrgName || requester.name} 已自动并入订单 ${orderLabel(context)}`,
  );
}

/** 协作申请审批结果：通知申请人与其部门管理者 */
export function notifyCollaborationDecision(orderId: string, requesterId: string, requesterOrgId: string, approve: boolean): void {
  const context = orderContext(orderId);
  if (!context) return;
  send(
    [requesterId, ...managerIds(requesterOrgId)],
    null,
    orderId,
    "order_collaboration_result",
    approve ? "协作申请已通过" : "协作申请被拒绝",
    `${orderLabel(context)} 的协作申请${approve ? "已通过，可查看整单进度" : "被拒绝"}`,
  );
}
