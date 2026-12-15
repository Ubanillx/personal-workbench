import * as XLSX from "xlsx";
import { parseDateCell } from "../order-tracking/parse.server";
import {
  SAMPLE_FIELD_DEFINITIONS,
  SAMPLE_HEADER_MATCHERS,
  SAMPLE_NODE_CATALOG,
  normalizeSampleHeader,
  sampleNodeDue,
  type SampleNodeDefinition,
} from "./catalog";

export type ParsedSample = {
  sampleType: string;
  designer: string;
  imageUrl: string;
  itemNo: string;
  factory: string;
  color: string;
  plannedSampleDate: string | null;
  requiredSampleDate: string | null;
};

export type ParsedSampleNode = {
  code: string;
  label: string;
  status: "pending" | "done";
  remark: string;
  dueDate: string | null;
};

export type ParsedSampleRow = {
  row: number;
  key: string;
  sample: ParsedSample;
  nodes: ParsedSampleNode[];
  errors: string[];
};

export type SampleParseResult = {
  sheetName: string;
  headerRow: number | null;
  totalRows: number;
  rows: ParsedSampleRow[];
  missingColumns: string[];
  warnings: string[];
  errors: string[];
};

const MAX_HEADER_SCAN_ROWS = 12;
const HEADER_MIN_MATCHES = 10;

type HeaderLayout = { rowNumber: number; columns: Map<string, number> };

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return "";
  return String(value)
    .replace(/\u00a0/gu, " ")
    .trim();
}

function matchKey(cell: unknown): { key: string; label: string } | null {
  const normalized = normalizeSampleHeader(cell);
  if (!normalized) return null;
  const hit = SAMPLE_HEADER_MATCHERS.find((item) => normalized === item.normalized || normalized.startsWith(item.normalized));
  return hit ? { key: hit.key, label: hit.label } : null;
}

function findHeaderRow(grid: unknown[][]): HeaderLayout | null {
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
  return best && best.columns.size >= HEADER_MIN_MATCHES ? best : null;
}

function isBlankRow(row: unknown[]): boolean {
  return row.every((cell) => text(cell) === "");
}

function readNode(definition: SampleNodeDefinition, raw: unknown, requiredSampleDate: string | null): ParsedSampleNode {
  const cell = text(raw);
  const dueDate = sampleNodeDue(definition, requiredSampleDate);
  if (!cell) return { code: definition.code, label: definition.label, status: "pending", remark: "", dueDate };
  const marked = /^(y|yes|是|✓|√|ok|完成|已到样|已到位)$/iu.test(cell);
  return {
    code: definition.code,
    label: definition.label,
    status: "done",
    remark: marked ? "" : cell,
    dueDate,
  };
}

export function parseSampleWorkbook(buffer: Buffer): SampleParseResult {
  const empty: SampleParseResult = {
    sheetName: "",
    headerRow: null,
    totalRows: 0,
    rows: [],
    missingColumns: [],
    warnings: [],
    errors: [],
  };
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: "buffer", cellDates: true });
  } catch {
    return { ...empty, errors: ["文件解析失败，请确认是《样品跟进流程》.xls / .xlsx"] };
  }
  const sheetName = workbook.SheetNames[0] ?? "";
  if (!sheetName) return { ...empty, errors: ["文件里没有工作表"] };

  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: "", blankrows: true });
    const header = findHeaderRow(grid);
    if (!header) continue;
    return parseWithHeader(name, grid, header);
  }
  return { ...empty, errors: ["没有找到包含「货号」「样品类型」等字段的表头行（应位于文件前 12 行）"] };
}

function parseWithHeader(sheetName: string, grid: unknown[][], header: HeaderLayout): SampleParseResult {
  const missingColumns = SAMPLE_FIELD_DEFINITIONS.filter((field) => !header.columns.has(field.key)).map((field) => field.label);
  const warnings: string[] = [];
  if (!header.columns.has("item_no")) {
    return {
      sheetName,
      headerRow: header.rowNumber,
      totalRows: 0,
      rows: [],
      missingColumns,
      warnings,
      errors: ["缺少必需列「货号」，无法导入"],
    };
  }
  const missingNodes = SAMPLE_NODE_CATALOG.filter((node) => !header.columns.has(node.code)).map((node) => node.label);
  if (missingColumns.length) warnings.push(`基础信息缺少列：${missingColumns.join("、")}`);
  if (missingNodes.length) warnings.push(`流程节点缺少列：${missingNodes.join("、")}（这些节点仍会生成，状态为待办）`);

  const rows: ParsedSampleRow[] = [];
  const seen = new Map<string, number>();
  for (let index = header.rowNumber; index < grid.length; index += 1) {
    const row = grid[index] ?? [];
    if (isBlankRow(row)) continue;
    const rowNumber = index + 1;
    const cell = (key: string): unknown => {
      const column = header.columns.get(key);
      return column === undefined ? "" : row[column];
    };
    const sample: ParsedSample = {
      sampleType: text(cell("sample_type")),
      designer: text(cell("designer")),
      imageUrl: text(cell("product_image")),
      itemNo: text(cell("item_no")),
      factory: text(cell("factory")),
      color: text(cell("color")),
      plannedSampleDate: parseDateCell(cell("planned_sample_date")),
      requiredSampleDate: parseDateCell(cell("required_sample_date")),
    };
    const errors: string[] = [];
    if (!sample.itemNo) errors.push("货号为空");
    const rawPlanned = text(cell("planned_sample_date"));
    if (rawPlanned && !sample.plannedSampleDate) errors.push(`安排打样时间不是有效日期：${rawPlanned}`);
    const rawRequired = text(cell("required_sample_date"));
    if (rawRequired && !sample.requiredSampleDate) errors.push(`要求到样时间不是有效日期：${rawRequired}`);

    if (sample.itemNo) {
      const key = JSON.stringify([sample.itemNo, sample.factory]);
      const firstRow = seen.get(key);
      if (firstRow !== undefined) errors.push(`与第 ${firstRow} 行货号和工厂重复，该行未导入`);
      else seen.set(key, rowNumber);
    }

    rows.push({
      row: rowNumber,
      key: sample.itemNo,
      sample,
      nodes: SAMPLE_NODE_CATALOG.map((definition) => readNode(definition, cell(definition.code), sample.requiredSampleDate)),
      errors,
    });
  }

  const invalid = rows.filter((row) => row.errors.length).length;
  if (invalid) warnings.push(`共 ${invalid} 行未通过校验，确认导入时会跳过这些行`);

  return { sheetName, headerRow: header.rowNumber, totalRows: rows.length, rows, missingColumns, warnings, errors: [] };
}
