/**
 * 产品部《样品跟进流程》字段目录。
 *
 * 一行 = 一个样品（货号）；基础信息 8 列（含 2 个日期），流程节点 12 列。
 * 这里只描述「源表有什么、落到哪个英文标识」，页面、导入与导出共用。
 */

export type SampleFieldKey =
  "sample_type" | "designer" | "product_image" | "item_no" | "factory" | "color" | "planned_sample_date" | "required_sample_date";

export type SampleFieldDefinition = {
  key: SampleFieldKey;
  label: string;
  required: boolean;
  /** 日期列按 YYYY-MM-DD 存，不参与节点勾选 */
  date: boolean;
};

export type SampleNodeAnchor = "sample_arrived" | null;

export type SampleNodeDefinition = {
  code: string;
  label: string;
  /** 源表表头原文（含时效说明），导出/模板原样写回 */
  headerText: string;
  seq: number;
  /** 截止日基准：到样日后 N 个工作日；null = 没有自动截止日 */
  anchor: SampleNodeAnchor;
  leadWorkdays: number | null;
};

export const SAMPLE_FIELD_DEFINITIONS: readonly SampleFieldDefinition[] = [
  { key: "sample_type", label: "样品类型", required: false, date: false },
  { key: "designer", label: "设计师", required: false, date: false },
  { key: "product_image", label: "产品图片", required: false, date: false },
  { key: "item_no", label: "货号", required: true, date: false },
  { key: "factory", label: "工厂", required: false, date: false },
  { key: "color", label: "颜色", required: false, date: false },
  { key: "planned_sample_date", label: "安排打样时间", required: false, date: true },
  { key: "required_sample_date", label: "要求到样时间", required: false, date: true },
];

function node(
  code: string,
  label: string,
  headerText: string,
  seq: number,
  extras: { anchor?: SampleNodeAnchor; leadWorkdays?: number } = {},
): SampleNodeDefinition {
  return {
    code,
    label,
    headerText,
    seq,
    anchor: extras.anchor ?? null,
    leadWorkdays: extras.leadWorkdays ?? null,
  };
}

export const SAMPLE_NODE_CATALOG: readonly SampleNodeDefinition[] = [
  node("quote_docs", "报价资料是否提供", "报价资料是否提供", 1),
  node("sample_arrived", "样品是否到位", "样品是否到位", 2),
  node("unpack", "拆包", "拆包", 3),
  node("inspect", "看样", "看样", 4),
  node("star_entry", "入星", "入星", 5),
  node("hd_photos", "高清图是否完成", "高清图是否完成（到样后5个工作日）", 6, { anchor: "sample_arrived", leadWorkdays: 5 }),
  node("outdoor_photos", "外拍图", "外拍图", 7),
  node("qa", "QA", "QA（到样后10个工作日）", 8, { anchor: "sample_arrived", leadWorkdays: 10 }),
  node("install_drawing", "安装图是否完成", "安装图是否完成（结构确认后10个工作日）", 9),
  node("promotion", "宣传", "宣传", 10),
  node("packaging_check", "产品/包装资料核对", "产品/包装资料核对", 11),
  node("line_inspection", "是否需要线验", "是否需要线验", 12),
];

export const SAMPLE_NODE_COUNT = SAMPLE_NODE_CATALOG.length;

export function sampleNodeDefinition(code: string): SampleNodeDefinition | null {
  return SAMPLE_NODE_CATALOG.find((item) => item.code === code) ?? null;
}

/** 在 YYYY-MM-DD 上顺延 N 个工作日（只跳过周末，与跟单节点规则同一口径） */
export function addWorkdays(anchor: string, days: number): string {
  const date = new Date(`${anchor}T00:00:00`);
  let remaining = days;
  while (remaining > 0) {
    date.setDate(date.getDate() + 1);
    const weekday = date.getDay();
    if (weekday !== 0 && weekday !== 6) remaining -= 1;
  }
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** 到样后 N 个工作日的截止日；没有基准日期时留空 */
export function sampleNodeDue(definition: SampleNodeDefinition, arrivalDate: string | null): string | null {
  if (definition.anchor !== "sample_arrived" || definition.leadWorkdays === null || !arrivalDate) return null;
  return addWorkdays(arrivalDate, definition.leadWorkdays);
}

/** 表头归一化：去掉换行、空白与常见标点/全角符号后小写（与跟单表同一口径） */
export function normalizeSampleHeader(value: unknown): string {
  return String(value ?? "")
    .split(/\r?\n/u)[0]!
    .replace(/[\s:：()（）[\]【】/\\_\-.·、，,&＆]/gu, "")
    .toLowerCase();
}

export const SAMPLE_HEADER_MATCHERS: ReadonlyArray<{ key: string; label: string; normalized: string }> = [
  ...SAMPLE_FIELD_DEFINITIONS.map((field) => ({ key: field.key, label: field.label, normalized: normalizeSampleHeader(field.label) })),
  ...SAMPLE_NODE_CATALOG.map((item) => ({ key: item.code, label: item.label, normalized: normalizeSampleHeader(item.label) })),
].toSorted((a, b) => b.normalized.length - a.normalized.length);
