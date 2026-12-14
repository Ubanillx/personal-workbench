import { randomUUID } from "node:crypto";
import { db, hash, now, one, rows, run, type User } from "../db.server";
import { isLeadershipUser } from "./access.server";
import { ORDER_NODE_CATALOG, PRODUCT_NODE_CATALOG, type OrderNodeDefinition } from "./catalog";
import { createCollaborationRequest } from "./collaboration-requests.server";
import { parseOrderTrackingWorkbook, type OrderParseResult, type ParsedOrderNode, type ParsedOrderRow } from "./parse.server";
import { ensureOrderNodeRules, recomputeOrderDueDates } from "./rule-store.server";
import { orderCollaborationSettings } from "./settings.server";
import { syncSampleLinksForOrder, sampleLinkCandidates, type SampleLinkCandidate } from "../sample-tracking/store.server";

const BATCH_SIZE = 50;

export type ImportFailure = { row: number; reasons: string[] };

/** 导入确认时由前端逐行提交的样品选择；replaceItemNo 只在订单已有不同货号时需要 */
export type ManualSampleLink = { sampleId: string; replaceItemNo: boolean };

export type UnlinkedImportRow = { row: number; contract: string; factory: string; reason: string };

export type ImportPreviewRow = {
  row: number;
  contract: string;
  factory: string;
  salesperson: string;
  /** 销售员是否匹配到本组织账号（匹配后作为只读监督归属） */
  salespersonMatched: boolean;
  customer: string;
  itemNo: string;
  /** 同货号已有样品的数量：大于 0 时确认导入会自动关联 */
  matchedSampleCount: number;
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
  /** 全部启用组织的样品候选（含已关联的，支持一货多单），供没有自动匹配的行手动选择 */
  sampleCandidates: SampleLinkCandidate[];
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
  /** 本次通过手动选择建立的样品关联数量 */
  manualLinks: number;
  /** 没有自动匹配、也没有手动选择样品的行 */
  unlinkedRows: UnlinkedImportRow[];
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

/** 手动日期节点由源表直接给日期；自动时效节点先写 null，写完整单后统一按规则重算 */
function nodeDue(definition: OrderNodeDefinition, parsed: ParsedOrderNode): string | null {
  return definition.sourceKind === "date" ? parsed.dueDate : null;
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
  const itemNos = [...new Set(parsed.rows.map((row) => row.order.itemNo).filter(Boolean))];
  const matchedByItem = new Map<string, number>();
  if (itemNos.length) {
    for (const row of rows<{ itemNo: string; n: number }>(
      db(),
      `SELECT item_no AS itemNo, COUNT(*) AS n FROM sample_products
        WHERE item_no IN (${itemNos.map(() => "?").join(",")}) GROUP BY item_no`,
      ...itemNos,
    )) {
      matchedByItem.set(String(row.itemNo), Number(row.n));
    }
  }
  const rowsOut: ImportPreviewRow[] = parsed.rows.map((row) => {
    const conflict = row.errors.length ? null : findOtherUsersOrder(row, user.id);
    const matchedSampleCount = row.order.itemNo ? (matchedByItem.get(row.order.itemNo) ?? 0) : 0;
    return {
      row: row.row,
      contract: row.order.customerContractNo,
      factory: row.order.factory,
      salesperson: row.order.salespersonName,
      salespersonMatched: Boolean(row.order.salespersonName) && people.has(row.order.salespersonName),
      customer: row.order.customerName,
      itemNo: row.order.itemNo,
      matchedSampleCount,
      factoryDue: row.order.factoryContractDue,
      customerEtd: row.order.customerContractEtd,
      nodesDone: row.nodes.filter((node) => node.status === "done").length,
      nodesTotal: ORDER_NODE_CATALOG.length,
      conflictOrg: conflict ? `${conflict.orgName} · ${conflict.trackerName}` : null,
      errors: row.errors,
      warnings: [
        ...row.warnings,
        ...(row.order.itemNo && !matchedSampleCount ? ["货号未匹配到产品部样品，可在确认前手动选择一张样品"] : []),
        ...(!row.order.itemNo ? ["未填写货号，可在确认前手动选择一张样品（已关联过的也可继续选择）"] : []),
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
      sampleCandidates: sampleLinkCandidates(),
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

function nodeWrites(parsed: OrderParseResult["rows"][number]): NodeWrite[] {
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
      dueDate: nodeDue(definition, current),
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
              customer_name=?, item_no=CASE WHEN ?<>'' THEN ? ELSE item_no END, payment_terms=?, factory=?, factory_contract_no=?, factory_contract_due=?,
              customer_contract_etd=?, special_ops=?, source_file=?, source_sheet=?, source_row=?, import_batch_id=?, updated_at=?
        WHERE id=?`,
      row.order.poNo,
      row.order.salespersonName,
      salesperson?.id ?? null,
      row.order.customerName,
      row.order.itemNo,
      row.order.itemNo,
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
            item_no,payment_terms,factory,factory_contract_no,factory_contract_due,customer_contract_etd,special_ops,
            progress_percent,source_file,source_sheet,source_row,import_batch_id,created_by,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    orgId,
    row.order.customerContractNo,
    row.order.poNo,
    row.order.salespersonName,
    salesperson?.id ?? null,
    row.order.customerName,
    row.order.itemNo,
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

export function importOrderTracking(
  user: User,
  buffer: Buffer,
  fileName: string,
  orgIdInput: string,
  sampleLinks?: Map<number, ManualSampleLink>,
): ImportOutcome {
  const org = resolveImportOrg(user, orgIdInput);
  if ("error" in org) return org.error;
  const parsed = parseOrderTrackingWorkbook(buffer);
  if (!parsed.headerRow) {
    return { ok: false, code: "VALIDATION_ERROR", message: parsed.errors[0] ?? "没有识别到表头", status: 400 };
  }
  const database = db();
  ensureOrderNodeRules(org.orgId);
  const people = salespersonIndex(org.orgId);

  // 手动选择的样品先整体校验：行号对应文件行，样品必须存在且所属组织未解散
  const selectedIds = [...new Set([...(sampleLinks?.values() ?? [])].map((item) => item.sampleId))];
  const selectedSamples = new Map<string, { id: string; itemNo: string }>();
  if (selectedIds.length) {
    for (const row of rows<{ id: string; itemNo: string; orgId: string; orgStatus: string }>(
      database,
      `SELECT s.id AS id, s.item_no AS itemNo, s.org_id AS orgId, org.status AS orgStatus
         FROM sample_products s JOIN organizations org ON org.id = s.org_id
        WHERE s.id IN (${selectedIds.map(() => "?").join(",")})`,
      ...selectedIds,
    )) {
      if (String(row.orgStatus) !== "active") continue;
      selectedSamples.set(String(row.id), { id: String(row.id), itemNo: String(row.itemNo) });
    }
    for (const [rowNumber, selection] of sampleLinks ?? []) {
      if (!selectedSamples.has(selection.sampleId)) {
        return {
          ok: false,
          code: "VALIDATION_ERROR",
          message: `第 ${rowNumber} 行选择的样品不存在或所属组织已解散，请重新选择`,
          status: 400,
        };
      }
    }
  }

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
  let successfulRows = 0;
  let collaborationRequests = 0;
  let manualLinks = 0;
  const unlinkedRows: UnlinkedImportRow[] = [];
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
        // 货号是样品表与跟单表的关联媒介：导入后立即建立/刷新关联
        let autoLinked = syncSampleLinksForOrder(database, order.id, row.order.itemNo) > 0;
        const selection = sampleLinks?.get(row.row);
        if (selection) {
          const sample = selectedSamples.get(selection.sampleId)!;
          // 无货号直接回填；有货号时只有导入人明确选择「替换」才改，否则保留原货号
          const nextItemNo = !row.order.itemNo || selection.replaceItemNo ? sample.itemNo : row.order.itemNo;
          if (nextItemNo !== row.order.itemNo) {
            run(database, "UPDATE sales_orders SET item_no=?, updated_at=? WHERE id=?", nextItemNo, stamp, order.id);
            autoLinked = syncSampleLinksForOrder(database, order.id, nextItemNo) > 0;
          }
          run(database, "DELETE FROM sample_order_links WHERE order_id=? AND source='manual'", order.id);
          run(
            database,
            "INSERT OR IGNORE INTO sample_order_links(sample_id,order_id,source,matched_at) VALUES(?,?,'manual',?)",
            sample.id,
            order.id,
            stamp,
          );
          manualLinks += 1;
        } else if (!autoLinked) {
          unlinkedRows.push({
            row: row.row,
            contract: row.order.customerContractNo,
            factory: row.order.factory,
            reason: row.order.itemNo ? "货号未匹配到产品部样品" : "未填写货号且未选择样品",
          });
        }
        const writes = nodeWrites(row);
        // 节点责任人默认是跟单员（导入人），不是销售员
        for (const write of writes) {
          writeNode(order.id, write, { id: user.id, name: user.name }, stamp);
        }
        writeProductMounts(order.id, stamp);
        // 节点写完才能解析「上游节点完成日」这类锚点，统一在这一步落截止日
        recomputeOrderDueDates(database, order.id);
        recompute(database, order.id);
        batchSuccess += 1;
      }
      database.exec("RELEASE order_import_batch");
      createdOrders += batchCreated;
      updatedOrders += batchUpdated;
      successfulRows += batchSuccess;
    } catch (error) {
      database.exec("ROLLBACK TO order_import_batch; RELEASE order_import_batch");
      const reason = error instanceof Error ? error.message : "写入失败";
      for (const row of batch) failures.push({ row: row.row, reasons: [`写入失败：${reason}`] });
    }
  }

  run(
    database,
    "UPDATE order_import_batches SET success_rows=?, failed_rows=?, created_orders=?, updated_orders=?, failure_json=? WHERE id=?",
    successfulRows,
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
      successRows: successfulRows,
      failedRows: failures.length,
      createdOrders,
      updatedOrders,
      collaborationRequests,
      manualLinks,
      unlinkedRows,
      failures,
      warnings: [...warnings, ...(duplicateFile ? ["该文件之前导入过，本次按「只补不回退」更新"] : [])],
      duplicateFile,
    },
  };
}

export type ManualOrderInput = {
  customerContractNo: string;
  poNo?: string;
  salespersonName?: string;
  customerName?: string;
  itemNo?: string;
  paymentTerms?: string;
  factory?: string;
  factoryContractNo?: string;
  factoryContractDue?: string | null;
  customerContractEtd?: string | null;
  specialOps?: string;
};

export type ManualOrderOutcome =
  { ok: true; data: { id: string; contract: string; itemNo: string } } | { ok: false; code: string; message: string; status: number };

function validManualDate(value: string | null | undefined): boolean {
  if (!value) return true;
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(new Date(`${value}T00:00:00`).getTime());
}

/** 手动新建订单：建订单头 + 27 个待办节点 + 产品部挂载位，并按货号补齐样品关联 */
export function createOrderManually(user: User, input: ManualOrderInput, orgIdInput: string): ManualOrderOutcome {
  if (isLeadershipUser(user)) return { ok: false, code: "FORBIDDEN", message: "领导组为全局只读，不能新建订单", status: 403 };
  const orgId = user.role === "admin" ? orgIdInput.trim() : (user.orgId ?? "");
  if (!orgId) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: user.role === "admin" ? "请选择订单所属组织" : "你还没有加入组织，无法新建订单",
      status: 403,
    };
  }
  const org = one<{ id: string; status: string }>(db(), "SELECT id,status FROM organizations WHERE id=?", orgId);
  if (!org || org.status !== "active") return { ok: false, code: "VALIDATION_ERROR", message: "组织不存在或已解散", status: 400 };

  const contract = input.customerContractNo.trim();
  if (!contract) return { ok: false, code: "VALIDATION_ERROR", message: "客户合同号不能为空", status: 400 };
  if (!validManualDate(input.factoryContractDue) || !validManualDate(input.customerContractEtd)) {
    return { ok: false, code: "VALIDATION_ERROR", message: "日期格式应为 YYYY-MM-DD", status: 400 };
  }
  const factory = (input.factory ?? "").trim();
  const factoryContractNo = (input.factoryContractNo ?? "").trim();
  const existing = one<{ id: string }>(
    db(),
    `SELECT id FROM sales_orders WHERE org_id=? AND customer_contract_no=?
      AND COALESCE(NULLIF(factory_contract_no, ''), factory, '')=?`,
    orgId,
    contract,
    factoryContractNo || factory,
  );
  if (existing) {
    return { ok: false, code: "ORDER_EXISTS", message: "该客户合同号 + 工厂的订单已存在，请直接打开编辑", status: 400 };
  }

  const salespersonName = (input.salespersonName ?? "").trim();
  const salesperson = salespersonName
    ? one<{ id: string; name: string }>(
        db(),
        "SELECT id,name FROM users WHERE org_id=? AND name=? AND is_active=1 LIMIT 1",
        orgId,
        salespersonName,
      )
    : null;
  const people = new Map<string, { id: string; name: string }>();
  if (salesperson) people.set(salespersonName, salesperson);

  const row: ParsedOrderRow = {
    row: 0,
    key: `${contract}\u0000${factoryContractNo || factory}`,
    order: {
      customerContractNo: contract,
      poNo: (input.poNo ?? "").trim(),
      salespersonName,
      customerName: (input.customerName ?? "").trim(),
      itemNo: (input.itemNo ?? "").trim(),
      paymentTerms: (input.paymentTerms ?? "").trim(),
      factory,
      factoryContractNo,
      factoryContractDue: input.factoryContractDue ?? null,
      customerContractEtd: input.customerContractEtd ?? null,
      specialOps: (input.specialOps ?? "").trim(),
    },
    nodes: [],
    errors: [],
    warnings: [],
  };

  const database = db();
  const stamp = now();
  ensureOrderNodeRules(orgId);
  database.exec("SAVEPOINT order_manual_create");
  try {
    const order = upsertOrder(user, orgId, "", "手动新建", "", row, people);
    const writes: NodeWrite[] = ORDER_NODE_CATALOG.map((definition) => ({
      definition,
      parsed: {
        code: definition.code,
        label: definition.label,
        sourceKind: definition.sourceKind,
        rawMark: "",
        remark: "",
        status: "pending",
        dueDate: null,
      },
      status: "pending",
      dueDate: null,
      remark: "",
      rawMark: "",
    }));
    for (const write of writes) writeNode(order.id, write, { id: user.id, name: user.name }, stamp);
    writeProductMounts(order.id, stamp);
    recomputeOrderDueDates(database, order.id);
    recompute(database, order.id);
    syncSampleLinksForOrder(database, order.id, row.order.itemNo);
    database.exec("RELEASE order_manual_create");
    return { ok: true, data: { id: order.id, contract, itemNo: row.order.itemNo } };
  } catch (error) {
    database.exec("ROLLBACK TO order_manual_create; RELEASE order_manual_create");
    throw error;
  }
}
