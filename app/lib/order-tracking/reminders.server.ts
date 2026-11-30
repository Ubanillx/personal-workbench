import dayjs from "dayjs";
import type { Notification } from "../../../shared/types/domain";
import { db, now, rows, run, type User } from "../db.server";
import { orderScope } from "./store.server";

/** 快到期的窗口与逾期回看范围：7 天内到期 + 最近 90 天内已逾期，最多 30 条 */
const UPCOMING_DAYS = 7;
const OVERDUE_LOOKBACK_DAYS = 90;
const REMINDER_LIMIT = 30;

export type OrderReminder = {
  key: string;
  orderId: string;
  contract: string;
  factory: string;
  category: "factory_due" | "customer_etd" | "inspection_date" | "planned_sailing" | "node_due";
  title: string;
  dueDate: string;
  overdueDays: number;
};

const CATEGORY_LABEL: Record<OrderReminder["category"], string> = {
  factory_due: "工厂交期",
  customer_etd: "客户 ETD",
  inspection_date: "验货日期",
  planned_sailing: "计划船期",
  node_due: "节点截止",
};

function diffDays(date: string, today: string): number {
  return dayjs(today).diff(dayjs(date), "day");
}

/**
 * 跟单到期提醒（不落库）：工厂交期、客户 ETD、验货日期、计划船期，
 * 以及未完成的销售节点截止日。可见范围与 `/orders` 完全一致。
 */
export function listOrderReminders(user: User): OrderReminder[] {
  const database = db();
  const today = dayjs().format("YYYY-MM-DD");
  const from = dayjs(today).subtract(OVERDUE_LOOKBACK_DAYS, "day").format("YYYY-MM-DD");
  const to = dayjs(today).add(UPCOMING_DAYS, "day").format("YYYY-MM-DD");
  const scope = orderScope(user);
  const reminders: OrderReminder[] = [];

  const milestones = rows<Record<string, unknown>>(
    database,
    `SELECT o.id AS orderId, o.customer_contract_no AS contract, o.factory AS factory,
            o.factory_contract_due AS factoryDue, o.customer_contract_etd AS customerEtd
       FROM sales_orders o
      WHERE ${scope.clause}
        AND ((o.factory_contract_due BETWEEN ? AND ?) OR (o.customer_contract_etd BETWEEN ? AND ?))`,
    ...scope.params,
    from,
    to,
    from,
    to,
  );
  for (const row of milestones) {
    const orderId = String(row.orderId);
    const contract = String(row.contract);
    const factory = String(row.factory ?? "");
    const base = factory ? `${contract} · ${factory}` : contract;
    for (const [category, date] of [
      ["factory_due", row.factoryDue],
      ["customer_etd", row.customerEtd],
    ] as const) {
      if (!date) continue;
      const dueDate = String(date);
      if (dueDate < from || dueDate > to) continue;
      reminders.push({
        key: `order-reminder:${orderId}:${category}:${dueDate}`,
        orderId,
        contract,
        factory,
        category,
        title: `${base} · ${CATEGORY_LABEL[category]}`,
        dueDate,
        overdueDays: diffDays(dueDate, today),
      });
    }
  }

  const nodes = rows<Record<string, unknown>>(
    database,
    `SELECT n.order_id AS orderId, n.node_code AS nodeCode, n.node_name AS nodeName, n.due_date AS dueDate,
            o.customer_contract_no AS contract, o.factory AS factory
       FROM order_nodes n
       JOIN sales_orders o ON o.id = n.order_id
      WHERE ${scope.clause}
        AND n.department='sales' AND n.is_mounted=1 AND n.status NOT IN ('done','skipped')
        AND n.due_date IS NOT NULL AND n.due_date BETWEEN ? AND ?`,
    ...scope.params,
    from,
    to,
  );
  for (const row of nodes) {
    const dueDate = String(row.dueDate);
    const orderId = String(row.orderId);
    const contract = String(row.contract);
    const factory = String(row.factory ?? "");
    const nodeCode = String(row.nodeCode);
    const category: OrderReminder["category"] =
      nodeCode === "inspection_date" ? "inspection_date" : nodeCode === "planned_sailing" ? "planned_sailing" : "node_due";
    reminders.push({
      key: `order-reminder:${orderId}:node:${nodeCode}:${dueDate}`,
      orderId,
      contract,
      factory,
      category,
      title: `${factory ? `${contract} · ${factory}` : contract} · ${String(row.nodeName)}`,
      dueDate,
      overdueDays: diffDays(dueDate, today),
    });
  }

  return reminders
    .toSorted((a, b) => a.dueDate.localeCompare(b.dueDate) || a.title.localeCompare(b.title, "zh-Hans-CN"))
    .slice(0, REMINDER_LIMIT);
}

function readKeys(userId: string): Set<string> {
  return new Set(
    rows<{ key: string }>(db(), "SELECT reminder_key AS key FROM order_reminder_reads WHERE user_id=?", userId).map((row) => row.key),
  );
}

/** 提醒转成铃铛条目；已点掉的（按 key）不再返回 */
export function orderReminderNotifications(user: User): Notification[] {
  const read = readKeys(user.id);
  const today = dayjs().format("YYYY-MM-DD");
  const stamp = now();
  return listOrderReminders(user)
    .filter((reminder) => !read.has(reminder.key))
    .map((reminder) => {
      const days = diffDays(reminder.dueDate, today);
      const message =
        days > 0
          ? `已逾期 ${days} 天（原定 ${reminder.dueDate}）`
          : days === 0
            ? `今天到期（${reminder.dueDate}）`
            : `${-days} 天后到期（${reminder.dueDate}）`;
      return {
        id: reminder.key,
        actorId: null,
        taskId: null,
        reportId: null,
        orderId: reminder.orderId,
        eventType: days > 0 ? "order_overdue" : "order_due",
        title: reminder.title,
        message,
        dueDate: reminder.dueDate,
        overdueDays: days > 0 ? days : 0,
        createdAt: stamp,
      };
    });
}

export function markOrderRemindersRead(userId: string, keys: string[]): void {
  const database = db();
  const stamp = now();
  for (const key of keys) {
    if (typeof key !== "string" || !key.startsWith("order-reminder:")) continue;
    run(database, "INSERT OR REPLACE INTO order_reminder_reads(user_id,reminder_key,read_at) VALUES(?,?,?)", userId, key, stamp);
  }
}

/** 「全部已读」：把当前账号此刻仍会出现的提醒全部记成已读 */
export function markAllOrderRemindersRead(user: User): void {
  markOrderRemindersRead(
    user.id,
    listOrderReminders(user).map((reminder) => reminder.key),
  );
}
