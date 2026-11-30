import { randomUUID } from "node:crypto";
import { db, hash, now, one, rows, run, type User } from "../db.server";
import { isLeadershipUser } from "./access.server";
import { ORDER_NODE_CATALOG, PRODUCT_NODE_CATALOG, type OrderNodeDefinition } from "./catalog";
import { createCollaborationRequest } from "./collaboration-requests.server";
import { parseOrderTrackingWorkbook, type OrderParseResult, type ParsedOrderNode, type ParsedOrderRow } from "./parse.server";
import { computeNodeDue, type OrderNodeAnchor } from "./rules";
import { orderCollaborationSettings } from "./settings.server";

const BATCH_SIZE = 50;

type Rule = { anchor: OrderNodeAnchor; leadDays: number | null };

export type ImportFailure = { row: number; reasons: string[] };

export type ImportPreviewRow = {
  row: number;
  contract: string;
  factory: string;
  salesperson: string;
  /** 销售员是否匹配到本组织账号（匹配后作为只读监督归属） */
  salespersonMatched: boolean;
  customer: string;
  factoryDue: string | null;
  customerEtd: string | null;
  nodesDone: number;
  nodesTotal: number;
  /** 同合同已被别人先导入：确认导入只会发起协作 / 自动并入 */
  conflictOrg: string | null;
  errors: string[];
  warnings: string[];
};

export type ImportPreview = {
  sheetName: string;
  headerRow: number | null;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  missingColumns: string[];
  warnings: string[];
  errors: string[];
  /** 管理员关闭协作审核时为 true：冲突行确认后直接并入 */
  autoApprove: boolean;
  rows: ImportPreviewRow[];
  failures: ImportFailure[];
};

export type ImportResult = {
  batchId: string;
  sheetName: string;
  totalRows: number;
  successRows: number;
  failedRows: number;
  createdOrders: number;
  updatedOrders: number;
  /** 同合同+工厂已在其他组织存在：不复制订单，只提交协作申请 */
  collaborationRequests: number;
  failures: ImportFailure[];
  warnings: string[];
  duplicateFile: boolean;
};

export type ImportOutcome = { ok: true; data: ImportPreview | ImportResult } | { ok: false; code: string; message: string; status: number };

export function resolveImportOrg(user: User, orgIdInput: string): { orgId: string } | { error: ImportOutcome & { ok: false } } {
  if (isLeadershipUser(user)) {
    return {
      error: { ok: false, code: "FORBIDDEN", message: "领导组为全局只读，不能导入订单", status: 403 },
    };
  }
  const orgId = user.role === "admin" ? orgIdInput.trim() : (user.orgId ?? "");
  if (!orgId) {
    return {
      error: {
        ok: false,
        code: "FORBIDDEN",
        message: user.role === "admin" ? "请选择订单所属组织" : "你还没有加入组织，无法导入订单",
        status: 403,
      },
    };
  }
  const org = one<{ id: string; status: string }>(db(), "SELECT id,status FROM organizations WHERE id=?", orgId);
  if (!org || org.status !== "active") {
    return { error: { ok: false, code: "VALIDATION_ERROR", message: "组织不存在或已解散，不能导入订单", status: 400 } };
  }
  return { orgId };
}

/** 组织内的账号：姓名 → id，销售员列按姓名精确匹配 */
function salespersonIndex(orgId: string): Map<string, { id: string; name: string }> {
  const found = rows<Record<string, unknown>>(db(), "SELECT id, name FROM users WHERE org_id=? AND is_active=1", orgId);
  const index = new Map<string, { id: string; name: string }>();
  for (const row of found) {
    const name = String(row.name ?? "").trim();
    if (name) index.set(name, { id: String(row.id), name });
  }
  return index;
}

function ensureRules(orgId: string): Map<string, Rule> {
  const database = db();
  const stamp = now();
  for (const definition of [...ORDER_NODE_CATALOG, ...PRODUCT_NODE_CATALOG]) {
    run(
      database,
      `INSERT OR IGNORE INTO order_node_rules(id,org_id,node_code,anchor,lead_days,dependency_codes,updated_at)
       VALUES(?,?,?,?,?,?,?)`,
      randomUUID(),
      orgId,
      definition.code,
      definition.anchor,
      definition.leadDays,
      JSON.stringify(definition.dependencies),
      stamp,
    );
  }
  const rules = new Map<string, Rule>();
  for (const row of rows<Record<string, unknown>>(
    database,
    "SELECT node_code AS code, anchor, lead_days AS leadDays FROM order_node_rules WHERE org_id=?",
    orgId,
  )) {
    rules.set(String(row.code), {
      anchor: row.anchor === "factory_due" || row.anchor === "customer_etd" ? row.anchor : null,
      leadDays: row.leadDays === null || row.leadDays === undefined ? null : Number(row.leadDays),
    });
  }
  return rules;
}

function nodeDue(definition: OrderNodeDefinition, rule: Rule | undefined, row: ParsedOrderRow, parsed: ParsedOrderNode): string | null {
  if (definition.sourceKind === "date") return parsed.dueDate;
  return computeNodeDue(rule?.anchor ?? definition.anchor, rule?.leadDays ?? definition.leadDays, {
    factoryDue: row.order.factoryContractDue,
    customerEtd: row.order.customerContractEtd,
  });
}

/* ------------------------------------------------------------------ 预检 */

export function previewOrderImport(user: User, buffer: Buffer, orgIdInput: string): ImportOutcome {
  const org = resolveImportOrg(user, orgIdInput);
  if ("error" in org) return org.error;
  const parsed = parseOrderTrackingWorkbook(buffer);
  if (!parsed.headerRow) {
    return { ok: false, code: "VALIDATION_ERROR", message: parsed.errors[0] ?? "没有识别到表头", status: 400 };
  }
  const people = salespersonIndex(org.orgId);
  const autoApprove = !orderCollaborationSettings().requireReview;
  const rowsOut: ImportPreviewRow[] = parsed.rows.map((row) => {
    const conflict = row.errors.length ? null : findOtherUsersOrder(row, user.id);
    return {
      row: row.row,
      contract: row.order.customerContractNo,
      factory: row.order.factory,
      salesperson: row.order.salespersonName,
      salespersonMatched: Boolean(row.order.salespersonName) && people.has(row.order.salespersonName),
      customer: row.order.customerName,
      factoryDue: row.order.factoryContractDue,
      customerEtd: row.order.customerContractEtd,
      nodesDone: row.nodes.filter((node) => node.status === "done").length,
      nodesTotal: ORDER_NODE_CATALOG.length,
      conflictOrg: conflict ? `${conflict.orgName} · ${conflict.trackerName}` : null,
      errors: row.errors,
      warnings: [
        ...row.warnings,
        ...(row.order.salespersonName && !people.has(row.order.salespersonName)
          ? [`销售员「${row.order.salespersonName}」未匹配到本组织账号，无法关联监督归属（节点仍默认由跟单员负责）`]
          : []),
        ...(conflict
          ? [
              `合同已由「${conflict.orgName} · ${conflict.trackerName}」导入，确认后${
                autoApprove ? "将自动并入协作" : "将提交协作申请（待对方导入人审批）"
              }（不新建订单、不覆盖节点）`,
            ]
          : []),
      ],
    };
  });
  const failures = rowsOut.filter((row) => row.errors.length).map((row) => ({ row: row.row, reasons: row.errors }));
  return {
    ok: true,
    data: {
      sheetName: parsed.sheetName,
      headerRow: parsed.headerRow,
      totalRows: parsed.totalRows,
      validRows: parsed.rows.length - failures.length,
      invalidRows: failures.length,
      missingColumns: parsed.missingColumns,
      warnings: parsed.warnings,
      errors: parsed.errors,
      autoApprove,
      rows: rowsOut,
      failures,
    },
  };
}

/* ------------------------------------------------------------------ 导入 */

type NodeWrite = {
  definition: OrderNodeDefinition;
  parsed: ParsedOrderNode;
  status: string;
  dueDate: string | null;
  remark: string;
  rawMark: string;
};

function nodeWrites(parsed: OrderParseResult["rows"][number], rules: Map<string, Rule>): NodeWrite[] {
  return ORDER_NODE_CATALOG.map((definition) => {
    const parsedNode = parsed.nodes.find((node) => node.code === definition.code);
    const fallback: ParsedOrderNode = {
      code: definition.code,
      label: definition.label,
      sourceKind: definition.sourceKind,
      rawMark: "",
      remark: "",
      status: "pending",
      dueDate: null,
    };
    const current = parsedNode ?? fallback;
    return {
      definition,
      parsed: current,
      status: current.status,
      dueDate: nodeDue(definition, rules.get(definition.code), parsed, current),
      remark: current.remark,
      rawMark: current.rawMark,
    };
  });
}

/** 同一合同+工厂是否已被别人（不限组织）先导入；导入人自己再次导入直接更新 */
function findOtherUsersOrder(row: ParsedOrderRow, userId: string): { id: string; orgName: string; trackerName: string } | null {
  return one<{ id: string; orgName: string; trackerName: string }>(
    db(),
    `SELECT o.id AS id, org.name AS orgName, COALESCE(u.name,'') AS trackerName
       FROM sales_orders o
       JOIN organizations org ON org.id = o.org_id
       LEFT JOIN users u ON u.id = o.created_by
      WHERE o.customer_contract_no=? AND COALESCE(NULLIF(o.factory_contract_no, ''), o.factory, '')=? AND o.created_by<>?
      LIMIT 1`,
    row.order.customerContractNo,
    row.order.factoryContractNo || row.order.factory,
    userId,
  );
}

function upsertOrder(
  user: User,
  orgId: string,
  batchId: string,
  fileName: string,
  sheetName: string,
  row: ParsedOrderRow,
  people: Map<string, { id: string; name: string }>,
): { id: string; created: boolean; salespersonId: string | null } {
  const database = db();
  const stamp = now();
  const salesperson = people.get(row.order.salespersonName) ?? null;
  const existing = one<{ id: string }>(
    database,
    `SELECT id FROM sales_orders
      WHERE org_id=? AND customer_contract_no=? AND COALESCE(NULLIF(factory_contract_no, ''), factory, '')=?`,
    orgId,
    row.order.customerContractNo,
    row.order.factoryContractNo || row.order.factory,
  );
  if (existing) {
    run(
      database,
      `UPDATE sales_orders SET po_no=?, salesperson_name=?, salesperson_id=COALESCE(?, salesperson_id),
              customer_name=?, payment_terms=?, factory=?, factory_contract_no=?, factory_contract_due=?,
              customer_contract_etd=?, special_ops=?, source_file=?, source_sheet=?, source_row=?, import_batch_id=?, updated_at=?
        WHERE id=?`,
      row.order.poNo,
      row.order.salespersonName,
      salesperson?.id ?? null,
      row.order.customerName,
      row.order.paymentTerms,
      row.order.factory,
      row.order.factoryContractNo,
      row.order.factoryContractDue,
      row.order.customerContractEtd,
      row.order.specialOps,
      fileName,
      sheetName,
      row.row,
      batchId,
      stamp,
      existing.id,
    );
    return { id: existing.id, created: false, salespersonId: salesperson?.id ?? null };
  }
  const id = randomUUID();
  run(
    database,
    `INSERT INTO sales_orders(id,org_id,customer_contract_no,po_no,salesperson_name,salesperson_id,customer_name,
            payment_terms,factory,factory_contract_no,factory_contract_due,customer_contract_etd,special_ops,
            progress_percent,source_file,source_sheet,source_row,import_batch_id,created_by,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    orgId,
    row.order.customerContractNo,
    row.order.poNo,
    row.order.salespersonName,
    salesperson?.id ?? null,
    row.order.customerName,
    row.order.paymentTerms,
    row.order.factory,
    row.order.factoryContractNo,
    row.order.factoryContractDue,
    row.order.customerContractEtd,
    row.order.specialOps,
    0,
    fileName,
    sheetName,
    row.row,
    batchId,
    user.id,
    stamp,
    stamp,
  );
  return { id, created: true, salespersonId: salesperson?.id ?? null };
}

function importEvent(database = db(), orderId: string, nodeId: string, code: string, status: string, detail: string): void {
  run(
    database,
    `INSERT INTO order_node_events(id,order_id,node_id,node_code,action,from_status,to_status,actor_id,actor_name,detail,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    randomUUID(),
    orderId,
    nodeId,
    code,
    "import",
    null,
    status,
    null,
    "导入",
    detail,
    now(),
  );
}

function writeNode(orderId: string, write: NodeWrite, salesperson: { id: string | null; name: string }, stamp: string): void {
  const database = db();
  const existing = one<Record<string, unknown>>(
    database,
    `SELECT id, status, due_date AS dueDate, assignee_id AS assigneeId, assignee_name AS assigneeName,
            completed_at AS completedAt, completed_by_name AS completedByName
       FROM order_nodes WHERE order_id=? AND node_code=?`,
    orderId,
    write.definition.code,
  );
  const importedDone = write.status === "done";
  if (!existing) {
    const id = randomUUID();
    const completed = importedDone;
    run(
      database,
      `INSERT INTO order_nodes(id,order_id,node_code,node_name,seq,department,status,is_mounted,assignee_id,assignee_name,
              due_date,completed_at,completed_by,completed_by_name,remark,raw_mark,source_kind,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      orderId,
      write.definition.code,
      write.definition.label,
      write.definition.seq,
      "sales",
      importedDone ? "done" : "pending",
      1,
      salesperson.id,
      salesperson.name,
      write.dueDate,
      completed ? stamp : null,
      null,
      completed ? "导入" : "",
      write.remark,
      write.rawMark,
      write.definition.sourceKind,
      stamp,
    );
    if (completed) importEvent(database, orderId, id, write.definition.code, "done", "源表标记 y / 备注文本");
    return;
  }

  const existingStatus = String(existing.status);
  const existingDue = existing.dueDate === null || existing.dueDate === undefined ? null : String(existing.dueDate);
  const existingCompletedAt = existing.completedAt === null || existing.completedAt === undefined ? null : String(existing.completedAt);
  // 只补不回退：手工完成 / 不适用 / 已改派的节点不会被源表空值覆盖
  const nextStatus = existingStatus === "done" || existingStatus === "skipped" ? existingStatus : importedDone ? "done" : existingStatus;
  const completedAt = existingCompletedAt ?? (nextStatus === "done" ? stamp : null);
  const completedByName = nextStatus !== "done" ? "" : existingCompletedAt ? String(existing.completedByName ?? "导入") : "导入";
  run(
    database,
    `UPDATE order_nodes SET status=?, due_date=?, completed_at=?, completed_by_name=?,
            assignee_name=CASE WHEN assignee_id IS NULL THEN ? ELSE assignee_name END,
            assignee_id=COALESCE(assignee_id, ?), remark=?, raw_mark=?, updated_at=?
      WHERE id=?`,
    nextStatus,
    write.dueDate ?? existingDue,
    completedAt,
    completedByName,
    salesperson.name,
    salesperson.id,
    write.remark,
    write.rawMark,
    stamp,
    String(existing.id),
  );
  if (existingStatus !== "done" && nextStatus === "done") {
    importEvent(database, orderId, String(existing.id), write.definition.code, "done", "源表标记 y / 备注文本");
  }
}

function writeProductMounts(orderId: string, stamp: string): void {
  const database = db();
  for (const definition of PRODUCT_NODE_CATALOG) {
    const exists = one<{ id: string }>(database, "SELECT id FROM order_nodes WHERE order_id=? AND node_code=?", orderId, definition.code);
    if (exists) continue;
    run(
      database,
      `INSERT INTO order_nodes(id,order_id,node_code,node_name,seq,department,status,is_mounted,assignee_id,assignee_name,
              due_date,completed_at,completed_by,completed_by_name,remark,raw_mark,source_kind,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(),
      orderId,
      definition.code,
      definition.label,
      definition.seq,
      "product",
      "pending",
      0,
      null,
      "",
      null,
      null,
      null,
      "",
      "",
      "",
      "manual",
      stamp,
    );
  }
}

function recompute(database = db(), orderId: string): void {
  const stats = one<{ applicable: number; done: number }>(
    database,
    `SELECT SUM(CASE WHEN status<>'skipped' THEN 1 ELSE 0 END) AS applicable,
            SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done
       FROM order_nodes WHERE order_id=? AND department='sales' AND is_mounted=1`,
    orderId,
  );
  const applicable = Number(stats?.applicable ?? 0);
  const done = Number(stats?.done ?? 0);
  run(
    database,
    "UPDATE sales_orders SET progress_percent=?, updated_at=? WHERE id=?",
    applicable ? Math.round((done * 100) / applicable) : 100,
    now(),
    orderId,
  );
}

export function importOrderTracking(user: User, buffer: Buffer, fileName: string, orgIdInput: string): ImportOutcome {
  const org = resolveImportOrg(user, orgIdInput);
  if ("error" in org) return org.error;
  const parsed = parseOrderTrackingWorkbook(buffer);
  if (!parsed.headerRow) {
    return { ok: false, code: "VALIDATION_ERROR", message: parsed.errors[0] ?? "没有识别到表头", status: 400 };
  }
  const database = db();
  const rules = ensureRules(org.orgId);
  const people = salespersonIndex(org.orgId);
  const batchId = randomUUID();
  const fileHash = hash(buffer.toString("base64"));
  const stamp = now();
  const duplicateFile = Boolean(
    one(database, "SELECT id FROM order_import_batches WHERE org_id=? AND file_sha256=? LIMIT 1", org.orgId, fileHash),
  );

  run(
    database,
    `INSERT INTO order_import_batches(id,org_id,file_name,file_sha256,sheet_name,total_rows,success_rows,failed_rows,
            created_orders,updated_orders,failure_json,imported_by,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    batchId,
    org.orgId,
    fileName,
    fileHash,
    parsed.sheetName,
    parsed.totalRows,
    0,
    0,
    0,
    0,
    "[]",
    user.id,
    stamp,
  );

  const failures: ImportFailure[] = parsed.rows.filter((row) => row.errors.length).map((row) => ({ row: row.row, reasons: row.errors }));
  const importable = parsed.rows.filter((row) => !row.errors.length);
  let createdOrders = 0;
  let updatedOrders = 0;
  let successRows = 0;
  let collaborationRequests = 0;
  const warnings = [...parsed.warnings];

  for (let start = 0; start < importable.length; start += BATCH_SIZE) {
    const batch = importable.slice(start, start + BATCH_SIZE);
    let batchCreated = 0;
    let batchUpdated = 0;
    let batchSuccess = 0;
    database.exec("SAVEPOINT order_import_batch");
    try {
      for (const row of batch) {
        const conflict = findOtherUsersOrder(row, user.id);
        if (conflict) {
          const requested = createCollaborationRequest(
            conflict.id,
            user,
            org.orgId,
            `导入文件第 ${row.row} 行：${row.order.customerContractNo}`,
          );
          collaborationRequests += 1;
          warnings.push(
            `第 ${row.row} 行：合同 ${row.order.customerContractNo} 已由「${conflict.orgName} · ${conflict.trackerName}」导入，${
              requested.autoApproved ? "已自动并入协作" : requested.created ? "已提交协作申请（待对方导入人审批）" : "已有协作申请或已并入"
            }，本行未写入`,
          );
          continue;
        }
        const order = upsertOrder(user, org.orgId, batchId, fileName, parsed.sheetName, row, people);
        if (order.created) batchCreated += 1;
        else batchUpdated += 1;
        const writes = nodeWrites(row, rules);
        // 节点责任人默认是跟单员（导入人），不是销售员
        for (const write of writes) {
          writeNode(order.id, write, { id: user.id, name: user.name }, stamp);
        }
        writeProductMounts(order.id, stamp);
        recompute(database, order.id);
        batchSuccess += 1;
      }
      database.exec("RELEASE order_import_batch");
      createdOrders += batchCreated;
      updatedOrders += batchUpdated;
      successRows += batchSuccess;
    } catch (error) {
      database.exec("ROLLBACK TO order_import_batch; RELEASE order_import_batch");
      const reason = error instanceof Error ? error.message : "写入失败";
      for (const row of batch) failures.push({ row: row.row, reasons: [`写入失败：${reason}`] });
    }
  }

  run(
    database,
    "UPDATE order_import_batches SET success_rows=?, failed_rows=?, created_orders=?, updated_orders=?, failure_json=? WHERE id=?",
    successRows,
    failures.length,
    createdOrders,
    updatedOrders,
    JSON.stringify(failures),
    batchId,
  );

  return {
    ok: true,
    data: {
      batchId,
      sheetName: parsed.sheetName,
      totalRows: parsed.totalRows,
      successRows,
      failedRows: failures.length,
      createdOrders,
      updatedOrders,
      collaborationRequests,
      failures,
      warnings: [...warnings, ...(duplicateFile ? ["该文件之前导入过，本次按「只补不回退」更新"] : [])],
      duplicateFile,
    },
  };
}
