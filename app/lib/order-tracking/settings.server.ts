import { db, now, one, rows, run, type User } from "../db.server";
import { grantOrderToUser } from "./grants.server";
import { notifyCollaborationDecision } from "./notify.server";

export type OrderCollaborationSettings = {
  /** 开启：后导入者需第一个导入人审批；关闭：自动并入 */
  requireReview: boolean;
  /** 开启：跨部门指派只能选对方接收人名单；关闭：可选对方任意启用成员 */
  receiverMode: boolean;
};

export type OrderCollaborationSettingsView = OrderCollaborationSettings & {
  updatedAt: string;
  updatedByName: string;
};

const DEFAULT_SETTINGS: OrderCollaborationSettings = { requireReview: true, receiverMode: true };

export function orderCollaborationSettings(): OrderCollaborationSettings {
  const row = one<{ requireReview: number; receiverMode: number }>(
    db(),
    "SELECT require_review AS requireReview, receiver_mode AS receiverMode FROM order_collaboration_settings WHERE id=1",
  );
  if (!row) return DEFAULT_SETTINGS;
  return { requireReview: Number(row.requireReview) === 1, receiverMode: Number(row.receiverMode) === 1 };
}

export function orderCollaborationSettingsView(): OrderCollaborationSettingsView {
  const row = one<Record<string, unknown>>(
    db(),
    `SELECT s.require_review AS requireReview, s.receiver_mode AS receiverMode,
            s.updated_at AS updatedAt, u.name AS updatedByName
       FROM order_collaboration_settings s LEFT JOIN users u ON u.id = s.updated_by
      WHERE s.id=1`,
  );
  if (!row) return { ...DEFAULT_SETTINGS, updatedAt: "", updatedByName: "" };
  return {
    requireReview: Number(row.requireReview) === 1,
    receiverMode: Number(row.receiverMode) === 1,
    updatedAt: String(row.updatedAt ?? ""),
    updatedByName: String(row.updatedByName ?? ""),
  };
}

/**
 * 仅管理员可改。关闭协作审核时，把还在 pending 的申请一并自动批准并授权，
 * 这样开关立即生效，不必逐条去点「批准并入」。
 */
export function updateOrderCollaborationSettings(
  user: User,
  input: OrderCollaborationSettings,
): { ok: true } | { ok: false; message: string; status: number } {
  if (user.role !== "admin") return { ok: false, message: "只有全局管理员可以调整跟单协作设置", status: 403 };
  const database = db();
  const stamp = now();
  database.exec("SAVEPOINT collaboration_settings");
  const approved: Array<{ orderId: string; requesterId: string; requesterOrgId: string }> = [];
  try {
    run(
      database,
      `INSERT INTO order_collaboration_settings(id, require_review, receiver_mode, updated_by, updated_at)
       VALUES(1,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET require_review=excluded.require_review, receiver_mode=excluded.receiver_mode,
         updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
      input.requireReview ? 1 : 0,
      input.receiverMode ? 1 : 0,
      user.id,
      stamp,
    );
    if (!input.requireReview) {
      const pending = rows<Record<string, unknown>>(
        database,
        "SELECT id, order_id AS orderId, requester_id AS requesterId, requester_org_id AS requesterOrgId FROM order_collaboration_requests WHERE status='pending'",
      );
      for (const request of pending) {
        run(
          database,
          "UPDATE order_collaboration_requests SET status='approved', decided_by=?, decided_at=?, decision_note=? WHERE id=?",
          user.id,
          stamp,
          "管理员关闭协作审核，自动并入",
          String(request.id),
        );
        const orderId = String(request.orderId);
        const requesterId = String(request.requesterId);
        grantOrderToUser(database, orderId, requesterId, user.id, "collaboration");
        approved.push({ orderId, requesterId, requesterOrgId: String(request.requesterOrgId) });
      }
    }
    database.exec("RELEASE collaboration_settings");
  } catch (error) {
    database.exec("ROLLBACK TO collaboration_settings; RELEASE collaboration_settings");
    throw error;
  }
  for (const item of approved) notifyCollaborationDecision(item.orderId, item.requesterId, item.requesterOrgId, true);
  return { ok: true };
}
