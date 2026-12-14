import ExcelJS from "exceljs";
import dayjs from "dayjs";
import type { User } from "../db.server";
import { SAMPLE_FIELD_DEFINITIONS, SAMPLE_NODE_CATALOG } from "./catalog";
import { listSamples, type SampleFilters, type SampleRow } from "./store.server";

/** 空白模板：与《样品跟进流程》表头同构，另附填写说明 */
export async function sampleTrackingTemplateWorkbook(): Promise<{ buffer: Buffer; filename: string }> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "personal-workbench";
  const sheet = workbook.addWorksheet("产品部样品跟进");
  const infoCount = SAMPLE_FIELD_DEFINITIONS.length;
  const flowCount = SAMPLE_NODE_CATALOG.length;
  const columns = [...SAMPLE_FIELD_DEFINITIONS.map((field) => field.label), ...SAMPLE_NODE_CATALOG.map((node) => node.headerText)];

  sheet.addRow([
    "样品基础信息",
    ...Array.from({ length: infoCount - 1 }, () => ""),
    "跟进节点",
    ...Array.from({ length: flowCount - 1 }, () => ""),
  ]);
  sheet.addRow(columns);
  sheet.mergeCells(1, 1, 1, infoCount);
  sheet.mergeCells(1, infoCount + 1, 1, infoCount + flowCount);
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(2).font = { bold: true };
  sheet.getRow(2).alignment = { wrapText: true, vertical: "middle" };
  sheet.getRow(2).height = 46;
  sheet.views = [{ state: "frozen", ySplit: 2 }];
  sheet.columns.forEach((column, index) => {
    column.width = index < infoCount ? 18 : 14;
  });
  for (const index of [7, 8]) sheet.getColumn(index).numFmt = "yyyy-mm-dd";

  const guide = workbook.addWorksheet("填写说明");
  guide.getColumn(1).width = 110;
  guide.addRow(["产品部样品跟进流程填写说明"]).font = { bold: true, size: 14 };
  for (const line of [
    "1. 第 1 行是分组表头、第 2 行是字段名，请从第 3 行开始逐个样品填写，不要改动前两行。",
    "2. 货号必填，是样品表与销售跟单表关联的唯一媒介；同一组织内货号唯一。",
    "3. 安排打样时间 / 要求到样时间请填写 YYYY-MM-DD。",
    "4. 跟进节点列：留空 = 待跟进；填 y = 已完成；填其他文字 = 已完成，并把文字作为备注。",
    "5. 高清图（到样后 5 个工作日）与 QA（到样后 10 个工作日）的截止日会按要求到样时间自动估算，实际到样后以实际完成日重算。",
    "6. 产品部完成节点后，系统会按货号找到所有关联的销售跟单表，跟单推进里会直接显示为已完成，并通知对应跟单员。",
  ]) {
    guide.addRow([line]);
  }
  guide.eachRow((row) => {
    row.getCell(1).alignment = { wrapText: true, vertical: "top" };
  });

  return { buffer: Buffer.from(await workbook.xlsx.writeBuffer()), filename: "产品部样品跟进流程_模板.xlsx" };
}

export async function exportSamplesWorkbook(
  user: User,
  filters: SampleFilters,
): Promise<{ buffer: Buffer; filename: string; count: number }> {
  const samples = listSamples(user, filters);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "personal-workbench";
  const sheet = workbook.addWorksheet("产品部样品跟进");
  const columns = [
    ...SAMPLE_FIELD_DEFINITIONS.map((field) => field.label),
    ...SAMPLE_NODE_CATALOG.map((node) => node.headerText),
    "关联订单数",
  ];
  sheet.addRow([
    "样品基础信息",
    ...Array.from({ length: SAMPLE_FIELD_DEFINITIONS.length - 1 }, () => ""),
    "跟进节点",
    ...Array.from({ length: SAMPLE_NODE_CATALOG.length - 1 }, () => ""),
    "",
  ]);
  sheet.addRow(columns);
  sheet.mergeCells(1, 1, 1, SAMPLE_FIELD_DEFINITIONS.length);
  sheet.mergeCells(1, SAMPLE_FIELD_DEFINITIONS.length + 1, 1, SAMPLE_FIELD_DEFINITIONS.length + SAMPLE_NODE_CATALOG.length);
  for (const sample of samples) sheet.addRow(exportRow(sample));
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(2).font = { bold: true };
  sheet.getRow(2).alignment = { wrapText: true, vertical: "middle" };
  sheet.views = [{ state: "frozen", ySplit: 2 }];
  sheet.columns.forEach((column, index) => {
    column.width = index < SAMPLE_FIELD_DEFINITIONS.length ? 18 : 14;
  });
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return { buffer, filename: `产品部样品跟进_${dayjs().format("YYYY-MM-DD")}.xlsx`, count: samples.length };
}

function exportRow(sample: SampleRow): Array<string | number> {
  const base: Array<string | number> = [
    sample.sampleType,
    sample.designer,
    sample.imageUrl,
    sample.itemNo,
    sample.factory,
    sample.color,
    sample.plannedSampleDate ?? "",
    sample.requiredSampleDate ?? "",
  ];
  const nodeMap = new Map(sample.nodes.map((node) => [node.code, node]));
  for (const definition of SAMPLE_NODE_CATALOG) {
    const node = nodeMap.get(definition.code);
    if (!node) {
      base.push("");
      continue;
    }
    if (node.status === "skipped") {
      base.push("/");
      continue;
    }
    base.push(node.status === "done" ? node.remark || "y" : "");
  }
  base.push(sample.linkedOrderCount);
  return base;
}
