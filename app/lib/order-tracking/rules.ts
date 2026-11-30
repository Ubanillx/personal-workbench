import dayjs from "dayjs";

/**
 * 节点时效：只做「基准日期 − 提前天数」的自然日倒推。
 * 与源表表头写死的口径一致：唛头资料 30 天、生产进度确认 / 货代信息确认 15 天。
 * 没有基准日期时返回 null（该节点没有截止日，仍跟踪完成状态）。
 */
export type OrderNodeAnchor = "factory_due" | "customer_etd" | null;

export type OrderDateAnchors = {
  factoryDue: string | null;
  customerEtd: string | null;
};

export function computeNodeDue(anchor: OrderNodeAnchor, leadDays: number | null, dates: OrderDateAnchors): string | null {
  if (!anchor || leadDays === null) return null;
  const base = anchor === "factory_due" ? dates.factoryDue : dates.customerEtd;
  if (!base) return null;
  return dayjs(base).subtract(leadDays, "day").format("YYYY-MM-DD");
}
