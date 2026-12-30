import { randomUUID } from "node:crypto";
import type { Paging } from "../paging";
import dayjs from "dayjs";
import { db, now, one, rows, run, type Db, type User } from "../db.server";
import { isLeadershipUser, orderVisibilityClause } from "../order-tracking/access.server";
import { activeMembers, assistantIds, isProductMember } from "../product-role.server";
import { orgIsActive } from "../session.server";
import { SAMPLE_NODE_CATALOG, sampleNodeDefinition, sampleNodeDue } from "./catalog";
import { notifySampleNodeDone } from "./notify.server";

/* ------------------------------------------------------------------ 类型 */

export type SampleNodeRow = {
  id: string;
  code: string;
  name: string;
  seq: number;
  status: "pending" | "done" | "skipped";
  dueDate: string | null;
  completedAt: string | null;
  completedByName: string;
  remark: string;
  sourceKind: string;
};

export type SampleRow = {
  id: string;
  orgId: string;
  orgName: string;
  itemNo: string;
  sampleType: string;
  designer: string;
  imageUrl: string;
  factory: string;
  color: string;
  plannedSampleDate: string | null;
  requiredSampleDate: string | null;
  createdBy: string;
  creatorName: string;
  trackerId: string;
  dimensionId: string;
  trackerName: string;
  createdAt: string;
  updatedAt: string;
  nodes: SampleNodeRow[];
  linkedOrderCount: number;
  doneNodeCount: number;
  access: {
    canEdit: boolean;
    readOnly: boolean;
  };
};

export type SampleLinkedOrderRow = {
  orderId: string;
  contract: string;
  factory: string;
  customerName: string;
  trackerName: string;
  orgName: string;
  factoryDue: string | null;
  isFirst: boolean;
  doneCount: number;
  totalCount: number;
};

export type SampleEventRow = {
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

export type OrderSampleNode = {
  code: string;
  name: string;
  seq: number;
  status: "pending" | "done" | "skipped";
  completedAt: string | null;
  completedByName: string;
  remark: string;
};

export type OrderSampleProgress = {
  sampleId: string;
  itemNo: string;
  factory: string;
  sampleOrgName: string;
  nodes: OrderSampleNode[];
  doneCount: number;
};

export type SampleFilters = {
  dimension?: string | undefined;
  q?: string | undefined;
  orgId?: string | undefined;
  sampleId?: string | undefined;
};

export type SampleResult<T> = { ok: true; data: T } | { ok: false; code: string; message: string; status: number };

export const sampleOk = <T>(data: T): SampleResult<T> => ({ ok: true, data });
export const sampleFail = (code: string, message: string, status: number): SampleResult<never> => ({
  ok: false,
  code,
  message,
  status,
});

/* ------------------------------------------------------------------ 可见范围 */

/**
 * 样品可见性：本组织内，管理者看全部；产品员看自己与名下助理的样品；普通成员（助理）只看自己跟进的样品，
 * 助理之间互不可见。其他组织的样品只在「货号关联到自己可见订单」时只读可见。
 * 领导组全局只读，admin 全部。
 */
export function sampleVisibilityClause(user: User, alias = "s"): { clause: string; params: unknown[] } {
  if (user.role === "admin" || isLeadershipUser(user)) return { clause: "1=1", params: [] };
  if (!user.orgId) return { clause: "1=0", params: [] };
  const order = orderVisibilityClause(user, "o");
  const linkedOrder = `EXISTS (SELECT 1 FROM sample_order_links l JOIN sales_orders o ON o.id=l.order_id WHERE l.sample_id=${alias}.id AND ${order.clause})`;
  if (user.role === "manager") {
    return {
      clause: `(${alias}.org_id=? OR ${linkedOrder})`,
      params: [user.orgId, ...order.params],
    };
  }
  const owners = [user.id, ...(isProductMember(user) ? assistantIds(user) : [])];
  const ownerMarks = owners.map(() => "?").join(",");
  return {
    clause: `((${alias}.org_id=? AND COALESCE(${alias}.tracker_id,${alias}.created_by) IN (${ownerMarks})) OR (${alias}.org_id<>? AND ${linkedOrder}))`,
    params: [user.orgId, ...owners, user.orgId, ...order.params],
  };
}

/** 产品部本组织成员（含管理者）与 admin 可以维护样品节点；领导组只读 */
export function canEditSample(user: User, orgId: string, leadership = isLeadershipUser(user)): boolean {
  if (leadership) return false;
  if (user.role === "admin") return true;
  return Boolean(user.orgId) && user.orgId === orgId;
}

function filterClause(filters: SampleFilters): { clause: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.dimension === "unclassified") clauses.push("dl.dimension_id IS NULL");
  else if (filters.dimension) {
    clauses.push("dl.dimension_id=?");
    params.push(filters.dimension);
  }
  if (filters.sampleId) {
    clauses.push("s.id=?");
    params.push(filters.sampleId);
  }
  if (filters.orgId) {
    clauses.push("s.org_id=?");
    params.push(filters.orgId);
  }
  if (filters.q) {
    clauses.push("(s.item_no LIKE ? OR s.designer LIKE ? OR s.factory LIKE ? OR s.color LIKE ? OR s.sample_type LIKE ? OR u.name LIKE ?)");
    const like = `%${filters.q}%`;
    params.push(like, like, like, like, like, like);
  }
  return { clause: clauses.length ? clauses.join(" AND ") : "1=1", params };
}

/* ------------------------------------------------------------------ 读取 */

const SAMPLE_COLUMNS = `s.id AS id, s.org_id AS orgId, org.name AS orgName, s.item_no AS itemNo,
  s.sample_type AS sampleType, s.designer AS designer, s.image_url AS imageUrl, s.factory AS factory, s.color AS color,
  s.planned_sample_date AS plannedSampleDate, s.required_sample_date AS requiredSampleDate,
  s.created_by AS createdBy, creator.name AS creatorName, u.id AS trackerId, u.name AS trackerName,
  COALESCE(dl.dimension_id,'unclassified') AS dimensionId, s.created_at AS createdAt, s.updated_at AS updatedAt`;

const SAMPLE_FROM = `FROM sample_products s
  JOIN organizations org ON org.id = s.org_id
  JOIN users creator ON creator.id=s.created_by
  JOIN users u ON u.id=COALESCE(s.tracker_id,s.created_by)
  LEFT JOIN sample_dimension_links dl ON dl.sample_id=s.id AND dl.user_id=?`;

function loadNodes(sampleIds: string[]): Map<string, SampleNodeRow[]> {
  const grouped = new Map<string, SampleNodeRow[]>();
  if (!sampleIds.length) return grouped;
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT id, sample_id AS sampleId, node_code AS code, node_name AS name, seq, status, due_date AS dueDate,
            completed_at AS completedAt, completed_by_name AS completedByName, remark, source_kind AS sourceKind
       FROM sample_nodes WHERE sample_id IN (${sampleIds.map(() => "?").join(",")}) ORDER BY sample_id, seq`,
    ...sampleIds,
  );
  for (const row of found) {
    const sampleId = String(row.sampleId);
    const list = grouped.get(sampleId) ?? [];
    list.push({
      id: String(row.id),
      code: String(row.code),
      name: String(row.name),
      seq: Number(row.seq),
      status: String(row.status) as SampleNodeRow["status"],
      dueDate: row.dueDate === null || row.dueDate === undefined ? null : String(row.dueDate),
      completedAt: row.completedAt === null || row.completedAt === undefined ? null : String(row.completedAt),
      completedByName: String(row.completedByName ?? ""),
      remark: String(row.remark ?? ""),
      sourceKind: String(row.sourceKind ?? "mark"),
    });
    grouped.set(sampleId, list);
  }
  return grouped;
}

function linkedCounts(sampleIds: string[]): Map<string, number> {
  const stats = new Map<string, number>();
  if (!sampleIds.length) return stats;
  const marks = sampleIds.map(() => "?").join(",");
  for (const row of rows<{ sampleId: string; n: number }>(
    db(),
    `SELECT sample_id AS sampleId, COUNT(*) AS n FROM sample_order_links WHERE sample_id IN (${marks}) GROUP BY sample_id`,
    ...sampleIds,
  )) {
    stats.set(String(row.sampleId), Number(row.n));
  }
  return stats;
}

type FirstLinkedOrder = {
  orderId: string;
  contract: string;
  factoryDue: string | null;
  lineInspectionStatus: string | null;
};

/**
 * 同货号的第一张订单 = 工厂合同交货期最早（空值排最后），再按导入时间、id 兜底。
 * 样品表的「是否需要线验」由首单的销售「是否线验」节点决定：
 * 首单未完成前 = 需要；首单完成或标不适用后 = 不需要。
 */
function firstLinkedOrders(sampleIds: string[]): Map<string, FirstLinkedOrder> {
  const grouped = new Map<string, FirstLinkedOrder[]>();
  if (!sampleIds.length) return new Map();
  const marks = sampleIds.map(() => "?").join(",");
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT l.sample_id AS sampleId, o.id AS orderId, o.customer_contract_no AS contract,
            o.factory_contract_due AS factoryDue, o.created_at AS createdAt,
            n.status AS lineInspectionStatus
       FROM sample_order_links l
       JOIN sales_orders o ON o.id = l.order_id
       LEFT JOIN order_nodes n ON n.order_id = o.id AND n.node_code = 'line_inspection'
      WHERE l.sample_id IN (${marks})`,
    ...sampleIds,
  );
  for (const row of found) {
    const sampleId = String(row.sampleId);
    const list = grouped.get(sampleId) ?? [];
    list.push({
      orderId: String(row.orderId),
      contract: String(row.contract),
      factoryDue: row.factoryDue === null || row.factoryDue === undefined ? null : String(row.factoryDue),
      lineInspectionStatus:
        row.lineInspectionStatus === null || row.lineInspectionStatus === undefined ? null : String(row.lineInspectionStatus),
    });
    grouped.set(sampleId, list);
  }
  const first = new Map<string, FirstLinkedOrder>();
  for (const [sampleId, list] of grouped) {
    const sorted = list.toSorted((a, b) => {
      const dueA = a.factoryDue ?? "9999-12-31";
      const dueB = b.factoryDue ?? "9999-12-31";
      return dueA === dueB ? a.orderId.localeCompare(b.orderId) : dueA.localeCompare(dueB);
    });
    if (sorted[0]) first.set(sampleId, sorted[0]);
  }
  return first;
}

function applyLineInspection(node: SampleNodeRow, first: FirstLinkedOrder | undefined): SampleNodeRow {
  if (node.code !== "line_inspection" || !first) return node;
  const resolved = first.lineInspectionStatus === "done" || first.lineInspectionStatus === "skipped";
  return {
    ...node,
    status: resolved ? "skipped" : "pending",
    completedAt: null,
    completedByName: "",
    remark: resolved ? "不需要（首单线验已完成）" : "需要（首单线验未完成）",
  };
}

function visibleLinkedCounts(sampleIds: string[], user: User): Map<string, number> {
  const stats = new Map<string, number>();
  if (!sampleIds.length) return stats;
  const marks = sampleIds.map(() => "?").join(",");
  const orderScope = orderVisibilityClause(user, "o");
  for (const row of rows<{ sampleId: string; n: number }>(
    db(),
    `SELECT l.sample_id AS sampleId, COUNT(*) AS n
       FROM sample_order_links l JOIN sales_orders o ON o.id = l.order_id
      WHERE l.sample_id IN (${marks}) AND ${orderScope.clause}
      GROUP BY l.sample_id`,
    ...sampleIds,
    ...orderScope.params,
  )) {
    stats.set(String(row.sampleId), Number(row.n));
  }
  return stats;
}

function mapSampleRows(found: Record<string, unknown>[], user: User): SampleRow[] {
  // 看板与导出可能覆盖全部样品，限制节点和订单关联查询的占位符数量。
  if (found.length > 400) {
    const result: SampleRow[] = [];
    for (let i = 0; i < found.length; i += 400) result.push(...mapSampleRows(found.slice(i, i + 400), user));
    return result;
  }
  const ids = found.map((row) => String(row.id));
  const nodes = loadNodes(ids);
  const stats = linkedCounts(ids);
  const firstOrders = firstLinkedOrders(ids);
  const leadership = isLeadershipUser(user);
  const seesAllOrders = user.role === "admin" || leadership;
  const visibleStats = seesAllOrders ? stats : visibleLinkedCounts(ids, user);
  return found.map((row) => {
    const id = String(row.id);
    const orgId = String(row.orgId);
    const first = firstOrders.get(id);
    const sampleNodes = (nodes.get(id) ?? []).map((node) => applyLineInspection(node, first));
    const ownOrgSample = Boolean(user.orgId) && user.orgId === orgId;
    const linkedOrderCount = ownOrgSample ? (stats.get(id) ?? 0) : (visibleStats.get(id) ?? 0);
    return {
      id,
      orgId,
      orgName: String(row.orgName ?? ""),
      itemNo: String(row.itemNo ?? ""),
      sampleType: String(row.sampleType ?? ""),
      designer: String(row.designer ?? ""),
      imageUrl: String(row.imageUrl ?? ""),
      factory: String(row.factory ?? ""),
      color: String(row.color ?? ""),
      plannedSampleDate: row.plannedSampleDate === null || row.plannedSampleDate === undefined ? null : String(row.plannedSampleDate),
      requiredSampleDate: row.requiredSampleDate === null || row.requiredSampleDate === undefined ? null : String(row.requiredSampleDate),
      createdBy: String(row.createdBy),
      creatorName: String(row.creatorName),
      trackerId: String(row.trackerId),
      dimensionId: String(row.dimensionId),
      trackerName: String(row.trackerName ?? ""),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
      nodes: sampleNodes,
      linkedOrderCount,
      doneNodeCount: sampleNodes.filter((node) => node.status === "done").length,
      access: { canEdit: canEditSample(user, orgId, leadership), readOnly: leadership },
    };
  });
}

export function listSamples(user: User, filters: SampleFilters = {}): SampleRow[] {
  const scope = sampleVisibilityClause(user);
  const filter = filterClause(filters);
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT ${SAMPLE_COLUMNS} ${SAMPLE_FROM} WHERE ${scope.clause} AND ${filter.clause} ORDER BY s.item_no`,
    user.id,
    ...scope.params,
    ...filter.params,
  );
  return mapSampleRows(found, user);
}

export function samplesPage(user: User, filters: SampleFilters, paging: Paging, board = false) {
  const scope = sampleVisibilityClause(user);
  const filter = filterClause(filters);
  const source = `${SAMPLE_FROM} WHERE ${scope.clause} AND ${filter.clause}`;
  const params = [user.id, ...scope.params, ...filter.params];
  const total = Number(one<{ n: number }>(db(), `SELECT COUNT(*) AS n ${source}`, ...params)?.n ?? 0);
  const page = board ? 1 : Math.min(paging.page, Math.max(1, Math.ceil(total / paging.size)));
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT ${SAMPLE_COLUMNS} ${source} ORDER BY s.item_no, s.id LIMIT ? OFFSET ?`,
    ...params,
    board ? total : paging.size,
    (page - 1) * paging.size,
  );
  const summaries = mapSampleRows(found, user).map((sample) => ({
    id: sample.id,
    itemNo: sample.itemNo,
    imageUrl: sample.imageUrl,
    linkedOrderCount: sample.linkedOrderCount,
    sampleType: sample.sampleType,
    designer: sample.designer,
    factory: sample.factory,
    color: sample.color,
    plannedSampleDate: sample.plannedSampleDate,
    requiredSampleDate: sample.requiredSampleDate,
    trackerName: sample.trackerName,
    dimensionId: sample.dimensionId,
    doneNodeCount: sample.doneNodeCount,
    applicable: sample.nodes.filter((node) => node.status !== "skipped").length,
  }));
  return { rows: summaries, total, page, size: paging.size, sort: { key: "itemNo", direction: "asc" as const } };
}

export type SampleCreateInput = {
  orgId?: string;
  itemNo: string;
  sampleType?: string;
  designer?: string;
  imageUrl?: string;
  factory?: string;
  color?: string;
  plannedSampleDate?: string | null;
  requiredSampleDate?: string | null;
};

function validSampleDate(value: string | null | undefined): boolean {
  return !value || (/^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(new Date(`${value}T00:00:00`).getTime()));
}

const emptyToNull = (value: string | null | undefined): string | null => (value ? value.trim() || null : null);

/** 产品部手动新建样品：建样品 + 11 个待跟进节点，并按货号和工厂补齐已有订单关联 */
export function createSample(user: User, input: SampleCreateInput): SampleResult<{ id: string; itemNo: string }> {
  if (isLeadershipUser(user)) return sampleFail("FORBIDDEN", "领导组只读，不能新建样品", 403);
  const orgId = user.role === "admin" ? (input.orgId ?? "").trim() : (user.orgId ?? "");
  if (!orgId) {
    return sampleFail("FORBIDDEN", user.role === "admin" ? "请选择样品所属组织" : "你还没有加入组织，无法新建样品", 403);
  }
  const org = one<{ id: string; status: string }>(db(), "SELECT id,status FROM organizations WHERE id=?", orgId);
  if (!org || org.status !== "active") return sampleFail("VALIDATION_ERROR", "组织不存在或已解散", 400);
  if (user.role !== "admin" && user.orgId !== orgId) return sampleFail("FORBIDDEN", "不能在其他组织新建样品", 403);

  const itemNo = input.itemNo.trim();
  if (!itemNo) return sampleFail("VALIDATION_ERROR", "货号不能为空", 400);
  if (!validSampleDate(input.plannedSampleDate) || !validSampleDate(input.requiredSampleDate)) {
    return sampleFail("VALIDATION_ERROR", "日期格式应为 YYYY-MM-DD", 400);
  }
  const exists = one<{ id: string }>(
    db(),
    "SELECT id FROM sample_products WHERE org_id=? AND item_no=? AND factory=?",
    orgId,
    itemNo,
    (input.factory ?? "").trim(),
  );
  if (exists) return sampleFail("ITEM_EXISTS", `货号「${itemNo}」在该工厂的样品已存在，请直接编辑该样品`, 400);

  const database = db();
  const id = randomUUID();
  const stamp = now();
  database.exec("SAVEPOINT sample_create");
  try {
    run(
      database,
      `INSERT INTO sample_products(id,org_id,item_no,sample_type,designer,image_url,factory,color,
              planned_sample_date,required_sample_date,source_file,source_sheet,source_row,import_batch_id,created_by,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,'手动新建','',NULL,NULL,?,?,?)`,
      id,
      orgId,
      itemNo,
      (input.sampleType ?? "").trim(),
      (input.designer ?? "").trim(),
      (input.imageUrl ?? "").trim(),
      (input.factory ?? "").trim(),
      (input.color ?? "").trim(),
      input.plannedSampleDate ?? null,
      input.requiredSampleDate ?? null,
      user.id,
      stamp,
      stamp,
    );
    for (const definition of SAMPLE_NODE_CATALOG) {
      run(
        database,
        `INSERT INTO sample_nodes(id,sample_id,node_code,node_name,seq,status,due_date,completed_at,completed_by,
                completed_by_name,remark,source_kind,updated_at)
         VALUES(?,?,?,?,?,'pending',?,NULL,NULL,'','','mark',?)`,
        randomUUID(),
        id,
        definition.code,
        definition.label,
        definition.seq,
        sampleNodeDue(definition, input.requiredSampleDate ?? null),
        stamp,
      );
    }
    recomputeAnchorDue(database, id);
    syncOrderLinksForSample(database, id, itemNo);
    database.exec("RELEASE sample_create");
    return sampleOk({ id, itemNo });
  } catch (error) {
    database.exec("ROLLBACK TO sample_create; RELEASE sample_create");
    throw error;
  }
}

export type SampleUpdateInput = {
  orgId?: string;
  itemNo: string;
  sampleType?: string;
  designer?: string;
  imageUrl?: string;
  factory?: string;
  color?: string;
  plannedSampleDate?: string | null;
  requiredSampleDate?: string | null;
};

/** 修改样品基础信息：改货号 / 工厂会重建自动订单关联，改到样日期会重算节点估算截止日；admin 可调整所属组织 */
export function updateSample(
  user: User,
  sampleId: string,
  input: SampleUpdateInput,
): SampleResult<{ sampleId: string; updated: true; itemNo: string }> {
  if (isLeadershipUser(user)) return sampleFail("FORBIDDEN", "领导组只读，不能修改样品资料", 403);
  const scope = sampleVisibilityClause(user);
  const current = one<{ orgId: string }>(
    db(),
    `SELECT s.org_id AS orgId FROM sample_products s WHERE s.id=? AND ${scope.clause}`,
    sampleId,
    ...scope.params,
  );
  if (!current) return sampleFail("NOT_FOUND", "未找到该样品", 404);
  if (!canEditSample(user, String(current.orgId))) return sampleFail("FORBIDDEN", "只有产品部本组织成员可以修改样品资料", 403);

  const orgId = user.role === "admin" ? (input.orgId ?? "").trim() || String(current.orgId) : String(current.orgId);
  if (orgId !== String(current.orgId)) {
    const org = one<{ id: string; status: string }>(db(), "SELECT id,status FROM organizations WHERE id=?", orgId);
    if (!org || org.status !== "active") return sampleFail("VALIDATION_ERROR", "组织不存在或已解散", 400);
  }

  const itemNo = input.itemNo.trim();
  if (!itemNo) return sampleFail("VALIDATION_ERROR", "货号不能为空", 400);
  const plannedSampleDate = emptyToNull(input.plannedSampleDate);
  const requiredSampleDate = emptyToNull(input.requiredSampleDate);
  if (!validSampleDate(plannedSampleDate) || !validSampleDate(requiredSampleDate)) {
    return sampleFail("VALIDATION_ERROR", "日期格式应为 YYYY-MM-DD", 400);
  }
  const factory = (input.factory ?? "").trim();
  const duplicate = one<{ id: string }>(
    db(),
    "SELECT id FROM sample_products WHERE org_id=? AND item_no=? AND factory=? AND id<>?",
    orgId,
    itemNo,
    factory,
    sampleId,
  );
  if (duplicate) return sampleFail("ITEM_EXISTS", `货号「${itemNo}」在该工厂的样品已存在，请直接编辑该样品`, 400);

  const database = db();
  database.exec("SAVEPOINT sample_update");
  try {
    run(
      database,
      `UPDATE sample_products SET tracker_id=CASE WHEN org_id<>? THEN NULL ELSE tracker_id END,
              org_id=?, item_no=?, sample_type=?, designer=?, image_url=?, factory=?, color=?,
              planned_sample_date=?, required_sample_date=?, updated_at=? WHERE id=?`,
      orgId,
      orgId,
      itemNo,
      (input.sampleType ?? "").trim(),
      (input.designer ?? "").trim(),
      (input.imageUrl ?? "").trim(),
      factory,
      (input.color ?? "").trim(),
      plannedSampleDate,
      requiredSampleDate,
      now(),
      sampleId,
    );
    recomputeAnchorDue(database, sampleId);
    syncOrderLinksForSample(database, sampleId, itemNo);
    database.exec("RELEASE sample_update");
    return sampleOk({ sampleId, updated: true, itemNo });
  } catch (error) {
    database.exec("ROLLBACK TO sample_update; RELEASE sample_update");
    throw error;
  }
}

export type ActionableSampleNode = {
  sampleId: string;
  itemNo: string;
  sampleType: string;
  designer: string;
  factory: string;
  nodeCode: string;
  nodeName: string;
  dueDate: string | null;
  overdueDays: number;
  sampleOrgName: string;
  canEdit: boolean;
  progressPercent: number;
};

/**
 * 未完成样品节点；关联订单的跟单也可查看，维护权仍仅限产品部 / admin。
 * 线验为派生值；高清图通过详情填写链接。
 */
export function actionableSampleNodes(user: User, limit = 20): ActionableSampleNode[] {
  const scope = sampleVisibilityClause(user);
  const clauses = [scope.clause, "s.org_id IS NOT NULL", "n.status NOT IN ('done','skipped')", "n.node_code <> 'line_inspection'"];
  const params: unknown[] = [...scope.params];
  const today = dayjs().format("YYYY-MM-DD");
  const found = rows<Record<string, unknown>>(
    db(),
    `SELECT s.id AS sampleId, s.item_no AS itemNo, s.sample_type AS sampleType, s.designer AS designer,
            s.factory AS factory, org.name AS sampleOrgName, n.node_code AS nodeCode, n.node_name AS nodeName,
             n.due_date AS dueDate, s.org_id AS orgId
       FROM sample_nodes n
       JOIN sample_products s ON s.id = n.sample_id
       JOIN organizations org ON org.id = s.org_id
      WHERE ${clauses.map((item) => `(${item})`).join(" AND ")}
      ORDER BY (n.due_date IS NULL), n.due_date, s.item_no, n.seq
      LIMIT ?`,
    ...params,
    limit,
  );
  const sampleIds = [...new Set(found.map((row) => String(row.sampleId)))];
  const nodeMap = loadNodes(sampleIds);
  const firstOrders = firstLinkedOrders(sampleIds);
  const progress = new Map(
    sampleIds.map((id) => {
      const nodes = (nodeMap.get(id) ?? []).map((node) => applyLineInspection(node, firstOrders.get(id)));
      const applicable = nodes.filter((node) => node.status !== "skipped").length;
      return [id, applicable ? Math.round((nodes.filter((node) => node.status === "done").length * 100) / applicable) : 100];
    }),
  );
  return found.map((row) => {
    const dueDate = row.dueDate === null || row.dueDate === undefined ? null : String(row.dueDate);
    return {
      sampleId: String(row.sampleId),
      itemNo: String(row.itemNo),
      sampleType: String(row.sampleType ?? ""),
      designer: String(row.designer ?? ""),
      factory: String(row.factory ?? ""),
      nodeCode: String(row.nodeCode),
      nodeName: String(row.nodeName),
      dueDate,
      overdueDays: dueDate && dueDate < today ? dayjs(today).diff(dayjs(dueDate), "day") : 0,
      sampleOrgName: String(row.sampleOrgName ?? ""),
      canEdit: canEditSample(user, String(row.orgId)),
      progressPercent: progress.get(String(row.sampleId)) ?? 0,
    };
  });
}

export type SampleLinkCandidate = {
  id: string;
  itemNo: string;
  sampleType: string;
  designer: string;
  factory: string;
  color: string;
  requiredSampleDate: string | null;
  orgName: string;
  /** 已经关联的订单数；已关联的样品仍然保留在候选里，支持一货多单 */
  linkedOrderCount: number;
};

/**
 * 跟单表导入与订单详情补关联共用的样品候选：全部启用组织的样品（跨组织）。
 * 已关联过的样品**不排除**，一个货号可以服务多张跟单表；附带已关联订单数供导入人判断。
 */
export function sampleLinkCandidates(limit = 500): SampleLinkCandidate[] {
  return rows<SampleLinkCandidate>(
    db(),
    `SELECT s.id AS id, s.item_no AS itemNo, s.sample_type AS sampleType, s.designer AS designer,
            s.factory AS factory, s.color AS color, s.required_sample_date AS requiredSampleDate,
            org.name AS orgName, COUNT(l.order_id) AS linkedOrderCount
       FROM sample_products s
       JOIN organizations org ON org.id = s.org_id AND org.status='active'
       LEFT JOIN sample_order_links l ON l.sample_id = s.id
      GROUP BY s.id
      ORDER BY linkedOrderCount, s.item_no
      LIMIT ?`,
    limit,
  );
}

/**
 * 无货号订单在详情里补关联一张样品：回填样品货号并建立关联。
 * 同一张样品允许被多张订单选择（一个产品多个客户）。
 * 只有订单导入人、订单所属管理者或 admin 可以操作；领导组与销售员只读。
 */
export function linkSampleToOrder(user: User, orderId: string, sampleId: string): SampleResult<{ itemNo: string }> {
  return linkSamplesToOrder(user, orderId, [sampleId]);
}

/** 多选追加关联：不覆盖订单已有货号，也不移除原有样品；批次整体校验后原子写入。 */
export function linkSamplesToOrder(user: User, orderId: string, sampleIds: string[]): SampleResult<{ itemNo: string }> {
  if (isLeadershipUser(user)) return sampleFail("FORBIDDEN", "领导组只读，不能关联样品", 403);
  const orderScope = orderVisibilityClause(user, "o");
  const order = one<{ orgId: string; createdBy: string; itemNo: string }>(
    db(),
    `SELECT o.org_id AS orgId, o.created_by AS createdBy, o.item_no AS itemNo
       FROM sales_orders o WHERE o.id=? AND ${orderScope.clause}`,
    orderId,
    ...orderScope.params,
  );
  if (!order) return sampleFail("NOT_FOUND", "未找到该订单", 404);
  const allowed =
    user.role === "admin" || order.createdBy === user.id || (user.role === "manager" && Boolean(user.orgId) && user.orgId === order.orgId);
  if (!allowed) return sampleFail("FORBIDDEN", "只有订单导入人或管理者可以关联样品", 403);
  const ids = [...new Set(sampleIds.map((id) => id.trim()).filter(Boolean))];
  if (!ids.length) return sampleFail("VALIDATION_ERROR", "请选择样品", 400);
  const samples = rows<{ id: string; itemNo: string }>(
    db(),
    `SELECT s.id AS id, s.item_no AS itemNo
       FROM sample_products s JOIN organizations org ON org.id = s.org_id AND org.status='active'
       WHERE s.id IN (${ids.map(() => "?").join(",")})`,
    ...ids,
  );
  if (samples.length !== ids.length) return sampleFail("NOT_FOUND", "未找到该样品", 404);

  const database = db();
  database.exec("SAVEPOINT sample_link_to_order");
  try {
    const itemNo = order.itemNo.trim() || (samples.length === 1 ? samples[0]!.itemNo : "");
    run(database, "UPDATE sales_orders SET item_no=?, updated_at=? WHERE id=?", itemNo, now(), orderId);
    for (const sample of samples)
      run(
        database,
        "INSERT OR IGNORE INTO sample_order_links(sample_id,order_id,source,matched_at) VALUES(?,?,'manual',?)",
        sample.id,
        orderId,
        now(),
      );
    database.exec("RELEASE sample_link_to_order");
    return sampleOk({ itemNo });
  } catch (error) {
    database.exec("ROLLBACK TO sample_link_to_order; RELEASE sample_link_to_order");
    throw error;
  }
}

export function getSample(
  user: User,
  sampleId: string,
): { sample: SampleRow; orders: SampleLinkedOrderRow[]; events: SampleEventRow[] } | null {
  const sample = listSamples(user, { sampleId })[0];
  if (!sample) return null;
  // 产品部本组织 / admin / 领导组看全部关联订单；销售/跟单按自己可见的订单过滤，
  // 避免通过样品详情看到别人的合同与客户。
  const seesAllOrders = user.role === "admin" || isLeadershipUser(user) || (Boolean(user.orgId) && user.orgId === sample.orgId);
  const orderScope = seesAllOrders ? { clause: "1=1", params: [] } : orderVisibilityClause(user, "o");
  const orderRows = rows<Record<string, unknown>>(
    db(),
    `SELECT o.id AS orderId, o.customer_contract_no AS contract, o.factory AS factory, o.customer_name AS customerName,
            o.factory_contract_due AS factoryDue, COALESCE(t.name,'') AS trackerName, org.name AS orgName
       FROM sample_order_links l
       JOIN sales_orders o ON o.id = l.order_id
       JOIN organizations org ON org.id = o.org_id
       LEFT JOIN users t ON t.id = o.created_by
      WHERE l.sample_id=? AND ${orderScope.clause}
      ORDER BY (o.factory_contract_due IS NULL), o.factory_contract_due, o.created_at`,
    sampleId,
    ...orderScope.params,
  );
  const firstOrder = firstLinkedOrders([sampleId]).get(sampleId);
  const doneNodes = sample.nodes.filter((node) => node.status === "done");
  const doneCount = doneNodes.length;
  const orders = orderRows.map((row) => ({
    orderId: String(row.orderId),
    contract: String(row.contract),
    factory: String(row.factory ?? ""),
    customerName: String(row.customerName ?? ""),
    trackerName: String(row.trackerName ?? ""),
    orgName: String(row.orgName ?? ""),
    factoryDue: row.factoryDue === null || row.factoryDue === undefined ? null : String(row.factoryDue),
    isFirst: firstOrder?.orderId === String(row.orderId),
    doneCount,
    totalCount: sample.nodes.filter((node) => node.status !== "skipped").length,
  }));
  const eventRows = rows<Record<string, unknown>>(
    db(),
    `SELECT e.id, e.action, e.node_code AS nodeCode, n.node_name AS nodeName, e.from_status AS fromStatus,
            e.to_status AS toStatus, e.actor_name AS actorName, e.detail, e.created_at AS createdAt
       FROM sample_node_events e LEFT JOIN sample_nodes n ON n.id = e.node_id
      WHERE e.sample_id=?
      UNION ALL
      SELECT id, 'reassign', 'tracker', '跟进人', NULL, tracker_id, actor_name, detail, created_at
        FROM sample_assignments WHERE sample_id=? ORDER BY createdAt DESC LIMIT 80`,
    sampleId,
    sampleId,
  );
  return {
    sample,
    orders,
    events: eventRows.map((row) => ({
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
  };
}

export function sampleTrackerOptions(user: User, sample: Pick<SampleRow, "orgId" | "trackerId">) {
  if (!canEditSample(user, sample.orgId) || !orgIsActive(user, sample.orgId)) return [];
  if (user.role === "member" && !isProductMember(user)) return [];
  const allowed = user.role === "member" ? new Set([user.id, ...assistantIds(user)]) : null;
  return activeMembers(sample.orgId)
    .filter((member) => member.id !== sample.trackerId && (!allowed || allowed.has(member.id)))
    .map((member) => ({
      value: member.id,
      name: member.name,
      label: `${member.name}（${member.username}） · ${member.role === "manager" ? "经理" : member.isProduct ? "产品员" : "成员"}`,
    }));
}

export function reassignSample(user: User, sampleId: string, previousId: string, trackerId: string): SampleResult<{ notice: string }> {
  if (!sampleId) return sampleFail("VALIDATION_ERROR", "请选择样品", 400);
  const sample = listSamples(user, { sampleId })[0];
  if (!sample) return sampleFail("NOT_FOUND", "未找到该样品", 404);
  const target = sampleTrackerOptions(user, sample).find((option) => option.value === trackerId);
  if (!target) return sampleFail("FORBIDDEN", "无权改派给该成员，请刷新后重新选择", 403);
  const database = db();
  const stamp = now();
  database.exec("SAVEPOINT sample_assign");
  try {
    const changed = one(
      database,
      `UPDATE sample_products SET tracker_id=?, updated_at=?
       WHERE id=? AND org_id=? AND COALESCE(tracker_id,created_by)=? RETURNING id`,
      trackerId,
      stamp,
      sampleId,
      sample.orgId,
      previousId,
    );
    if (!changed) {
      database.exec("RELEASE sample_assign");
      return sampleFail("CONFLICT", "跟进人已变更，请刷新后重试", 409);
    }
    run(
      database,
      `INSERT INTO sample_assignments(id,sample_id,previous_id,tracker_id,actor_id,actor_name,detail,created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      randomUUID(),
      sampleId,
      previousId,
      trackerId,
      user.id,
      user.name,
      `${sample.trackerName} → ${target.name}`,
      stamp,
    );
    database.exec("RELEASE sample_assign");
    return sampleOk({ notice: `已改派给 ${target.name}` });
  } catch (error) {
    database.exec("ROLLBACK TO sample_assign; RELEASE sample_assign");
    throw error;
  }
}

/* ------------------------------------------------------------------ 产品部节点维护 */

export type SampleNodeUpdateInput = {
  action: "complete" | "reopen" | "skip" | "restore";
  dueDate?: string | null;
  remark?: string;
};

function sampleEvent(
  database: Db,
  sampleId: string,
  node: { id: string; code: string },
  action: "complete" | "reopen" | "skip" | "restore",
  fromStatus: string | null,
  toStatus: string,
  actor: User,
  detail = "",
): void {
  run(
    database,
    `INSERT INTO sample_node_events(id,sample_id,node_id,node_code,action,from_status,to_status,actor_id,actor_name,detail,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    randomUUID(),
    sampleId,
    node.id,
    node.code,
    action,
    fromStatus,
    toStatus,
    actor.id,
    actor.name,
    detail,
    now(),
  );
}

/** 高清图 / QA 的截止日跟着「样品」节点的实际完成日走；未完成时用要求到样时间估算 */
export function recomputeAnchorDue(database: Db, sampleId: string): void {
  const sample = one<{ requiredSampleDate: string | null }>(
    database,
    "SELECT required_sample_date AS requiredSampleDate FROM sample_products WHERE id=?",
    sampleId,
  );
  const arrival = one<{ completedAt: string | null; completedBy: string | null }>(
    database,
    "SELECT completed_at AS completedAt, completed_by AS completedBy FROM sample_nodes WHERE sample_id=? AND node_code='sample_arrived'",
    sampleId,
  );
  // 导入时把「样品」标成完成但不知道实际到样日，用要求到样时间估算；手工完成才用实际完成日
  const base =
    arrival?.completedAt && arrival.completedBy ? String(arrival.completedAt).slice(0, 10) : (sample?.requiredSampleDate ?? null);
  for (const definition of SAMPLE_NODE_CATALOG) {
    if (definition.anchor !== "sample_arrived") continue;
    const due = sampleNodeDue(definition, base);
    run(database, "UPDATE sample_nodes SET due_date=? WHERE sample_id=? AND node_code=?", due, sampleId, definition.code);
  }
}

export function updateSampleNode(
  user: User,
  sampleId: string,
  nodeCode: string,
  input: SampleNodeUpdateInput,
): SampleResult<{ sampleId: string }> {
  const scope = sampleVisibilityClause(user);
  const raw = one<{ orgId: string; itemNo: string }>(
    db(),
    `SELECT s.org_id AS orgId, s.item_no AS itemNo FROM sample_products s WHERE s.id=? AND ${scope.clause}`,
    sampleId,
    ...scope.params,
  );
  if (!raw) return sampleFail("NOT_FOUND", "未找到该样品", 404);
  if (!canEditSample(user, raw.orgId)) return sampleFail("FORBIDDEN", "只有产品部本组织成员可以维护样品节点", 403);

  const node = one<{ id: string; name: string; status: string }>(
    db(),
    "SELECT id, node_name AS name, status FROM sample_nodes WHERE sample_id=? AND node_code=?",
    sampleId,
    nodeCode,
  );
  if (!node) return sampleFail("NOT_FOUND", "未找到该节点", 404);
  const definition = sampleNodeDefinition(nodeCode);
  if (!definition) return sampleFail("NOT_FOUND", "未找到该节点定义", 404);

  const database = db();
  database.exec("SAVEPOINT sample_node_update");
  try {
    const from = String(node.status);
    if (input.action === "complete") {
      run(
        database,
        "UPDATE sample_nodes SET status='done', completed_at=?, completed_by=?, completed_by_name=?, remark=?, updated_at=? WHERE id=?",
        now(),
        user.id,
        user.name,
        input.remark ?? "",
        now(),
        node.id,
      );
      sampleEvent(database, sampleId, { id: String(node.id), code: nodeCode }, "complete", from, "done", user);
    } else if (input.action === "reopen") {
      run(
        database,
        "UPDATE sample_nodes SET status='pending', completed_at=NULL, completed_by=NULL, completed_by_name='', remark='', updated_at=? WHERE id=?",
        now(),
        node.id,
      );
      sampleEvent(database, sampleId, { id: String(node.id), code: nodeCode }, "reopen", from, "pending", user);
    } else if (input.action === "skip") {
      run(
        database,
        "UPDATE sample_nodes SET status='skipped', completed_at=NULL, completed_by=NULL, completed_by_name='', updated_at=? WHERE id=?",
        now(),
        node.id,
      );
      sampleEvent(database, sampleId, { id: String(node.id), code: nodeCode }, "skip", from, "skipped", user, "本样品不需要该节点");
    } else {
      run(
        database,
        "UPDATE sample_nodes SET status='pending', completed_at=NULL, completed_by=NULL, completed_by_name='', remark='', updated_at=? WHERE id=?",
        now(),
        node.id,
      );
      sampleEvent(database, sampleId, { id: String(node.id), code: nodeCode }, "restore", from, "pending", user, "恢复为待办");
    }
    if (input.dueDate !== undefined) {
      run(database, "UPDATE sample_nodes SET due_date=? WHERE sample_id=? AND node_code=?", input.dueDate, sampleId, nodeCode);
    }
    recomputeAnchorDue(database, sampleId);
    run(database, "UPDATE sample_products SET updated_at=? WHERE id=?", now(), sampleId);
    database.exec("RELEASE sample_node_update");
    if (input.action === "complete" && from !== "done") {
      notifySampleNodeDone(sampleId, String(node.name), user.id, user.name);
    }
    return sampleOk({ sampleId });
  } catch (error) {
    database.exec("ROLLBACK TO sample_node_update; RELEASE sample_node_update");
    throw error;
  }
}

/* ------------------------------------------------------------------ 订单详情里的样品进度 */

/** 订单侧直接读样品节点状态：产品部勾选完成即视为该订单的产品步骤完成，不再有二次确认 */
export function orderSampleProgress(order: { id: string }): OrderSampleProgress[] {
  const samples = rows<{ sampleId: string; itemNo: string; factory: string; sampleOrgName: string }>(
    db(),
    `SELECT s.id AS sampleId, s.item_no AS itemNo, s.factory, org.name AS sampleOrgName
       FROM sample_order_links l
       JOIN sample_products s ON s.id = l.sample_id
       JOIN organizations org ON org.id = s.org_id
      WHERE l.order_id=? ORDER BY s.item_no`,
    order.id,
  );
  const sampleIds = samples.map((sample) => String(sample.sampleId));
  const nodeMap = loadNodes(sampleIds);
  const firstOrders = firstLinkedOrders(sampleIds);
  return samples.map((sample) => {
    const sampleId = String(sample.sampleId);
    const nodes = (nodeMap.get(sampleId) ?? [])
      .map((node) => applyLineInspection(node, firstOrders.get(sampleId)))
      .map((node): OrderSampleNode => ({
        code: node.code,
        name: node.name,
        seq: node.seq,
        status: node.status,
        completedAt: node.completedAt,
        completedByName: node.completedByName,
        remark: node.remark,
      }));
    return {
      sampleId,
      itemNo: String(sample.itemNo),
      factory: String(sample.factory),
      sampleOrgName: String(sample.sampleOrgName),
      nodes,
      doneCount: nodes.filter((node) => node.status === "done").length,
    };
  });
}

/* ------------------------------------------------------------------ 关联同步 */

/** 订单导入/更新后：以货号和非空工厂重建自动关联，保留手动关联。 */
export function syncSampleLinksForOrder(database: Db, orderId: string, itemNo: string): number {
  run(database, "DELETE FROM sample_order_links WHERE order_id=? AND source='item_no'", orderId);
  if (!itemNo.trim()) return 0;
  const samples = rows<{ id: string }>(
    database,
    `SELECT s.id FROM sample_products s JOIN sales_orders o ON o.id=?
    JOIN organizations org ON org.id=s.org_id AND org.status='active'
    WHERE s.item_no=? AND trim(s.factory)<>'' AND trim(s.factory)=trim(o.factory)`,
    orderId,
    itemNo.trim(),
  );
  for (const sample of samples) {
    run(
      database,
      "INSERT OR IGNORE INTO sample_order_links(sample_id,order_id,source,matched_at) VALUES(?,?,'item_no',?)",
      String(sample.id),
      orderId,
      now(),
    );
  }
  return samples.length;
}

/** 样品导入/更新后：与同货号同工厂订单建立关联。 */
export function syncOrderLinksForSample(database: Db, sampleId: string, itemNo: string): number {
  run(database, "DELETE FROM sample_order_links WHERE sample_id=? AND source='item_no'", sampleId);
  if (!itemNo.trim()) return 0;
  const orders = rows<{ id: string }>(
    database,
    `SELECT o.id FROM sales_orders o JOIN sample_products s ON s.id=?
    WHERE o.item_no=? AND trim(s.factory)<>'' AND trim(o.factory)=trim(s.factory)`,
    sampleId,
    itemNo.trim(),
  );
  for (const order of orders) {
    run(
      database,
      "INSERT OR IGNORE INTO sample_order_links(sample_id,order_id,source,matched_at) VALUES(?,?,'item_no',?)",
      sampleId,
      String(order.id),
      now(),
    );
  }
  return orders.length;
}

/**
 * 删除样品（级联删除节点、审计与订单关联）。
 * 只有 admin、样品创建人或样品所属组织管理者可以删除；领导组与普通成员不可删除。
 */
export function deleteSample(user: User, sampleId: string): SampleResult<{ deleted: true; id: string }> {
  if (isLeadershipUser(user)) return sampleFail("FORBIDDEN", "领导组只读，不能删除样品", 403);
  const scope = sampleVisibilityClause(user);
  const row = one<{ orgId: string; createdBy: string }>(
    db(),
    `SELECT s.org_id AS orgId, s.created_by AS createdBy FROM sample_products s WHERE s.id=? AND ${scope.clause}`,
    sampleId,
    ...scope.params,
  );
  if (!row) return sampleFail("NOT_FOUND", "未找到该样品", 404);
  const allowed = user.role === "admin" || (user.orgId === row.orgId && (user.role === "manager" || row.createdBy === user.id));
  if (!allowed) return sampleFail("FORBIDDEN", "只有样品创建人或产品部管理者可以删除样品", 403);
  run(db(), "DELETE FROM sample_products WHERE id=?", sampleId);
  return sampleOk({ deleted: true, id: sampleId });
}
