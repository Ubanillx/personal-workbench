import dayjs from "dayjs";
import * as XLSX from "xlsx";
import {
  ORDER_FIELD_DEFINITIONS,
  ORDER_FIELD_HEADER_MATCHERS,
  ORDER_NODE_CATALOG,
  normalizeHeader,
  type OrderNodeSourceKind,
} from "./catalog";
import { computeNodeDue } from "./rules";

/* ------------------------------------------------------------------ 类型 */

export type ParsedSalesOrder = {
  customerContractNo: string;
  poNo: string;
  salespersonName: string;
  customerName: string;
  itemNo: string;
  paymentTerms: string;
  factory: string;
  factoryContractNo: string;
  factoryContractDue: string | null;
  customerContractEtd: string | null;
  specialOps: string;
};

export type ParsedOrderNode = {
  code: string;
  label: string;
  sourceKind: OrderNodeSourceKind;
  rawMark: string;
  remark: string;
  /** 源表标记 / 日期直接推出的状态；日期类节点只有计划日期，不自动判完成 */
  status: "pending" | "done";
  dueDate: string | null;
};

export type ParsedOrderRow = {
  /** 源表行号（1 基） */
  row: number;
  /** 业务主键：客户合同号 + 工厂合同号（缺省用工厂名） */
  key: string;
  order: ParsedSalesOrder;
  nodes: ParsedOrderNode[];
  errors: string[];
  warnings: string[];
};

export type OrderParseResult = {
  sheetName: string;
  headerRow: number | null;
  totalRows: number;
  rows: ParsedOrderRow[];
  missingColumns: string[];
  errors: string[];
  warnings: string[];
};

const MAX_HEADER_SCAN_ROWS = 12;
const HEADER_MIN_MATCHES = 15;

/* ------------------------------------------------------------------ 单元格 */

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return "";
  return String(value)
    .replace(/\u00a0/gu, " ")
    .trim();
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatParts(year: number, month: number, day: number): string | null {
  const formatted = `${year}-${pad2(month)}-${pad2(day)}`;
  const parsed = dayjs(formatted);
  return parsed.isValid() && parsed.format("YYYY-MM-DD") === formatted ? formatted : null;
}

/**
 * 日期统一成 YYYY-MM-DD。
 * SheetJS 的日期单元格给的是「本地零点」的 Date，必须按本地日历取值，不能用 toISOString，
 * 否则东八区会整体退一天（源表 2026-11-10 会变成 2026-11-09）。
 */
export function parseDateCell(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    // Excel 空日期 / 0 值会被序列化成 1899-12-30、1900-01-xx，业务上视为「没有日期」
    if (value.getFullYear() < 2000) return null;
    return formatParts(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (!parsed || parsed.y < 2000) return null;
    return formatParts(parsed.y, parsed.m, parsed.d);
  }
  const raw = text(value);
  if (!raw) return null;
  const ymd = raw.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/u);
  if (ymd) return formatParts(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
  const mdy = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/u);
  if (mdy) return formatParts(Number(mdy[3]), Number(mdy[1]), Number(mdy[2]));
  return null;
}

/* ------------------------------------------------------------------ 表头 */

type HeaderLayout = { rowNumber: number; columns: Map<string, number> };

function matchKey(cell: unknown): { key: string; label: string } | null {
  const normalized = normalizeHeader(cell);
  if (!normalized) return null;
  // 匹配器按标签长度降序，先命中「工厂合同交货期」再命中「工厂」
  const hit = ORDER_FIELD_HEADER_MATCHERS.find((item) => normalized === item.normalized || normalized.startsWith(item.normalized));
  return hit ? { key: hit.key, label: hit.label } : null;
}

function findHeaderRow(sheet: XLSX.WorkSheet, grid: unknown[][]): HeaderLayout | null {
  let best: HeaderLayout | null = null;
  const limit = Math.min(grid.length, MAX_HEADER_SCAN_ROWS);
  for (let index = 0; index < limit; index += 1) {
    const row = grid[index] ?? [];
    const columns = new Map<string, number>();
    row.forEach((cell, columnIndex) => {
      const hit = matchKey(cell);
      if (hit && !columns.has(hit.key)) columns.set(hit.key, columnIndex);
    });
    if (columns.size > (best?.columns.size ?? 0)) best = { rowNumber: index + 1, columns };
  }
  void sheet;
  return best && best.columns.size >= HEADER_MIN_MATCHES ? best : null;
}

/* ------------------------------------------------------------------ 行解析 */

function isBlankRow(row: unknown[]): boolean {
  return row.every((cell) => text(cell) === "");
}

function buildKey(order: ParsedSalesOrder): string {
  return `${order.customerContractNo}\u0000${order.factoryContractNo || order.factory}`;
}

function readNode(
  definition: (typeof ORDER_NODE_CATALOG)[number],
  raw: unknown,
  order: ParsedSalesOrder,
  warnings: string[],
): ParsedOrderNode {
  const cell = text(raw);
  const base: ParsedOrderNode = {
    code: definition.code,
    label: definition.label,
    sourceKind: definition.sourceKind,
    rawMark: cell,
    remark: "",
    status: "pending",
    dueDate: computeNodeDue(definition.anchor, definition.leadDays, {
      factoryDue: order.factoryContractDue,
      customerEtd: order.customerContractEtd,
    }),
  };
  if (!cell) return base;

  if (definition.sourceKind === "date") {
    const due = parseDateCell(raw);
    if (!due) {
      warnings.push(`${definition.label}不是有效日期：${cell}`);
      return base;
    }
    return { ...base, dueDate: due };
  }

  // y / 空 / 备注文本：非空即视为源表已确认完成，备注文本原样保留
  const marked = /^(y|yes|是|✓|√|ok|完成)$/iu.test(cell);
  return {
    ...base,
    status: "done",
    remark: marked ? "" : cell,
  };
}

export function parseOrderTrackingWorkbook(buffer: Buffer): OrderParseResult {
  const empty: OrderParseResult = {
    sheetName: "",
    headerRow: null,
    totalRows: 0,
    rows: [],
    missingColumns: [],
    errors: [],
    warnings: [],
  };
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: "buffer", cellDates: true });
  } catch {
    return { ...empty, errors: ["文件解析失败，请确认是亿星导出的 .xls / .xlsx 跟单表"] };
  }
  const sheetName = workbook.SheetNames[0] ?? "";
  if (!sheetName) return { ...empty, errors: ["文件里没有工作表"] };

  const candidates = [sheetName, ...workbook.SheetNames.slice(1)];
  for (const name of candidates) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: "", blankrows: true });
    const header = findHeaderRow(sheet, grid);
    if (!header) continue;
    return parseWithHeader(name, grid, header);
  }
  return {
    ...empty,
    errors: ["没有找到包含「客户合同号」等字段的表头行（应位于文件前 12 行）"],
  };
}

function parseWithHeader(sheetName: string, grid: unknown[][], header: HeaderLayout): OrderParseResult {
  const missingColumns: string[] = [];
  for (const field of ORDER_FIELD_DEFINITIONS) {
    if (!header.columns.has(field.key)) missingColumns.push(field.label);
  }
  const missingNodes = ORDER_NODE_CATALOG.filter((node) => !header.columns.has(node.code)).map((node) => node.label);

  const errors: string[] = [];
  if (!header.columns.has("customer_contract_no")) {
    return {
      sheetName,
      headerRow: header.rowNumber,
      totalRows: 0,
      rows: [],
      missingColumns,
      errors: ["缺少必需列「客户合同号」，无法导入"],
      warnings: [],
    };
  }

  const warnings: string[] = [];
  if (missingColumns.length) warnings.push(`订单信息缺少列：${missingColumns.join("、")}`);
  if (missingNodes.length) warnings.push(`流程节点缺少列：${missingNodes.join("、")}（这些节点仍会生成，状态为待办）`);

  const rows: ParsedOrderRow[] = [];
  const seen = new Map<string, number>();

  for (let index = header.rowNumber; index < grid.length; index += 1) {
    const row = grid[index] ?? [];
    if (isBlankRow(row)) continue;
    const rowNumber = index + 1;
    const cell = (key: string): unknown => {
      const column = header.columns.get(key);
      return column === undefined ? "" : row[column];
    };
    const order: ParsedSalesOrder = {
      customerContractNo: text(cell("customer_contract_no")),
      poNo: text(cell("po_no")),
      salespersonName: text(cell("salesperson_name")),
      customerName: text(cell("customer_name")),
      itemNo: text(cell("item_no")),
      paymentTerms: text(cell("payment_terms")),
      factory: text(cell("factory")),
      factoryContractNo: text(cell("factory_contract_no")),
      factoryContractDue: parseDateCell(cell("factory_contract_due")),
      customerContractEtd: parseDateCell(cell("customer_contract_etd")),
      specialOps: text(cell("special_ops")),
    };
    const rowErrors: string[] = [];
    const rowWarnings: string[] = [];

    if (!order.customerContractNo) rowErrors.push("客户合同号为空");
    const rawFactoryDue = text(cell("factory_contract_due"));
    if (rawFactoryDue && !order.factoryContractDue) rowErrors.push(`工厂合同交货期不是有效日期：${rawFactoryDue}`);
    const rawEtd = text(cell("customer_contract_etd"));
    if (rawEtd && !order.customerContractEtd) rowErrors.push(`客户合同ETD不是有效日期：${rawEtd}`);
    if (!order.factoryContractDue) rowWarnings.push("缺少工厂合同交货期，时效节点没有截止日");
    if (!order.customerContractEtd) rowWarnings.push("缺少客户合同ETD");

    const key = buildKey(order);
    const firstRow = seen.get(key);
    if (firstRow !== undefined) {
      rowErrors.push(`与第 ${firstRow} 行主键重复（客户合同号 + 工厂合同号），该行未导入`);
    } else if (order.customerContractNo) {
      seen.set(key, rowNumber);
    }

    const nodes = ORDER_NODE_CATALOG.map((definition) => readNode(definition, cell(definition.code), order, rowWarnings));
    rows.push({ row: rowNumber, key, order, nodes, errors: rowErrors, warnings: rowWarnings });
  }

  const invalid = rows.filter((row) => row.errors.length).length;
  if (invalid) warnings.push(`共 ${invalid} 行未通过校验，确认导入时会跳过这些行`);

  return { sheetName, headerRow: header.rowNumber, totalRows: rows.length, rows, missingColumns, errors, warnings };
}
