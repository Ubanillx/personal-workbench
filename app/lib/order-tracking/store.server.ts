import { randomUUID } from "node:crypto";
import dayjs from "dayjs";
import { db, now, one, rows, run, type Db, type User } from "../db.server";
import type { Paged, Paging } from "../paging";
import { isLeadershipUser, orderVisibilityClause, organizationKind } from "./access.server";
import { isProductNode, orderNodeDefinition } from "./catalog";
import {
  activeGrant,
  collaboratingOrderIds,
  grantOrderIdsForOrg,
  grantOrderIdsForUser,
  grantsForOrder,
  grantOrderToUser,
  orgManagerNames,
  revokeEmptyNodeGrants,
} from "./grants.server";
import { notifyOrderAssigned, notifyOrderUpdated } from "./notify.server";
import { activeOrgMembers, crossOrgMembers, crossOrgReceiverOptions, isActiveReceiver, orgReceiverOptions } from "./receivers.server";
import { recomputeOrderDueDates } from "./rule-store.server";
import { orderCollaborationSettings } from "./settings.server";

/* ------------------------------------------------------------------ 类型 */

export type OrderNodeRow = {
  id: string;
  code: string;
  name: string;
  seq: number;
  department: "sales" | "product";
  status: "pending" | "in_progress" | "done" | "skipped";
  isMounted: boolean;
  assigneeId: string | null;
  assigneeName: string;
  assigneeOrgId: string | null;
  dueDate: string | null;
  completedAt: string | null;
  completedByName: string;
  remark: string;
  sourceKind: string;
  /** 前置节点未完成（串行节点不显示为滞后） */
  blocked: boolean;
  blockedBy: Array<{ code: string; name: string; status: string; assigneeName: string; dueDate: string | null }>;
  /** 已过截止日的天数（未完成且未阻塞时才有值） */
  overdueDays: number;
};

export type OrderRow = {
  id: string;
  orgId: string;
  orgName: string;
  /** 跟单员 = 导入人（created_by）；与销售员是两个角色 */
  createdBy: string;
  trackerName: string;
  contract: string;
  poNo: string;
  salespersonId: string | null;
  salespersonName: string;
  customerName: string;
  itemNo: string;
  paymentTerms: string;
  factory: string;
  factoryContractNo: string;
  factoryDue: string | null;
  customerEtd: string | null;
  specialOps: string;
  progressPercent: number;
  sourceRow: number | null;
  createdAt: string;
  updatedAt: string;
  /** 跨组织协作订单：付款方式 / 特殊操作对当前账号隐藏 */
  crossOrg: boolean;
  /** 该订单存在跨组织协作授权 */
  collaborating: boolean;
  access: {
    /** 可操作任意节点（订单所属跟单员/管理者、被授权的协作成员、admin） */
    canEditNodes: boolean;
    /** 可改派节点 */
    canAssign: boolean;
    /** 协作部门管理者可在本部门接收人名单内改派 */
    canReassignDept: boolean;
    /** 领导组：全局只读 */
    readOnly: boolean;
    /** 销售员视角：可见整单进度，但没有节点操作权（除非同时是跟单员/管理者/协作成员） */
    salespersonView: boolean;
  };
  nodes: OrderNodeRow[];
};

export type OrderFilters = {
  q?: string | undefined;
  customer?: string | undefined;
  factory?: string | undefined;
  salespersonId?: string | undefined;
  /** 跟单员 = 导入人（created_by） */
  trackerId?: string | undefined;
  /** 组织（领导组 / 管理员跨组织筛选） */
  orgId?: string | undefined;
  month?: string | undefined;
  /** 单订单详情：只查这一单，不再全量 listOrders 后 filter */
  orderId?: string | undefined;
};

export type OrderResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string; status: number };

export const orderOk = <T>(data: T): OrderResult<T> => ({ ok: true, data });
export const orderFail = (code: string, message: string, status: number): OrderResult<never> => ({ ok: false, code, message, status });

/* ------------------------------------------------------------------ 可见范围 */

/**
 * 与现有权限口径一致：先按组织切，再按角色切。
 * - admin：全部（可按组织筛选）；
 * - 领导组：全部组织只读（写操作另由 isLeadershipUser 拦截）；
 * - manager：本组织全部 + 本组织成员被跨组织授权的订单（产品部门管理者）；
 * - member：本人导入的订单、指派给自己的节点、或跨组织授权给自己的订单。
 * 销售员只是源表里的上级信息，不授予任何可见性。
 * 跨组织仍默认 404，只有 order_access_grants 的有效授权才放行。
 */
export function orderScope(user: User, alias = "o"): { clause: string; params: unknown[] } {
  return orderVisibilityClause(user, alias);
}

export function isSameOrg(user: User, orgId: string): boolean {
  return user.role === "admin" || user.orgId === orgId;
}

/* ------------------------------------------------------------------ 查询 */

const ORDER_COLUMNS = `o.id AS id, o.org_id AS orgId, org.name AS orgName, o.created_by AS createdBy, t.name AS trackerName,
  o.customer_contract_no AS contract, o.po_no AS poNo, o.item_no AS itemNo,
  o.salesperson_id AS salespersonId, o.salesperson_name AS salespersonName, o.customer_name AS customerName,
  o.payment_terms AS paymentTerms, o.factory AS factory, o.factory_contract_no AS factoryContractNo,
  o.factory_contract_due AS factoryDue, o.customer_contract_etd AS customerEtd, o.special_ops AS specialOps,
  o.progress_percent AS progressPercent, o.source_row AS sourceRow, o.created_at AS createdAt, o.updated_at AS updatedAt`;

function filterClause(filters: OrderFilters): { clause: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.q) {
    clauses.push(
      "(o.customer_contract_no LIKE ? OR o.factory_contract_no LIKE ? OR o.po_no LIKE ? OR o.customer_name LIKE ? OR o.item_no LIKE ?)",
    );
    const like = `%${filters.q}%`;
    params.push(like, like, like, like, like);
  }
  if (filters.customer) {
    clauses.push("o.customer_name=?");
    params.push(filters.customer);
  }
  if (filters.factory) {
    clauses.push("o.factory=?");
    params.push(filters.factory);
  }
  if (filters.salespersonId) {
    clauses.push("o.salesperson_id=?");
    params.push(filters.salespersonId);
  }
  if (filters.trackerId) {
    clauses.push("o.created_by=?");
    params.push(filters.trackerId);
  }
  if (filters.orgId) {
    clauses.push("o.org_id=?");
    params.push(filters.orgId);
  }
  if (filters.month && /^\d{4}-\d{2}$/u.test(filters.month)) {
    clauses.push("substr(o.factory_contract_due, 1, 7)=?");
    params.push(filters.month);
  }
  if (filters.orderId) {
    clauses.push("o.id=?");
    params.push(filters.orderId);
  }
  return { clause: clauses.length ? clauses.map((item) => `(${item})`).join(" AND ") : "1=1", params };
}

function loadNodes(orderIds: string[]): Map<string, OrderNodeRow[]> {
  const grouped = new Map<string, OrderNodeRow[]>();
  if (!orderIds.length) return grouped;
  const database = db();
  for (let start = 0; start < orderIds.length; start += 400) {
    const chunk = orderIds.slice(start, start + 400);
    const found = rows<Record<string, unknown>>(
      database,
      `SELECT n.id AS id, n.order_id AS orderId, n.node_code AS code, n.node_name AS name, n.seq, n.department, n.status,
              n.is_mounted AS isMounted, n.assignee_id AS assigneeId, n.assignee_name AS assigneeName,
              a.org_id AS assigneeOrgId, n.due_date AS dueDate,
              n.completed_at AS completedAt, n.completed_by_name AS completedByName, n.remark, n.source_kind AS sourceKind
         FROM order_nodes n LEFT JOIN users a ON a.id = n.assignee_id
        WHERE n.order_id IN (${chunk.map(() => "?").join(",")}) ORDER BY n.order_id, n.seq`,
      ...chunk,
    );
    for (const row of found) {
      const orderId = String(row.orderId);
      const list = grouped.get(orderId) ?? [];
      list.push({
        id: String(row.id),
        code: String(row.code),
        name: String(row.name),
        seq: Number(row.seq),
        department: String(row.department) === "product" ? "product" : "sales",
        status: String(row.status) as OrderNodeRow["status"],
        isMounted: Number(row.isMounted) === 1,
        assigneeId: row.assigneeId === null || row.assigneeId === undefined ? null : String(row.assigneeId),
        assigneeName: String(row.assigneeName ?? ""),
        assigneeOrgId: row.assigneeOrgId === null || row.assigneeOrgId === undefined ? null : String(row.assigneeOrgId),
        dueDate: row.dueDate === null || row.dueDate === undefined ? null : String(row.dueDate),
        completedAt: row.completedAt === null || row.completedAt === undefined ? null : String(row.completedAt),
        completedByName: String(row.completedByName ?? ""),
        remark: String(row.remark ?? ""),
        sourceKind: String(row.sourceKind ?? "mark"),
        // 阻塞与逾期由 buildDerivedNodes 统一补齐
        blocked: false,
        blockedBy: [],
        overdueDays: 0,
      });
      grouped.set(orderId, list);
    }
  }
  return grouped;
}

/** 由节点自身与同订单的其他节点推出「串行阻塞」与「逾期天数」 */
function buildDerivedNodes(nodes: OrderNodeRow[]): OrderNodeRow[] {
  const byCode = new Map(nodes.map((node) => [node.code, node]));
  const today = dayjs().format("YYYY-MM-DD");
  return nodes.map((node) => {
    const definition = orderNodeDefinition(node.code);
    const blockedBy = (definition?.dependencies ?? [])
      .map((code) => byCode.get(code))
      .filter(
        (dependency): dependency is OrderNodeRow =>
          dependency !== undefined && dependency.status !== "done" && dependency.status !== "skipped",
      )
      .map((dependency) => ({
        code: dependency.code,
        name: dependency.name,
        status: dependency.status,
        assigneeName: dependency.assigneeName,
        dueDate: dependency.dueDate,
      }));
    const blocked = blockedBy.length > 0 && node.status !== "done" && node.status !== "skipped";
    const overdueDays =
      !blocked && node.status !== "done" && node.status !== "skipped" && node.dueDate && node.dueDate < today
        ? dayjs(today).diff(dayjs(node.dueDate), "day")
        : 0;
    return { ...node, blocked, blockedBy, overdueDays };
  });
}

/** 订单列表的排序：工厂交期空值最后，其次合同号、工厂（与原有摘要顺序一致） */
const ORDER_LIST_ORDER = `ORDER BY o.factory_contract_due IS NULL, o.factory_contract_due, o.customer_contract_no, o.factory`;
const ORDER_LIST_FROM = `FROM sales_orders o
       LEFT JOIN users t ON t.id = o.created_by
       JOIN organizations org ON org.id = o.org_id`;

/** 摘要表只需要的节点字段：详情 / 看板 / 卡点仍用完整 OrderNodeRow */
export type OrderNodeSummary = Pick<
  OrderNodeRow,
  "code" | "department" | "status" | "dueDate" | "overdueDays" | "blocked" | "remark" | "completedAt" | "completedByName"
>;
export type OrderSummaryRow = Omit<OrderRow, "nodes"> & { nodes: OrderNodeSummary[] };

function mapOrderRows(found: Record<string, unknown>[], user: User): OrderRow[] {
  const leadership = isLeadershipUser(user);
  const grantSelf = user.role === "admin" ? new Set<string>() : grantOrderIdsForUser(user.id);
  const grantOrg = user.role === "manager" && user.orgId ? grantOrderIdsForOrg(user.orgId) : new Set<string>();
  const collaborating = collaboratingOrderIds(found.map((row) => String(row.id)));
  return found.map((row) => {
    const id = String(row.id);
    const orgId = String(row.orgId);
    const createdBy = String(row.createdBy);
    const owner = orgId === user.orgId;
    const ownerManager = user.role === "manager" && owner;
    const ownerTracker = createdBy === user.id;
    const granted = grantSelf.has(id);
    const crossOrg = user.role !== "admin" && !leadership && !owner;
    return {
      id,
      orgId,
      orgName: String(row.orgName ?? ""),
      createdBy,
      trackerName: String(row.trackerName ?? ""),
      contract: String(row.contract),
      poNo: String(row.poNo ?? ""),
      salespersonId: row.salespersonId === null || row.salespersonId === undefined ? null : String(row.salespersonId),
      salespersonName: String(row.salespersonName ?? ""),
      customerName: String(row.customerName ?? ""),
      itemNo: String(row.itemNo ?? ""),
      // 跨组织协作方看不到付款方式与特殊操作
      paymentTerms: crossOrg ? "" : String(row.paymentTerms ?? ""),
      factory: String(row.factory ?? ""),
      factoryContractNo: String(row.factoryContractNo ?? ""),
      factoryDue: row.factoryDue === null || row.factoryDue === undefined ? null : String(row.factoryDue),
      customerEtd: row.customerEtd === null || row.customerEtd === undefined ? null : String(row.customerEtd),
      specialOps: crossOrg ? "" : String(row.specialOps ?? ""),
      progressPercent: Number(row.progressPercent ?? 0),
      sourceRow: row.sourceRow === null || row.sourceRow === undefined ? null : Number(row.sourceRow),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
      crossOrg,
      collaborating: collaborating.has(id),
      access: {
        canEditNodes: !leadership && (user.role === "admin" || (owner && (ownerManager || ownerTracker)) || granted),
        canAssign: !leadership && (user.role === "admin" || (owner && (ownerManager || ownerTracker))),
        canReassignDept: !leadership && user.role === "manager" && !owner && grantOrg.has(id),
        readOnly: leadership,
        salespersonView:
          !leadership && user.role !== "admin" && String(row.salespersonId ?? "") === user.id && !ownerManager && !ownerTracker && !granted,
      },
      nodes: [],
    };
  });
}

function attachNodes(orders: OrderRow[]): OrderRow[] {
  const nodes = loadNodes(orders.map((order) => order.id));
  for (const order of orders) order.nodes = buildDerivedNodes(nodes.get(order.id) ?? []);
  return orders;
}

export function listOrders(user: User, filters: OrderFilters = {}): OrderRow[] {
  const scope = orderScope(user);
  const filter = filterClause(filters);
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT ${ORDER_COLUMNS} ${ORDER_LIST_FROM} WHERE ${scope.clause} AND ${filter.clause} ${ORDER_LIST_ORDER}`,
    ...scope.params,
    ...filter.params,
  );
  return attachNodes(mapOrderRows(found, user));
}

/**
 * 摘要列表的一页：只查当前页订单，只为这一页加载节点。
 * 打开详情时仍走 getOrder（单订单），不再把整张订单表重新传一遍。
 */
export function ordersPage(user: User, filters: OrderFilters, paging: Paging): Paged<OrderRow> {
  const database = db();
  const scope = orderScope(user);
  const filter = filterClause(filters);
  const total = Number(
    one<{ n: number }>(
      database,
      `SELECT COUNT(*) AS n FROM sales_orders o WHERE ${scope.clause} AND ${filter.clause}`,
      ...scope.params,
      ...filter.params,
    )?.n ?? 0,
  );
  const pages = Math.max(1, Math.ceil(total / paging.size));
  const page = Math.min(Math.max(1, paging.page), pages);
  const offset = (page - 1) * paging.size;
  const found =
    total === 0
      ? []
      : rows<Record<string, unknown>>(
          database,
          `SELECT ${ORDER_COLUMNS} ${ORDER_LIST_FROM} WHERE ${scope.clause} AND ${filter.clause} ${ORDER_LIST_ORDER} LIMIT ? OFFSET ?`,
          ...scope.params,
          ...filter.params,
          paging.size,
          offset,
        );
  return {
    rows: attachNodes(mapOrderRows(found, user)),
    total,
    page,
    size: paging.size,
    sort: { key: "factoryDue", direction: "asc" },
  };
}

export function orderProgressPage(user: User, filters: OrderFilters, paging: Paging) {
  const page = ordersPage(user, filters, paging);
  const summaries = page.rows.map((order) => {
    const applicable = order.nodes.filter((node) => node.department === "sales" && node.isMounted && node.status !== "skipped");
    const pending = applicable.filter((node) => node.status !== "done");
    const next = pending
      .filter((node) => !node.blocked)
      .toSorted((left, right) => (left.dueDate ?? "9999-12-31").localeCompare(right.dueDate ?? "9999-12-31") || left.seq - right.seq)[0];
    return {
      id: order.id,
      contract: order.contract,
      poNo: order.poNo,
      customerName: order.customerName,
      factory: order.factory,
      itemNo: order.itemNo,
      trackerName: order.trackerName,
      factoryDue: order.factoryDue,
      customerEtd: order.customerEtd,
      progressPercent: order.progressPercent,
      applicable: applicable.length,
      done: applicable.length - pending.length,
      overdue: pending.filter((node) => node.overdueDays > 0).length,
      blocked: pending.filter((node) => node.blocked).length,
      next: next ? { name: next.name, assignee: next.assigneeName, dueDate: next.dueDate } : null,
    };
  });
  return { ...page, rows: summaries };
}

/** 摘要行：去掉详情/看板才需要的节点字段，减少列表 JSON 体积 */
export function toSummaryRow(order: OrderRow): OrderSummaryRow {
  return {
    ...order,
    nodes: order.nodes.map((node) => ({
      code: node.code,
      department: node.department,
      status: node.status,
      dueDate: node.dueDate,
      overdueDays: node.overdueDays,
      blocked: node.blocked,
      remark: node.remark,
      completedAt: node.completedAt,
      completedByName: node.completedByName,
    })),
  };
}

export type OrderEventRow = {
  id: string;
  action: string;
  nodeCode: string;
  nodeName: string;
  fromStatus: string | null;
  toStatus: string;
  actorName: string;
  detail: string;
  createdAt: string;
};

export type OrderMember = {
  id: string;
  name: string;
  orgName: string;
  role: "owner_tracker" | "owner_manager" | "collaborator_manager" | "receiver";
  source?: string;
};

export type OrderAssigneeOption = { id: string; name: string; orgId: string; orgName: string; label: string };

export function getOrder(
  user: User,
  orderId: string,
): { order: OrderRow; events: OrderEventRow[]; members: OrderMember[]; assigneeOptions: OrderAssigneeOption[] } | null {
  // 详情只查这一单（含节点），不再全量 listOrders 后 filter
  const order = listOrders(user, { orderId })[0];
  if (!order) return null;
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT e.id AS id, e.action AS action, e.node_code AS nodeCode, n.node_name AS nodeName,
            e.from_status AS fromStatus, e.to_status AS toStatus, e.actor_name AS actorName,
            e.detail AS detail, e.created_at AS createdAt
       FROM order_node_events e LEFT JOIN order_nodes n ON n.id = e.node_id
      WHERE e.order_id=? ORDER BY e.created_at DESC LIMIT 80`,
    orderId,
  );
  return {
    order,
    events: found.map((row) => ({
      id: String(row.id),
      action: String(row.action),
      nodeCode: String(row.nodeCode),
      nodeName: String(row.nodeName ?? row.nodeCode),
      fromStatus: row.fromStatus === null || row.fromStatus === undefined ? null : String(row.fromStatus),
      toStatus: String(row.toStatus),
      actorName: String(row.actorName ?? ""),
      detail: String(row.detail ?? ""),
      createdAt: String(row.createdAt),
    })),
    members: orderMembers(order),
    assigneeOptions: assigneeOptionsForOrder(user, order),
  };
}

function orderMembers(order: OrderRow): OrderMember[] {
  const database = db();
  const orgName = one<{ name: string }>(database, "SELECT name FROM organizations WHERE id=?", order.orgId)?.name ?? "";
  const members: OrderMember[] = [];
  const seen = new Set<string>();
  const push = (member: OrderMember): void => {
    const key = `${member.role}:${member.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    members.push(member);
  };
  push({ id: order.createdBy, name: order.trackerName || order.createdBy, orgName, role: "owner_tracker" });
  for (const name of orgManagerNames(order.orgId)) {
    push({ id: `manager:${order.orgId}:${name}`, name, orgName, role: "owner_manager" });
  }
  const grants = grantsForOrder(order.id);
  const collaboratorOrgs = new Map<string, string>();
  for (const grant of grants) {
    if (grant.userOrgId) collaboratorOrgs.set(grant.userOrgId, grant.userOrgName);
    push({
      id: grant.userId,
      name: grant.userName,
      orgName: grant.userOrgName,
      role: "receiver",
      source: grant.source,
    });
  }
  for (const [orgId, name] of collaboratorOrgs) {
    for (const managerName of orgManagerNames(orgId)) {
      push({ id: `manager:${orgId}:${managerName}`, name: managerName, orgName: name, role: "collaborator_manager" });
    }
  }
  return members;
}

/** 订单可改派的责任人：本组织成员 + 其他部门维护的协作接收人；产品管理者只能选本部门接收人 */
export function assigneeOptionsForOrder(user: User, order: OrderRow): OrderAssigneeOption[] {
  if (order.access.readOnly) return [];
  const database = db();
  const options: OrderAssigneeOption[] = [];
  const push = (row: Record<string, unknown>): void => {
    const orgName = String(row.orgName ?? "");
    const name = String(row.name ?? "");
    options.push({
      id: String(row.id),
      name,
      orgId: String(row.orgId ?? ""),
      orgName,
      label: orgName ? `${orgName} · ${name}` : name,
    });
  };
  const { receiverMode } = orderCollaborationSettings();
  if (order.access.canReassignDept && user.orgId) {
    const members = receiverMode ? orgReceiverOptions(user.orgId) : activeOrgMembers(user.orgId);
    for (const member of members) push({ ...member });
    return options;
  }
  if (!order.access.canAssign) return [];
  if (user.role === "admin") {
    for (const row of rows<Record<string, unknown>>(
      database,
      `SELECT u.id AS id, u.name AS name, u.org_id AS orgId, o.name AS orgName
         FROM users u LEFT JOIN organizations o ON o.id = u.org_id
        WHERE u.is_active=1 ORDER BY o.name, u.name`,
    ))
      push(row);
  } else if (user.orgId) {
    for (const row of rows<Record<string, unknown>>(
      database,
      `SELECT u.id AS id, u.name AS name, u.org_id AS orgId, o.name AS orgName
         FROM users u JOIN organizations o ON o.id = u.org_id
        WHERE u.is_active=1 AND u.org_id=? ORDER BY u.name`,
      user.orgId,
    ))
      push(row);
  }
  if (user.role !== "admin" && order.orgId === user.orgId) {
    const others = receiverMode ? crossOrgReceiverOptions(order.orgId) : crossOrgMembers(order.orgId);
    for (const member of others) push({ ...member });
  }
  return options;
}

export type ActionableOrderNode = {
  nodeId: string;
  orderId: string;
  contract: string;
  factory: string;
  customerName: string;
  nodeCode: string;
  nodeName: string;
  assigneeId: string | null;
  assigneeName: string;
  dueDate: string | null;
  blocked: boolean;
  overdueDays: number;
  progressPercent: number;
  canEdit: boolean;
};

/**
 * 「任务进展」里的跟单节点待办：只取未完成、已挂载的销售节点。
 * 与 `listOrders` 共用可见范围；成员只看指派给自己的（含本单销售员但尚未指派责任人的），
 * 负责人看自己与下属，管理员看全部。串行节点保留在列表里但标记「待前置」。
 */
export function actionableOrderNodes(user: User, limit = 20): ActionableOrderNode[] {
  const scope = orderScope(user);
  const clauses = [scope.clause, "n.department='sales'", "n.is_mounted=1", "n.status NOT IN ('done','skipped')"];
  const params: unknown[] = [...scope.params];
  if (user.role === "member") {
    clauses.push(
      "(n.assignee_id=? OR (n.assignee_id IS NULL AND o.created_by=?) OR EXISTS (SELECT 1 FROM order_access_grants g WHERE g.order_id=o.id AND g.user_id=? AND g.revoked_at IS NULL))",
    );
    params.push(user.id, user.id, user.id);
  } else if (user.role === "manager" && user.orgId) {
    clauses.push(
      "(o.org_id=? OR n.assignee_id=? OR EXISTS (SELECT 1 FROM order_access_grants g WHERE g.order_id=o.id AND g.user_id=? AND g.revoked_at IS NULL))",
    );
    params.push(user.orgId, user.id, user.id);
  }
  const today = dayjs().format("YYYY-MM-DD");
  return rows<Record<string, unknown>>(
    db(),
    `SELECT n.id AS nodeId, n.order_id AS orderId, o.customer_contract_no AS contract, o.factory AS factory,
            o.customer_name AS customerName, n.node_code AS nodeCode, n.node_name AS nodeName,
            n.assignee_id AS assigneeId, n.assignee_name AS assigneeName, n.due_date AS dueDate,
             m.status AS dependencyStatus, o.progress_percent AS progressPercent
       FROM order_nodes n
       JOIN sales_orders o ON o.id = n.order_id
       LEFT JOIN order_nodes m ON m.order_id = n.order_id AND m.node_code = 'marking_material'
      WHERE ${clauses.map((item) => `(${item})`).join(" AND ")}
      ORDER BY (n.due_date IS NULL), n.due_date, o.customer_contract_no
      LIMIT ?`,
    ...params,
    limit,
  ).map((row) => {
    const blocked = String(row.nodeCode) === "dispatch_shipping" && row.dependencyStatus !== "done" && row.dependencyStatus !== "skipped";
    const dueDate = row.dueDate === null || row.dueDate === undefined ? null : String(row.dueDate);
    return {
      nodeId: String(row.nodeId),
      orderId: String(row.orderId),
      contract: String(row.contract),
      factory: String(row.factory ?? ""),
      customerName: String(row.customerName ?? ""),
      nodeCode: String(row.nodeCode),
      nodeName: String(row.nodeName),
      assigneeId: row.assigneeId === null || row.assigneeId === undefined ? null : String(row.assigneeId),
      assigneeName: String(row.assigneeName ?? ""),
      dueDate,
      blocked,
      overdueDays: !blocked && dueDate && dueDate < today ? dayjs(today).diff(dayjs(dueDate), "day") : 0,
      progressPercent: Number(row.progressPercent),
      canEdit: !isLeadershipUser(user),
    };
  });
}

/** 筛选下拉的候选值：只统计当前账号可见的订单 */
export function facetsFromOrders(orders: OrderRow[]): {
  customers: string[];
  factories: string[];
  salespeople: Array<{ id: string; name: string }>;
  trackers: Array<{ id: string; name: string }>;
  orgs: Array<{ id: string; name: string }>;
} {
  const customers = [...new Set(orders.map((order) => order.customerName).filter(Boolean))].toSorted((a, b) =>
    a.localeCompare(b, "zh-Hans-CN"),
  );
  const factories = [...new Set(orders.map((order) => order.factory).filter(Boolean))].toSorted((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  const people = new Map<string, string>();
  const trackers = new Map<string, string>();
  const orgs = new Map<string, string>();
  for (const order of orders) {
    if (order.salespersonId) people.set(order.salespersonId, order.salespersonName || order.salespersonId);
    trackers.set(order.createdBy, order.trackerName || order.createdBy);
    if (order.orgId) orgs.set(order.orgId, order.orgName || order.orgId);
  }
  return {
    customers,
    factories,
    salespeople: [...people].map(([id, name]) => ({ id, name })),
    trackers: [...trackers].map(([id, name]) => ({ id, name })),
    orgs: [...orgs].map(([id, name]) => ({ id, name })),
  };
}

/**
 * 筛选下拉的候选值：只查订单头（客户 / 工厂 / 销售员 / 跟单员 / 组织），
 * 不再为了算 facets 把全部节点也加载出来。
 */
export function orderFacetsFor(user: User, filters: OrderFilters = {}): ReturnType<typeof facetsFromOrders> {
  const scope = orderScope(user);
  const filter = filterClause(filters);
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT o.customer_name AS customerName, o.factory AS factory, o.salesperson_id AS salespersonId,
            o.salesperson_name AS salespersonName, o.created_by AS createdBy, t.name AS trackerName,
            o.org_id AS orgId, org.name AS orgName
       ${ORDER_LIST_FROM}
      WHERE ${scope.clause} AND ${filter.clause}`,
    ...scope.params,
    ...filter.params,
  );
  const customers = [...new Set(found.map((row) => String(row.customerName ?? "")).filter(Boolean))].toSorted((a, b) =>
    a.localeCompare(b, "zh-Hans-CN"),
  );
  const factories = [...new Set(found.map((row) => String(row.factory ?? "")).filter(Boolean))].toSorted((a, b) =>
    a.localeCompare(b, "zh-Hans-CN"),
  );
  const people = new Map<string, string>();
  const trackers = new Map<string, string>();
  const orgs = new Map<string, string>();
  for (const row of found) {
    const salespersonId = row.salespersonId === null || row.salespersonId === undefined ? "" : String(row.salespersonId);
    if (salespersonId) people.set(salespersonId, String(row.salespersonName ?? "") || salespersonId);
    const createdBy = String(row.createdBy ?? "");
    if (createdBy) trackers.set(createdBy, String(row.trackerName ?? "") || createdBy);
    const orgId = String(row.orgId ?? "");
    if (orgId) orgs.set(orgId, String(row.orgName ?? "") || orgId);
  }
  return {
    customers,
    factories,
    salespeople: [...people].map(([id, name]) => ({ id, name })),
    trackers: [...trackers].map(([id, name]) => ({ id, name })),
    orgs: [...orgs].map(([id, name]) => ({ id, name })),
  };
}

export function orderFacets(user: User): ReturnType<typeof facetsFromOrders> {
  return orderFacetsFor(user);
}

/* ------------------------------------------------------------------ 节点回写 */

function recomputeProgress(database: Db, orderId: string): number {
  const stats = one<{ applicable: number; done: number }>(
    database,
    `SELECT SUM(CASE WHEN status<>'skipped' THEN 1 ELSE 0 END) AS applicable,
            SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done
       FROM order_nodes WHERE order_id=? AND department='sales' AND is_mounted=1`,
    orderId,
  );
  const applicable = Number(stats?.applicable ?? 0);
  const done = Number(stats?.done ?? 0);
  // 该做的都做完（含「全部节点都不适用」）= 100%
  const percent = applicable ? Math.round((done * 100) / applicable) : 100;
  run(database, "UPDATE sales_orders SET progress_percent=?, updated_at=? WHERE id=?", percent, now(), orderId);
  return percent;
}

export type NodeUpdateInput = {
  action: "complete" | "reopen" | "assign" | "unmount" | "skip" | "restore";
  assigneeId?: string | null;
};

function event(
  database: Db,
  orderId: string,
  node: { id: string; code: string },
  action: "complete" | "reopen" | "reassign" | "mount" | "import" | "skip" | "restore",
  fromStatus: string | null,
  toStatus: string,
  actor: User | null,
  detail = "",
): void {
  run(
    database,
    `INSERT INTO order_node_events(id,order_id,node_id,node_code,action,from_status,to_status,actor_id,actor_name,detail,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    randomUUID(),
    orderId,
    node.id,
    node.code,
    action,
    fromStatus,
    toStatus,
    actor?.id ?? null,
    actor?.name ?? "导入",
    detail,
    now(),
  );
}

/**
 * 完成 / 重开 / 不适用 / 恢复 / 改派 / 取消挂载。写操作与读操作共用同一份可见范围：
 * 订单不可见 → 404；可见但当前账号既不是责任人、跟单员（导入人），也不是本组织管理者 → 403。
 * 「不适用」视为该节点不需要做：不计入完成率分母，也视为已满足下游前置。
 */
export function updateOrderNode(
  user: User,
  orderId: string,
  nodeCode: string,
  input: NodeUpdateInput,
): OrderResult<{ progressPercent: number }> {
  const raw = one<{ orgId: string }>(db(), "SELECT org_id AS orgId FROM sales_orders WHERE id=?", orderId);
  if (!raw) return orderFail("NOT_FOUND", "未找到该订单", 404);
  if (isLeadershipUser(user)) return orderFail("FORBIDDEN", "领导组为全局只读，不能修改订单", 403);
  const detail = getOrder(user, orderId);
  if (!detail) return orderFail("NOT_FOUND", "未找到该订单", 404);
  const { order } = detail;
  const node = order.nodes.find((item) => item.code === nodeCode);
  if (!node) return orderFail("NOT_FOUND", "未找到该节点", 404);
  if (node.department === "product") return orderFail("NODE_RETIRED", "产品部挂载位已取消，请通过关联样品查看进度", 400);

  const sameOrg = raw.orgId === user.orgId;
  const ownerManager = user.role === "manager" && sameOrg;
  const ownerTracker = order.createdBy === user.id;
  const grant = activeGrant(orderId, user.id);
  const canEditNode = user.role === "admin" || ownerManager || ownerTracker || node.assigneeId === user.id || Boolean(grant);
  const canAssign = user.role === "admin" || ownerManager || ownerTracker;
  const currentAssigneeOrg = node.assigneeId
    ? (one<{ orgId: string | null }>(db(), "SELECT org_id AS orgId FROM users WHERE id=?", node.assigneeId)?.orgId ?? null)
    : null;
  const canReassignDept =
    user.role === "manager" &&
    Boolean(user.orgId) &&
    !sameOrg &&
    grantOrderIdsForOrg(user.orgId!).has(orderId) &&
    (currentAssigneeOrg === user.orgId || (!node.assigneeId && orderNodeDefinition(nodeCode)?.department === "product"));

  if (input.action === "assign") {
    if (!canAssign && !canReassignDept) {
      return orderFail("FORBIDDEN", "只有跟单员、订单所属管理者或本部门管理者可以改派", 403);
    }
  } else if (!canEditNode) {
    return orderFail("FORBIDDEN", "只有节点责任人、跟单员或协作成员可以更新", 403);
  }

  // 所有可能失败的校验都放在开启保存点之前：写完再 return 会漏掉 RELEASE，遗留事务
  if (!["complete", "reopen", "assign", "unmount", "skip", "restore"].includes(input.action)) {
    return orderFail("VALIDATION_ERROR", "未知操作", 400);
  }
  if (input.action === "complete" && node.blocked) {
    const upstream = node.blockedBy.map((item) => `${item.name}（${item.assigneeName || "未指派"}）`).join("、");
    return orderFail("DEPENDENCY_PENDING", `前置节点未完成：${upstream}`, 400);
  }
  if (input.action === "unmount" && !isProductNode(nodeCode)) {
    return orderFail("VALIDATION_ERROR", "只有产品部挂载位可以取消挂载", 400);
  }
  let assignee: { id: string; name: string; orgId: string | null } | null = null;
  if (input.action === "assign") {
    const assigneeId = typeof input.assigneeId === "string" && input.assigneeId ? input.assigneeId : null;
    assignee = assigneeId
      ? one<{ id: string; name: string; orgId: string | null }>(
          db(),
          "SELECT id, name, org_id AS orgId FROM users WHERE id=? AND is_active=1",
          assigneeId,
        )
      : null;
    if (assigneeId && !assignee) return orderFail("VALIDATION_ERROR", "责任人不存在或已停用", 400);
    if (assignee?.orgId && organizationKind(assignee.orgId) === "leadership") {
      return orderFail("VALIDATION_ERROR", "领导组为只读，不能作为节点责任人", 400);
    }
    const { receiverMode } = orderCollaborationSettings();
    if (canReassignDept) {
      // 本部门管理者只能在本部门内改派：目标必须是自己部门的启用成员，不能改到订单所属部门或第三方部门
      if (!assignee || !assignee.orgId || assignee.orgId !== user.orgId) {
        return orderFail("VALIDATION_ERROR", "本部门管理者只能改派给本部门成员", 400);
      }
      if (receiverMode && !isActiveReceiver(assignee.orgId, assignee.id)) {
        return orderFail("VALIDATION_ERROR", "本部门管理者只能改派给本部门接收人名单内的成员", 400);
      }
    } else if (
      assignee &&
      assignee.orgId &&
      assignee.orgId !== order.orgId &&
      user.role !== "admin" &&
      receiverMode &&
      !isActiveReceiver(assignee.orgId, assignee.id)
    ) {
      return orderFail("VALIDATION_ERROR", "跨组织只能改派给协作接收人名单内的成员", 400);
    }
  }

  const database = db();
  const definition = orderNodeDefinition(nodeCode);
  database.exec("SAVEPOINT order_node_update");
  try {
    if (input.action === "complete") {
      run(
        database,
        "UPDATE order_nodes SET status='done', completed_at=?, completed_by=?, completed_by_name=?, updated_at=? WHERE id=?",
        now(),
        user.id,
        user.name,
        now(),
        node.id,
      );
      event(database, orderId, node, "complete", node.status, "done", user);
      notifyOrderUpdated(orderId, user, node.name, "标记完成");
    } else if (input.action === "reopen") {
      run(
        database,
        "UPDATE order_nodes SET status='pending', completed_at=NULL, completed_by=NULL, completed_by_name='', updated_at=? WHERE id=?",
        now(),
        node.id,
      );
      event(database, orderId, node, "reopen", node.status, "pending", user);
      notifyOrderUpdated(orderId, user, node.name, "重开");
    } else if (input.action === "skip") {
      run(
        database,
        "UPDATE order_nodes SET status='skipped', completed_at=NULL, completed_by=NULL, completed_by_name='', updated_at=? WHERE id=?",
        now(),
        node.id,
      );
      event(database, orderId, node, "skip", node.status, "skipped", user, "本单不需要该节点");
      notifyOrderUpdated(orderId, user, node.name, "标记不适用");
    } else if (input.action === "restore") {
      run(
        database,
        "UPDATE order_nodes SET status='pending', completed_at=NULL, completed_by=NULL, completed_by_name='', updated_at=? WHERE id=?",
        now(),
        node.id,
      );
      event(database, orderId, node, "restore", node.status, "pending", user, "恢复为待办");
      notifyOrderUpdated(orderId, user, node.name, "恢复待办");
    } else if (input.action === "assign") {
      // 跨组织节点指派即产生该订单的协作授权
      if (assignee && assignee.orgId && assignee.orgId !== order.orgId) {
        grantOrderToUser(database, orderId, assignee.id, user.id, "node");
      }
      run(
        database,
        "UPDATE order_nodes SET assignee_id=?, assignee_name=?, is_mounted=?, updated_at=? WHERE id=?",
        assignee?.id ?? null,
        assignee?.name ?? "",
        definition?.department === "product" ? (assignee ? 1 : 0) : 1,
        now(),
        node.id,
      );
      event(database, orderId, node, "reassign", node.status, node.status, user, assignee ? `改派给 ${assignee.name}` : "清空责任人");
      if (assignee && assignee.orgId && assignee.orgId !== order.orgId) {
        notifyOrderAssigned(orderId, user, assignee.id, assignee.name, node.name);
      }
      revokeEmptyNodeGrants(database, orderId);
    } else if (input.action === "unmount") {
      run(
        database,
        "UPDATE order_nodes SET is_mounted=0, assignee_id=NULL, assignee_name='', status='pending', completed_at=NULL, completed_by=NULL, completed_by_name='', updated_at=? WHERE id=?",
        now(),
        node.id,
      );
      event(database, orderId, node, "mount", node.status, "pending", user, "取消挂载");
      revokeEmptyNodeGrants(database, orderId);
    }
    // 完成 / 重开 / 不适用会改变「上游节点完成日」锚点，下游截止日要跟着出现或清空
    if (input.action === "complete" || input.action === "reopen" || input.action === "skip" || input.action === "restore") {
      recomputeOrderDueDates(database, orderId);
    }
    const progressPercent = recomputeProgress(database, orderId);
    database.exec("RELEASE order_node_update");
    return orderOk({ progressPercent });
  } catch (error) {
    database.exec("ROLLBACK TO order_node_update; RELEASE order_node_update");
    throw error;
  }
}

/* ------------------------------------------------------------------ 日历 */

export type OrderCalendarCategory = "factory_due" | "customer_etd" | "inspection_date" | "planned_sailing" | "node_due";

export type OrderCalendarEvent = {
  date: string;
  kind: "order";
  category: OrderCalendarCategory;
  orderId: string;
  title: string;
  hint: string;
  done: boolean;
};

const MILESTONE_LABELS: Record<string, string> = {
  factory_due: "工厂合同交货期",
  customer_etd: "客户合同 ETD",
};

/** 订单交付节点 + 有时效的销售节点截止日；范围与日历当前 42 天一致 */
export function orderCalendarEvents(user: User, from: string, to: string): OrderCalendarEvent[] {
  const scope = orderScope(user);
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT ${ORDER_COLUMNS} ${ORDER_LIST_FROM} WHERE (${scope.clause}) AND (
       o.factory_contract_due BETWEEN ? AND ? OR o.customer_contract_etd BETWEEN ? AND ? OR
       o.id IN (SELECT order_id FROM order_nodes WHERE is_mounted=1 AND department='sales' AND status<>'skipped' AND due_date BETWEEN ? AND ?)
     ) ${ORDER_LIST_ORDER}`,
    ...scope.params,
    from,
    to,
    from,
    to,
    from,
    to,
  );
  const orders = attachNodes(mapOrderRows(found, user));
  const events: OrderCalendarEvent[] = [];
  for (const order of orders) {
    const label = `${order.contract}${order.factory ? ` · ${order.factory}` : ""}`;
    if (order.factoryDue && order.factoryDue >= from && order.factoryDue <= to) {
      events.push({
        date: order.factoryDue,
        kind: "order",
        category: "factory_due",
        orderId: order.id,
        title: `${label} 工厂交货期`,
        hint: `${MILESTONE_LABELS.factory_due} · 完成率 ${order.progressPercent}%`,
        done: order.progressPercent === 100,
      });
    }
    if (order.customerEtd && order.customerEtd >= from && order.customerEtd <= to) {
      events.push({
        date: order.customerEtd,
        kind: "order",
        category: "customer_etd",
        orderId: order.id,
        title: `${label} 客户 ETD`,
        hint: `${MILESTONE_LABELS.customer_etd} · 完成率 ${order.progressPercent}%`,
        done: false,
      });
    }
    for (const node of order.nodes) {
      if (!node.isMounted || node.department !== "sales" || node.status === "skipped" || !node.dueDate) continue;
      if (node.dueDate < from || node.dueDate > to) continue;
      events.push({
        date: node.dueDate,
        kind: "order",
        category: node.code === "inspection_date" ? "inspection_date" : node.code === "planned_sailing" ? "planned_sailing" : "node_due",
        orderId: order.id,
        title: `${label} ${node.name}`,
        hint: node.blocked
          ? `等待前置：${node.blockedBy.map((item) => item.name).join("、") || "—"}`
          : `节点截止 · ${node.status === "done" ? "已完成" : "待完成"}`,
        done: node.status === "done",
      });
    }
  }
  return events;
}

/* ------------------------------------------------------------------ 责任人候选 */

export function orderAssigneeOptions(user: User): OrderAssigneeOption[] {
  if (user.role === "admin") {
    return rows<Record<string, unknown>>(
      db(),
      `SELECT u.id AS id, u.name AS name, u.org_id AS orgId, o.name AS orgName
         FROM users u LEFT JOIN organizations o ON o.id = u.org_id
        WHERE u.is_active=1 ORDER BY o.name, u.name`,
    ).map((row) => {
      const orgName = String(row.orgName ?? "");
      const name = String(row.name ?? "");
      return {
        id: String(row.id),
        name,
        orgId: String(row.orgId ?? ""),
        orgName,
        label: orgName ? `${orgName} · ${name}` : name,
      };
    });
  }
  if (!user.orgId) return [];
  return rows<Record<string, unknown>>(
    db(),
    `SELECT u.id AS id, u.name AS name, u.org_id AS orgId, o.name AS orgName
       FROM users u JOIN organizations o ON o.id = u.org_id
      WHERE u.is_active=1 AND u.org_id=? ORDER BY u.name`,
    user.orgId,
  ).map((row) => {
    const orgName = String(row.orgName ?? "");
    const name = String(row.name ?? "");
    return {
      id: String(row.id),
      name,
      orgId: String(row.orgId ?? ""),
      orgName,
      label: orgName ? `${orgName} · ${name}` : name,
    };
  });
}

/**
 * 删除订单（级联删除节点、事件、关联、协作授权、通知等）。
 * 只有 admin、订单导入人（created_by）或订单所属组织管理者可以删除；领导组与协作方只读。
 */
export function deleteOrder(user: User, orderId: string): OrderResult<{ deleted: true; id: string }> {
  if (isLeadershipUser(user)) return orderFail("FORBIDDEN", "领导组只读，不能删除订单", 403);
  const scope = orderVisibilityClause(user, "o");
  const row = one<{ orgId: string; createdBy: string }>(
    db(),
    `SELECT o.org_id AS orgId, o.created_by AS createdBy FROM sales_orders o WHERE o.id=? AND ${scope.clause}`,
    orderId,
    ...scope.params,
  );
  if (!row) return orderFail("NOT_FOUND", "未找到该订单", 404);
  const allowed =
    user.role === "admin" || row.createdBy === user.id || (user.role === "manager" && Boolean(user.orgId) && user.orgId === row.orgId);
  if (!allowed) return orderFail("FORBIDDEN", "只有订单导入人或订单所属管理者可以删除订单", 403);
  run(db(), "DELETE FROM sales_orders WHERE id=?", orderId);
  return orderOk({ deleted: true, id: orderId });
}
