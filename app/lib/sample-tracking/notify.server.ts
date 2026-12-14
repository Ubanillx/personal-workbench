import { db, one, rows } from "../db.server";
import { createNotification } from "../notifications.server";

type LinkedOrder = { id: string; orgId: string; createdBy: string; contract: string; factory: string };

function sampleContext(sampleId: string): { itemNo: string; orgId: string } | null {
  return one<{ itemNo: string; orgId: string }>(
    db(),
    "SELECT item_no AS itemNo, org_id AS orgId FROM sample_products WHERE id=?",
    sampleId,
  );
}

function linkedOrders(sampleId: string): LinkedOrder[] {
  return rows<LinkedOrder>(
    db(),
    `SELECT o.id AS id, o.org_id AS orgId, o.created_by AS createdBy,
            o.customer_contract_no AS contract, o.factory AS factory
       FROM sample_order_links l JOIN sales_orders o ON o.id = l.order_id
      WHERE l.sample_id=?`,
    sampleId,
  );
}

function managerIds(orgId: string): string[] {
  return rows<{ id: string }>(
    db(),
    `SELECT u.id AS id
       FROM organization_memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id=? AND m.role='manager' AND m.ended_at IS NULL AND u.is_active=1`,
    orgId,
  ).map((row) => row.id);
}

/**
 * 产品部完成节点 → 逐张关联订单通知导入人（跟单员）与订单所属管理者。
 * 只在手工“完成”时调用；导入源表标记完成不触发，避免一次性刷出大量通知。
 */
export function notifySampleNodeDone(sampleId: string, nodeName: string, actorId: string, actorName: string): void {
  const context = sampleContext(sampleId);
  if (!context) return;
  const database = db();
  for (const order of linkedOrders(sampleId)) {
    const recipients = new Set<string>([order.createdBy, ...managerIds(order.orgId)]);
    recipients.delete(actorId);
    for (const recipientId of recipients) {
      if (!recipientId) continue;
      createNotification(database, {
        recipientId,
        actorId,
        orderId: order.id,
        eventType: "sample_node_done",
        title: "产品部样品步骤完成",
        message: `货号 ${context.itemNo} · ${order.contract}${order.factory ? ` · ${order.factory}` : ""} · ${nodeName} 已由${actorName}完成，跟单可继续推进`,
      });
    }
  }
}
