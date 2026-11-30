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
