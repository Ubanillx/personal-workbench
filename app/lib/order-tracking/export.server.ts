import ExcelJS from "exceljs";
import dayjs from "dayjs";
import type { User } from "../db.server";
import { ORDER_FIELD_DEFINITIONS, ORDER_NODE_CATALOG } from "./catalog";
import { listOrders, type OrderFilters, type OrderRow } from "./store.server";

/**
 * 导出与源表同构的工作簿：第 1 行分组表头、第 2 行原字段名（含表头里的时效说明），
 * 节点列回写为 y / 空 / 备注；末尾补一列「整体完成率」，其余列保持源表顺序。
 * 导出范围与列表共用 `listOrders` 的可见性与筛选，能看才能导。
 */
/**
 * 空白模板：表头与亿星源表同构（第 1 行分组、第 2 行字段名，含节点列的时效说明），
 * 另附「填写说明」页。导入器按同一份字段目录识别，下载后填数据即可直接导入。
 */
export async function orderTrackingTemplateWorkbook(): Promise<{ buffer: Buffer; filename: string }> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "personal-workbench";
  const sheet = workbook.addWorksheet("跟单跟进表");
  const infoCount = ORDER_FIELD_DEFINITIONS.length;
  const flowCount = ORDER_NODE_CATALOG.length;
  const columns = [...ORDER_FIELD_DEFINITIONS.map((field) => field.label), ...ORDER_NODE_CATALOG.map((node) => node.headerText)];

  sheet.addRow([
    "订单信息",
    ...Array.from({ length: infoCount - 1 }, () => ""),
    "工作流程查对",
    ...Array.from({ length: flowCount - 1 }, () => ""),
  ]);
  sheet.addRow(columns);
  sheet.mergeCells(1, 1, 1, infoCount);
  sheet.mergeCells(1, infoCount + 1, 1, infoCount + flowCount);
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(2).font = { bold: true };
  sheet.getRow(2).alignment = { wrapText: true, vertical: "middle" };
  sheet.getRow(2).height = 50;
  sheet.views = [{ state: "frozen", ySplit: 2 }];
  sheet.columns.forEach((column, index) => {
    column.width = index < infoCount ? 18 : 12;
  });
  // 工厂合同交货期 / 客户合同ETD / 验货日期 / 计划船期：预先按日期格式，录入后可直接被导入器识别
  for (const column of [8, 9, infoCount + 20, infoCount + 21]) sheet.getColumn(column).numFmt = "yyyy-mm-dd";

  const guide = workbook.addWorksheet("填写说明");
  guide.getColumn(1).width = 110;
  guide.addRow(["跟单跟进表填写说明"]).font = { bold: true, size: 14 };
  for (const line of [
    "1. 第 1 行是分组表头、第 2 行是字段名，请从第 3 行开始逐单填写，不要改动前两行。",
    "2. 客户合同号必填；同一客户合同号对应多个工厂时，请分别填写工厂合同号（没有工厂合同号时填工厂名）。",
    "2.1 货号选填：填写后会自动关联产品部《样品跟进流程》里的同货号样品，产品部完成节点后跟单推进会直接显示完成。",
    "2.2 没有货号或货号未匹配到样品时，可在导入预检里手动选择一张未关联样品：无货号会回填样品货号，有货号可选择是否替换。",
    "3. 日期统一填写 YYYY-MM-DD（工厂合同交货期、客户合同ETD、验货日期、计划船期）。",
    "4. 流程节点列：留空 = 待办；填 y = 已完成；填其他文字 = 已完成，并把文字作为备注。",
    "5. 销售员请填写本组织账号的姓名：匹配后该账号可只读查看整单进度与卡点；不匹配不影响导入。",
    "6. 验货日期 / 计划船期请填日期；其余节点填 y 或备注。",
    "7. 导入时按「客户合同号 + 工厂合同号（或工厂）」判断订单是否已存在；同一合同被别人先导入时，需要第一个导入人批准后协作。",
  ]) {
    guide.addRow([line]);
  }
  guide.eachRow((row) => {
    row.getCell(1).alignment = { wrapText: true, vertical: "top" };
  });

  return { buffer: Buffer.from(await workbook.xlsx.writeBuffer()), filename: "跟单跟进表_模板.xlsx" };
}

export async function exportOrdersWorkbook(
  user: User,
  filters: OrderFilters,
): Promise<{ buffer: Buffer; filename: string; count: number }> {
  const orders = listOrders(user, filters);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "personal-workbench";
  const sheet = workbook.addWorksheet("跟单跟进表");

  const columns = [
    ...ORDER_FIELD_DEFINITIONS.map((field) => field.label),
    ...ORDER_NODE_CATALOG.map((node) => node.headerText),
    "整体完成率",
  ];
  sheet.addRow([
    "订单信息",
    ...Array.from({ length: ORDER_FIELD_DEFINITIONS.length - 1 }, () => ""),
    "工作流程查对",
    ...Array.from({ length: ORDER_NODE_CATALOG.length - 1 }, () => ""),
    "",
  ]);
  sheet.addRow(columns);
  sheet.mergeCells(1, 1, 1, ORDER_FIELD_DEFINITIONS.length);
  sheet.mergeCells(1, ORDER_FIELD_DEFINITIONS.length + 1, 1, ORDER_FIELD_DEFINITIONS.length + ORDER_NODE_CATALOG.length);

  for (const order of orders) sheet.addRow(exportRow(order));
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(2).font = { bold: true };
  sheet.getRow(2).alignment = { wrapText: true, vertical: "middle" };
  sheet.views = [{ state: "frozen", ySplit: 2 }];
  sheet.columns.forEach((column, index) => {
    column.width = index < ORDER_FIELD_DEFINITIONS.length ? 18 : 12;
  });
  sheet.getColumn(ORDER_FIELD_DEFINITIONS.length + ORDER_NODE_CATALOG.length + 1).width = 12;

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return { buffer, filename: `销售跟单进度_${dayjs().format("YYYY-MM-DD")}.xlsx`, count: orders.length };
}

function exportRow(order: OrderRow): Array<string | number> {
  const base: Array<string | number> = [
    order.contract,
    order.poNo,
    order.salespersonName,
    order.customerName,
    order.paymentTerms,
    order.factory,
    order.factoryContractNo,
    order.factoryDue ?? "",
    order.customerEtd ?? "",
    order.specialOps,
    order.itemNo,
  ];
  const nodeMap = new Map(order.nodes.map((node) => [node.code, node]));
  for (const definition of ORDER_NODE_CATALOG) {
    const node = nodeMap.get(definition.code);
    if (!node) {
      base.push("");
      continue;
    }
    if (node.status === "skipped") {
      base.push("/");
      continue;
    }
    if (definition.sourceKind === "date") {
      base.push(node.dueDate ?? "");
      continue;
    }
    base.push(node.status === "done" ? node.remark || "y" : "");
  }
  base.push(order.progressPercent);
  return base;
}
