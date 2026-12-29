import { randomUUID } from "node:crypto";
import { db, hash, now, one, run, type User } from "../db.server";
import { isLeadershipUser } from "../order-tracking/access.server";
import { SAMPLE_NODE_CATALOG } from "./catalog";
import { parseSampleWorkbook, type ParsedSampleRow } from "./parse.server";
import { recomputeAnchorDue, sampleVisibilityClause, syncOrderLinksForSample } from "./store.server";

export type SampleImportFailure = { row: number; reasons: string[] };

export type SamplePreviewRow = {
  row: number;
  itemNo: string;
  sampleType: string;
  designer: string;
  factory: string;
  color: string;
  nodesDone: number;
  nodesTotal: number;
  existing: boolean;
  /** 当前库里同货号同工厂订单数：确认导入后会全部关联 */
  linkedOrders: number;
  errors: string[];
};

export type SampleImportPreview = {
  sheetName: string;
  headerRow: number | null;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  missingColumns: string[];
  warnings: string[];
  errors: string[];
  rows: SamplePreviewRow[];
  failures: SampleImportFailure[];
  duplicateFile: boolean;
};

export type SampleImportResult = {
  batchId: string;
  sheetName: string;
  totalRows: number;
  successRows: number;
  failedRows: number;
  createdSamples: number;
  updatedSamples: number;
  linkedOrders: number;
  failures: SampleImportFailure[];
  warnings: string[];
  duplicateFile: boolean;
};

export type SampleImportOutcome =
  { ok: true; data: SampleImportPreview | SampleImportResult } | { ok: false; code: string; message: string; status: number };

function resolveSampleOrg(user: User, orgIdInput: string): { orgId: string } | { error: SampleImportOutcome } {
  if (isLeadershipUser(user)) {
    return { error: { ok: false, code: "FORBIDDEN", message: "领导组为全局只读，不能导入样品表", status: 403 } };
  }
  const orgId = user.role === "admin" ? orgIdInput.trim() : (user.orgId ?? "");
  if (!orgId) {
    return {
      error: {
        ok: false,
        code: "FORBIDDEN",
        message: user.role === "admin" ? "请选择样品所属组织" : "你还没有加入组织，无法导入样品表",
        status: 403,
      },
    };
  }
  const org = one<{ id: string; status: string }>(db(), "SELECT id,status FROM organizations WHERE id=?", orgId);
  if (!org || org.status !== "active") {
    return { error: { ok: false, code: "VALIDATION_ERROR", message: "组织不存在或已解散，不能导入样品表", status: 400 } };
  }
  return { orgId };
}

function duplicateFileHash(orgId: string, fileHash: string): boolean {
  return Boolean(one(db(), "SELECT id FROM sample_import_batches WHERE org_id=? AND file_sha256=? LIMIT 1", orgId, fileHash));
}

function existingSample(user: User, orgId: string, itemNo: string, factory: string): { id: string; visible: boolean } | null {
  const row = one<{ id: string }>(
    db(),
    "SELECT id FROM sample_products WHERE org_id=? AND item_no=? AND factory=?",
    orgId,
    itemNo,
    factory,
  );
  if (!row) return null;
  const scope = sampleVisibilityClause(user);
  const visible = Boolean(
    one(db(), `SELECT s.id FROM sample_products s WHERE s.id=? AND ${scope.clause}`, String(row.id), ...scope.params),
  );
  return { id: String(row.id), visible };
}

const HIDDEN_OWNER_ERROR = "该样品由其他成员跟进，无法导入更新";

function linkedOrderCount(itemNo: string, factory: string): number {
  if (!factory.trim()) return 0;
  return Number(
    one<{ n: number }>(db(), "SELECT COUNT(*) AS n FROM sales_orders WHERE item_no=? AND trim(factory)=?", itemNo, factory.trim())?.n ?? 0,
  );
}

export function previewSampleImport(user: User, buffer: Buffer, orgIdInput: string): SampleImportOutcome {
  const org = resolveSampleOrg(user, orgIdInput);
  if ("error" in org) return org.error;
  const parsed = parseSampleWorkbook(buffer);
  if (!parsed.headerRow) {
    return { ok: false, code: "VALIDATION_ERROR", message: parsed.errors[0] ?? "没有识别到表头", status: 400 };
  }
  const duplicateFile = duplicateFileHash(org.orgId, hash(buffer.toString("base64")));
  const rowsPreview: SamplePreviewRow[] = parsed.rows.map((row) => {
    const found = existingSample(user, org.orgId, row.sample.itemNo, row.sample.factory);
    const errors = found && !found.visible ? [...row.errors, HIDDEN_OWNER_ERROR] : row.errors;
    return {
      row: row.row,
      itemNo: row.sample.itemNo,
      sampleType: row.sample.sampleType,
      designer: row.sample.designer,
      factory: row.sample.factory,
      color: row.sample.color,
      nodesDone: row.nodes.filter((node) => node.status === "done").length,
      nodesTotal: row.nodes.length,
      existing: Boolean(found),
      linkedOrders: row.sample.itemNo && !errors.length ? linkedOrderCount(row.sample.itemNo, row.sample.factory) : 0,
      errors,
    };
  });
  const failures = rowsPreview.filter((row) => row.errors.length).map((row) => ({ row: row.row, reasons: row.errors }));
  return {
    ok: true,
    data: {
      sheetName: parsed.sheetName,
      headerRow: parsed.headerRow,
      totalRows: parsed.totalRows,
      validRows: rowsPreview.filter((row) => !row.errors.length).length,
      invalidRows: failures.length,
      missingColumns: parsed.missingColumns,
      warnings: [...parsed.warnings, ...(duplicateFile ? ["该文件之前已导入过，确认后会按「只补不回退」更新"] : [])],
      errors: parsed.errors,
      rows: rowsPreview,
      failures,
      duplicateFile,
    },
  };
}

function upsertSample(
  user: User,
  orgId: string,
  batchId: string,
  fileName: string,
  sheetName: string,
  row: ParsedSampleRow,
): { id: string; created: boolean; linked: number } {
  const database = db();
  const stamp = now();
  const existing = one<{ id: string }>(
    database,
    "SELECT id FROM sample_products WHERE org_id=? AND item_no=? AND factory=?",
    orgId,
    row.sample.itemNo,
    row.sample.factory,
  );
  let id: string;
  let created = false;
  if (existing) {
    id = String(existing.id);
    run(
      database,
      `UPDATE sample_products SET
         sample_type=CASE WHEN ?<>'' THEN ? ELSE sample_type END,
         designer=CASE WHEN ?<>'' THEN ? ELSE designer END,
         image_url=CASE WHEN ?<>'' THEN ? ELSE image_url END,
         factory=CASE WHEN ?<>'' THEN ? ELSE factory END,
         color=CASE WHEN ?<>'' THEN ? ELSE color END,
         planned_sample_date=COALESCE(?, planned_sample_date),
         required_sample_date=COALESCE(?, required_sample_date),
         source_file=?, source_sheet=?, source_row=?, import_batch_id=?, updated_at=?
       WHERE id=?`,
      row.sample.sampleType,
      row.sample.sampleType,
      row.sample.designer,
      row.sample.designer,
      row.sample.imageUrl,
      row.sample.imageUrl,
      row.sample.factory,
      row.sample.factory,
      row.sample.color,
      row.sample.color,
      row.sample.plannedSampleDate,
      row.sample.requiredSampleDate,
      fileName,
      sheetName,
      row.row,
      batchId,
      stamp,
      id,
    );
  } else {
    id = randomUUID();
    created = true;
    run(
      database,
      `INSERT INTO sample_products(id,org_id,item_no,sample_type,designer,image_url,factory,color,
              planned_sample_date,required_sample_date,source_file,source_sheet,source_row,import_batch_id,created_by,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      orgId,
      row.sample.itemNo,
      row.sample.sampleType,
      row.sample.designer,
      row.sample.imageUrl,
      row.sample.factory,
      row.sample.color,
      row.sample.plannedSampleDate,
      row.sample.requiredSampleDate,
      fileName,
      sheetName,
      row.row,
      batchId,
      user.id,
      stamp,
      stamp,
    );
  }

  for (const parsedNode of row.nodes) {
    const definition = SAMPLE_NODE_CATALOG.find((item) => item.code === parsedNode.code);
    if (!definition) continue;
    const node = one<{ id: string; status: string }>(
      database,
      "SELECT id, status FROM sample_nodes WHERE sample_id=? AND node_code=?",
      id,
      parsedNode.code,
    );
    if (!node) {
      const nodeId = randomUUID();
      const done = parsedNode.status === "done";
      run(
        database,
        `INSERT INTO sample_nodes(id,sample_id,node_code,node_name,seq,status,due_date,completed_at,completed_by,
                completed_by_name,remark,source_kind,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        nodeId,
        id,
        definition.code,
        definition.label,
        definition.seq,
        done ? "done" : "pending",
        parsedNode.dueDate,
        done ? stamp : null,
        null,
        done ? "导入" : "",
        parsedNode.remark,
        "mark",
        stamp,
      );
      if (done) {
        run(
          database,
          `INSERT INTO sample_node_events(id,sample_id,node_id,node_code,action,from_status,to_status,actor_id,actor_name,detail,created_at)
           VALUES(?,?,?,?,'import',NULL,'done',NULL,'导入','源表标记完成',?)`,
          randomUUID(),
          id,
          nodeId,
          definition.code,
          stamp,
        );
      }
      continue;
    }
    // 只补不回退：手工完成 / 已跳过 / 手工填过的截止日不被源表空值覆盖
    const current = String(node.status);
    const done = parsedNode.status === "done";
    if (current === "done" || current === "skipped") {
      run(
        database,
        "UPDATE sample_nodes SET due_date=COALESCE(due_date, ?), updated_at=? WHERE id=?",
        parsedNode.dueDate,
        stamp,
        String(node.id),
      );
      continue;
    }
    if (done) {
      run(
        database,
        `UPDATE sample_nodes SET status='done', completed_at=?, completed_by_name='导入', remark=?, due_date=COALESCE(?, due_date), updated_at=?
          WHERE id=?`,
        stamp,
        parsedNode.remark,
        parsedNode.dueDate,
        stamp,
        String(node.id),
      );
      run(
        database,
        `INSERT INTO sample_node_events(id,sample_id,node_id,node_code,action,from_status,to_status,actor_id,actor_name,detail,created_at)
         VALUES(?,?,?,?,'import',?,'done',NULL,'导入','源表标记完成',?)`,
        randomUUID(),
        id,
        String(node.id),
        definition.code,
        current,
        stamp,
      );
    } else {
      run(
        database,
        "UPDATE sample_nodes SET due_date=COALESCE(?, due_date), updated_at=? WHERE id=?",
        parsedNode.dueDate,
        stamp,
        String(node.id),
      );
    }
  }

  recomputeAnchorDue(database, id);
  const linked = syncOrderLinksForSample(database, id, row.sample.itemNo);
  return { id, created, linked };
}

export function importSampleWorkbook(user: User, buffer: Buffer, fileName: string, orgIdInput: string): SampleImportOutcome {
  const org = resolveSampleOrg(user, orgIdInput);
  if ("error" in org) return org.error;
  const parsed = parseSampleWorkbook(buffer);
  if (!parsed.headerRow) {
    return { ok: false, code: "VALIDATION_ERROR", message: parsed.errors[0] ?? "没有识别到表头", status: 400 };
  }
  const database = db();
  const batchId = randomUUID();
  const fileHash = hash(buffer.toString("base64"));
  const duplicateFile = duplicateFileHash(org.orgId, fileHash);
  const stamp = now();
  run(
    database,
    `INSERT INTO sample_import_batches(id,org_id,file_name,file_sha256,sheet_name,total_rows,success_rows,failed_rows,
            created_samples,updated_samples,linked_orders,failure_json,imported_by,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    batchId,
    org.orgId,
    fileName,
    fileHash,
    parsed.sheetName,
    0,
    0,
    0,
    0,
    0,
    0,
    "[]",
    user.id,
    stamp,
  );

  let successRows = 0;
  let createdSamples = 0;
  let updatedSamples = 0;
  let linkedOrders = 0;
  const failures: SampleImportFailure[] = [];
  for (const row of parsed.rows) {
    if (row.errors.length) {
      failures.push({ row: row.row, reasons: row.errors });
      continue;
    }
    const found = existingSample(user, org.orgId, row.sample.itemNo, row.sample.factory);
    if (found && !found.visible) {
      failures.push({ row: row.row, reasons: [HIDDEN_OWNER_ERROR] });
      continue;
    }
    database.exec("SAVEPOINT sample_import_row");
    try {
      const result = upsertSample(user, org.orgId, batchId, fileName, parsed.sheetName, row);
      database.exec("RELEASE sample_import_row");
      successRows += 1;
      if (result.created) createdSamples += 1;
      else updatedSamples += 1;
      linkedOrders += result.linked;
    } catch (error) {
      database.exec("ROLLBACK TO sample_import_row; RELEASE sample_import_row");
      failures.push({ row: row.row, reasons: [error instanceof Error ? error.message : "写入失败"] });
    }
  }
  run(
    database,
    `UPDATE sample_import_batches SET total_rows=?, success_rows=?, failed_rows=?, created_samples=?, updated_samples=?,
            linked_orders=?, failure_json=? WHERE id=?`,
    parsed.totalRows,
    successRows,
    failures.length,
    createdSamples,
    updatedSamples,
    linkedOrders,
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
      createdSamples,
      updatedSamples,
      linkedOrders,
      failures,
      warnings: [...parsed.warnings, ...(duplicateFile ? ["该文件之前已导入过，已按「只补不回退」更新"] : [])],
      duplicateFile,
    },
  };
}
