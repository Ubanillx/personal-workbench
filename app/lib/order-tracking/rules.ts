import dayjs from "dayjs";

/**
 * 节点时效：基准日期 ± 提前天数（自然日或工作日）。
 * 锚点覆盖订单交期、订单导入日、验货日期与上游节点完成日；
 * 任何一个锚点缺日期时返回 null（该节点暂时没有截止日）。
 */
export type OrderNodeAnchor = "factory_due" | "customer_etd" | "order_created" | "inspection_date" | "node_complete" | null;

export type OrderRuleDayType = "calendar" | "workday";

export type OrderDateAnchors = {
  factoryDue: string | null;
  customerEtd: string | null;
  /** 订单导入日期（sales_orders.created_at 的日期部分） */
  orderCreated: string | null;
  /** 验货日期节点上手动填写的日期 */
  inspectionDate: string | null;
  /** 上游节点实际完成日期 */
  anchorNodeCompletedAt: string | null;
};

const EMPTY_ANCHORS: OrderDateAnchors = {
  factoryDue: null,
  customerEtd: null,
  orderCreated: null,
  inspectionDate: null,
  anchorNodeCompletedAt: null,
};

export function isOrderNodeAnchor(value: unknown): value is Exclude<OrderNodeAnchor, null> {
  return (
    value === "factory_due" ||
    value === "customer_etd" ||
    value === "order_created" ||
    value === "inspection_date" ||
    value === "node_complete"
  );
}

function shiftWorkdays(anchor: string, days: number, forward: boolean): string {
  let date = dayjs(anchor);
  let remaining = days;
  while (remaining > 0) {
    date = forward ? date.add(1, "day") : date.subtract(1, "day");
    const weekday = date.day();
    if (weekday !== 0 && weekday !== 6) remaining -= 1;
  }
  return date.format("YYYY-MM-DD");
}

/** 交期/验货日期是「之前 N 天」，订单导入日与上游完成日是「之后 N 天」 */
function isForwardAnchor(anchor: Exclude<OrderNodeAnchor, null>): boolean {
  return anchor === "order_created" || anchor === "node_complete";
}

function anchorDate(anchor: Exclude<OrderNodeAnchor, null>, dates: OrderDateAnchors): string | null {
  switch (anchor) {
    case "factory_due":
      return dates.factoryDue;
    case "customer_etd":
      return dates.customerEtd;
    case "order_created":
      return dates.orderCreated;
    case "inspection_date":
      return dates.inspectionDate;
    case "node_complete":
      return dates.anchorNodeCompletedAt;
  }
}

export function computeNodeDue(
  anchor: OrderNodeAnchor,
  leadDays: number | null,
  dates: Partial<OrderDateAnchors>,
  dayType: OrderRuleDayType = "calendar",
): string | null {
  if (!anchor || leadDays === null) return null;
  const base = anchorDate(anchor, { ...EMPTY_ANCHORS, ...dates });
  if (!base) return null;
  const forward = isForwardAnchor(anchor);
  if (dayType === "workday") return shiftWorkdays(base, leadDays, forward);
  return dayjs(base)[forward ? "add" : "subtract"](leadDays, "day").format("YYYY-MM-DD");
}
