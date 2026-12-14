/**
 * 亿星《跟单跟进表》的字段目录：订单信息 10 列 + 工作流程查对 27 列。
 *
 * 这里只描述「源表有什么、落到哪个英文标识」，不碰数据库与 DOM，页面与服务端共用。
 * 表头里自带的时效说明（例如「唛头资料 / 至少提前工厂交期30天给到工厂」）在
 * `headerText` 里原样保留，导出时按原样写回；`label` 只取第一行，用于界面与匹配。
 */

import type { OrderNodeAnchor, OrderRuleDayType } from "./rules";

export type OrderNodeSourceKind = "mark" | "date" | "text" | "manual";
export type OrderNodeDepartment = "sales" | "product";

export type OrderFieldDefinition = {
  key: OrderFieldKey;
  label: string;
  required: boolean;
};

export type OrderFieldKey =
  | "customer_contract_no"
  | "po_no"
  | "salesperson_name"
  | "customer_name"
  | "item_no"
  | "payment_terms"
  | "factory"
  | "factory_contract_no"
  | "factory_contract_due"
  | "customer_contract_etd"
  | "special_ops";

export type OrderNodeDefinition = {
  code: string;
  label: string;
  /** 源表单元格原文（含换行与时效说明），导出时原样写回 */
  headerText: string;
  sourceKind: OrderNodeSourceKind;
  seq: number;
  department: OrderNodeDepartment;
  /** 首次导入时创建的产品部挂载位默认不启用，不影响销售节点完成率 */
  mountedByDefault: boolean;
  /** 预留的产品部节点依赖的销售节点（用于回溯上游卡点） */
  dependencies: string[];
  /** 时效规则：基准日期与提前量；null 表示没有固定截止日 */
  anchor: OrderNodeAnchor;
  leadDays: number | null;
  /** anchor=node_complete 时，取哪个上游节点的完成日期 */
  anchorNodeCode: string | null;
  /** 提前量按自然日还是工作日算 */
  dayType: OrderRuleDayType;
};

/** 订单信息组：按源字段一一对应，不做重命名、不合并 */
export const ORDER_FIELD_DEFINITIONS: readonly OrderFieldDefinition[] = [
  { key: "customer_contract_no", label: "客户合同号", required: true },
  { key: "po_no", label: "PO号", required: false },
  { key: "salesperson_name", label: "销售员", required: false },
  { key: "customer_name", label: "客户名", required: false },
  { key: "payment_terms", label: "付款方式", required: false },
  { key: "factory", label: "工厂", required: false },
  { key: "factory_contract_no", label: "工厂合同号", required: false },
  { key: "factory_contract_due", label: "工厂合同交货期", required: false },
  { key: "customer_contract_etd", label: "客户合同ETD", required: false },
  { key: "special_ops", label: "特殊操作", required: false },
  { key: "item_no", label: "货号", required: false },
];

function node(
  code: string,
  label: string,
  sourceKind: OrderNodeSourceKind,
  seq: number,
  extras: Partial<Pick<OrderNodeDefinition, "headerText" | "dependencies" | "anchor" | "leadDays" | "anchorNodeCode" | "dayType">> = {},
): OrderNodeDefinition {
  return {
    code,
    label,
    headerText: extras.headerText ?? label,
    sourceKind,
    seq,
    department: "sales",
    mountedByDefault: true,
    dependencies: extras.dependencies ?? [],
    anchor: extras.anchor ?? null,
    leadDays: extras.leadDays ?? null,
    anchorNodeCode: extras.anchorNodeCode ?? null,
    dayType: extras.dayType ?? "calendar",
  };
}

/** 工作流程查对组：按源表顺序 1–27 */
export const ORDER_NODE_CATALOG: readonly OrderNodeDefinition[] = [
  node("audit_sc", "审核SC", "mark", 1, { anchor: "order_created", leadDays: 2, dayType: "workday" }),
  node("customer_signback", "客户回签", "mark", 2),
  node("deposit_lc", "定金&LC进度", "mark", 3, { anchor: "node_complete", anchorNodeCode: "audit_sc", leadDays: 7 }),
  node("lc_supplement", "补充LC进入亿星", "mark", 4, { anchor: "node_complete", anchorNodeCode: "deposit_lc", leadDays: 0 }),
  node("customer_fulfillment", "客户履约", "mark", 5),
  node("factory_contract_issue", "下工厂合同", "mark", 6, {
    anchor: "node_complete",
    anchorNodeCode: "deposit_lc",
    leadDays: 3,
  }),
  node("factory_signback", "工厂回签", "mark", 7, {
    anchor: "node_complete",
    anchorNodeCode: "factory_contract_issue",
    leadDays: 3,
  }),
  node("production_detail_confirm", "生产细节确认", "mark", 8),
  node("bulk_sample_sign", "是否要签大货样", "mark", 9, {
    anchor: "node_complete",
    anchorNodeCode: "factory_contract_issue",
    leadDays: 10,
  }),
  node("color_sample_sign", "是否要签色样", "mark", 10, {
    anchor: "node_complete",
    anchorNodeCode: "factory_contract_issue",
    leadDays: 10,
  }),
  node("line_inspection", "是否线验", "mark", 11),
  node("testing_certificate", "测试/证书类工作", "mark", 12),
  node("marking_material", "唛头资料", "mark", 13, {
    headerText: "唛头资料\n至少提前工厂交期30天给到工厂",
    anchor: "factory_due",
    leadDays: 30,
  }),
  node("order_docs", "做单资料", "mark", 14),
  node("production_progress_confirm", "生产进度确认", "mark", 15, {
    headerText: "生产进度确认\n提前工厂交期15天和工厂确认验货时间",
    anchor: "factory_due",
    leadDays: 15,
  }),
  node("forwarder_info_confirm", "货代信息确认", "mark", 16, {
    headerText: "货代信息确认\n提前工厂交期15天确认好",
    anchor: "factory_due",
    leadDays: 15,
  }),
  node("dispatch_shipping", "派单给船务", "mark", 17, {
    headerText: "派单给船务\n唛头资料&工厂交期确认ok即可派单",
    dependencies: ["marking_material"],
    anchor: "factory_due",
    leadDays: 10,
  }),
  node("dispatch_notes", "派单注意事项", "text", 18),
  node("third_party_inspection", "是否需要客验/三方验货", "text", 19, {
    anchor: "inspection_date",
    leadDays: 5,
    dayType: "workday",
  }),
  node("inspection_date", "验货日期", "date", 20),
  node("planned_sailing", "计划船期", "date", 21),
  node("inspection_photos", "发验货图片", "mark", 22),
  node("ok_paper", "ok纸", "mark", 23),
  node("packing_material", "包装资料", "mark", 24),
  node("container_loading", "是否装柜", "mark", 25),
  node("container_photo_archive", "存档装柜图", "mark", 26),
  node("balance_collection", "尾款收汇", "mark", 27),
];

/** 产品部预留挂载位：不属于源表 27 列，默认未挂载、不计入销售节点完成率 */
export const PRODUCT_NODE_CATALOG: readonly OrderNodeDefinition[] = [
  {
    code: "product_qa",
    label: "产品部 QA",
    headerText: "产品部 QA",
    sourceKind: "manual",
    seq: 28,
    department: "product",
    mountedByDefault: false,
    dependencies: ["production_detail_confirm"],
    anchor: null,
    leadDays: null,
    anchorNodeCode: null,
    dayType: "calendar",
  },
  {
    code: "manual_production",
    label: "说明书制作",
    headerText: "说明书制作",
    sourceKind: "manual",
    seq: 29,
    department: "product",
    mountedByDefault: false,
    dependencies: ["order_docs"],
    anchor: null,
    leadDays: null,
    anchorNodeCode: null,
    dayType: "calendar",
  },
];

export const ALL_ORDER_NODES: readonly OrderNodeDefinition[] = [...ORDER_NODE_CATALOG, ...PRODUCT_NODE_CATALOG];

export const SALES_NODE_COUNT = ORDER_NODE_CATALOG.length;

export function orderNodeDefinition(code: string): OrderNodeDefinition | null {
  return ALL_ORDER_NODES.find((item) => item.code === code) ?? null;
}

/**
 * 表头归一化：去掉换行、空白与常见标点/全角符号后小写。
 * 源表表头常带「至少提前工厂交期30天给到工厂」这类说明，匹配时只对第一行做前缀比较。
 */
export function normalizeHeader(value: unknown): string {
  return String(value ?? "")
    .split(/\r?\n/u)[0]!
    .replace(/[\s:：()（）[\]【】/\\_\-.·、，,&＆]/gu, "")
    .toLowerCase();
}

/** 归一化后的字段标签，列匹配用（长度降序，避免「工厂」抢占「工厂合同交货期」） */
export const ORDER_FIELD_HEADER_MATCHERS: ReadonlyArray<{ key: string; label: string; normalized: string }> = [
  ...ORDER_FIELD_DEFINITIONS.map((field) => ({ key: field.key, label: field.label, normalized: normalizeHeader(field.label) })),
  ...ORDER_NODE_CATALOG.map((item) => ({ key: item.code, label: item.label, normalized: normalizeHeader(item.label) })),
].toSorted((a, b) => b.normalized.length - a.normalized.length);

export function isProductNode(code: string): boolean {
  return PRODUCT_NODE_CATALOG.some((item) => item.code === code);
}
