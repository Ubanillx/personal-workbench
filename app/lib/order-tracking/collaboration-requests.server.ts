import { randomUUID } from "node:crypto";
import { db, now, one, rows, run, type User } from "../db.server";
import { isLeadershipUser } from "./access.server";
import { grantOrderToUser } from "./grants.server";
import { notifyCollaborationDecision, notifyCollaborationJoined, notifyCollaborationRequest } from "./notify.server";
import { orderCollaborationSettings } from "./settings.server";

export type CollaborationRequestRow = {
  id: string;
  orderId: string;
  contract: string;
  factory: string;
  requesterId: string;
  requesterName: string;
  requesterOrgId: string;
  requesterOrgName: string;
  orderOrgId: string;
  orderOrgName: string;
  /** 订单第一个导入人（created_by）：只有此人（或 admin）可以审批 */
  orderTrackerId: string;
  orderTrackerName: string;
  status: "pending" | "approved" | "rejected";
  message: string;
  createdAt: string;
  decidedByName: string;
  decidedAt: string | null;
  decisionNote: string;
};

const REQUEST_SELECT = `SELECT r.id AS id, r.order_id AS orderId, o.customer_contract_no AS contract, o.factory AS factory,
  r.requester_id AS requesterId, u.name AS requesterName, r.requester_org_id AS requesterOrgId, ro.name AS requesterOrgName,
  o.org_id AS orderOrgId, oo.name AS orderOrgName, o.created_by AS orderTrackerId, ot.name AS orderTrackerName,
  r.status AS status, r.message AS message,
  r.created_at AS createdAt, d.name AS decidedByName, r.decided_at AS decidedAt, r.decision_note AS decisionNote
  FROM order_collaboration_requests r
  JOIN sales_orders o ON o.id = r.order_id
  JOIN users u ON u.id = r.requester_id
  LEFT JOIN users ot ON ot.id = o.created_by
  LEFT JOIN organizations ro ON ro.id = r.requester_org_id
  JOIN organizations oo ON oo.id = o.org_id
  LEFT JOIN users d ON d.id = r.decided_by`;

function toRow(row: Record<string, unknown>): CollaborationRequestRow {
  return {
    id: String(row.id),
    orderId: String(row.orderId),
    contract: String(row.contract),
    factory: String(row.factory ?? ""),
    requesterId: String(row.requesterId),
    requesterName: String(row.requesterName ?? ""),
    requesterOrgId: String(row.requesterOrgId ?? ""),
    requesterOrgName: String(row.requesterOrgName ?? ""),
    orderOrgId: String(row.orderOrgId),
    orderOrgName: String(row.orderOrgName ?? ""),
    orderTrackerId: String(row.orderTrackerId ?? ""),
    orderTrackerName: String(row.orderTrackerName ?? ""),
    status: row.status === "approved" || row.status === "rejected" ? row.status : "pending",
    message: String(row.message ?? ""),
    createdAt: String(row.createdAt),
    decidedByName: String(row.decidedByName ?? ""),
    decidedAt: row.decidedAt === null || row.decidedAt === undefined ? null : String(row.decidedAt),
    decisionNote: String(row.decisionNote ?? ""),
  };
}

function orgNameOf(orgId: string): string {
  return one<{ name: string }>(db(), "SELECT name FROM organizations WHERE id=?", orgId)?.name ?? "";
}

/**
 * 同一合同已被别人先导入：只记协作、不复制订单、不覆盖已有节点。
 * 审批人是订单的第一个导入人；管理员关闭「协作审核」后直接批准并授权。
 */
export function createCollaborationRequest(
  orderId: string,
  requester: User,
  requesterOrgId: string,
  message = "",
): { created: boolean; autoApproved: boolean } {
  const settings = orderCollaborationSettings();
  const database = db();
  const existing = one<{ id: string; status: string }>(
    database,
    "SELECT id, status FROM order_collaboration_requests WHERE order_id=? AND requester_id=? AND status IN ('pending','approved')",
    orderId,
    requester.id,
  );
  if (existing) {
    if (existing.status === "pending" && !settings.requireReview) {
      run(
        database,
        "UPDATE order_collaboration_requests SET status='approved', decided_by=NULL, decided_at=?, decision_note=? WHERE id=?",
        now(),
        "管理员已关闭协作审核，自动并入",
        existing.id,
      );
      grantOrderToUser(database, orderId, requester.id, requester.id, "collaboration");
      notifyCollaborationDecision(orderId, requester.id, requesterOrgId, true);
      return { created: false, autoApproved: true };
    }
    return { created: false, autoApproved: existing.status === "approved" };
  }

  const stamp = now();
  if (settings.requireReview) {
    run(
      database,
      `INSERT INTO order_collaboration_requests(id,order_id,requester_id,requester_org_id,status,message,created_at,decided_by,decided_at,decision_note)
       VALUES(?,?,?,?,'pending',?,?,NULL,NULL,'')`,
      randomUUID(),
      orderId,
      requester.id,
      requesterOrgId,
      message,
      stamp,
    );
    notifyCollaborationRequest(orderId, requester, orgNameOf(requesterOrgId));
    return { created: true, autoApproved: false };
  }

  run(
    database,
    `INSERT INTO order_collaboration_requests(id,order_id,requester_id,requester_org_id,status,message,created_at,decided_by,decided_at,decision_note)
     VALUES(?,?,?,?,'approved',?,?,NULL,?,?)`,
    randomUUID(),
    orderId,
    requester.id,
    requesterOrgId,
    message,
    stamp,
    stamp,
    "管理员已关闭协作审核，自动并入",
  );
  grantOrderToUser(database, orderId, requester.id, null, "collaboration");
  notifyCollaborationDecision(orderId, requester.id, requesterOrgId, true);
  notifyCollaborationJoined(orderId, requester, orgNameOf(requesterOrgId));
  return { created: true, autoApproved: true };
}

export function listCollaborationRequests(user: User): CollaborationRequestRow[] {
  if (user.role === "admin") {
    return rows<Record<string, unknown>>(db(), `${REQUEST_SELECT} ORDER BY r.created_at DESC LIMIT 100`).map(toRow);
  }
  if (user.role === "manager" && user.orgId) {
    return rows<Record<string, unknown>>(
      db(),
      `${REQUEST_SELECT} WHERE o.org_id=? OR r.requester_id=? OR o.created_by=? ORDER BY r.created_at DESC LIMIT 100`,
      user.orgId,
      user.id,
      user.id,
    ).map(toRow);
  }
  return rows<Record<string, unknown>>(
    db(),
    `${REQUEST_SELECT} WHERE r.requester_id=? OR o.created_by=? ORDER BY r.created_at DESC LIMIT 100`,
    user.id,
    user.id,
  ).map(toRow);
}

export function decideCollaborationRequest(
  user: User,
  requestId: string,
  approve: boolean,
  note = "",
): { ok: true } | { ok: false; message: string; status: number } {
  const request = one<Record<string, unknown>>(db(), `${REQUEST_SELECT} WHERE r.id=?`, requestId);
  if (!request) return { ok: false, message: "协作申请不存在", status: 404 };
  if (isLeadershipUser(user)) return { ok: false, message: "领导组只读", status: 403 };
  const row = toRow(request);
  const firstImporter = row.orderTrackerId === user.id;
  if (user.role !== "admin" && !firstImporter) {
    return { ok: false, message: "只有订单的第一个导入人可以审批", status: 403 };
  }
  if (row.status !== "pending") return { ok: false, message: "该申请已经处理过", status: 400 };

  const database = db();
  database.exec("SAVEPOINT collaboration_decide");
  try {
    run(
      database,
      "UPDATE order_collaboration_requests SET status=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?",
      approve ? "approved" : "rejected",
      user.id,
      now(),
      note,
      requestId,
    );
    if (approve) grantOrderToUser(database, row.orderId, row.requesterId, user.id, "collaboration");
    database.exec("RELEASE collaboration_decide");
    notifyCollaborationDecision(row.orderId, row.requesterId, row.requesterOrgId, approve);
    return { ok: true };
  } catch (error) {
    database.exec("ROLLBACK TO collaboration_decide; RELEASE collaboration_decide");
    throw error;
  }
}
