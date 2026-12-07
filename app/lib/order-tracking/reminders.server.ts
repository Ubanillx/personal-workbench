import dayjs from "dayjs";
import type { Notification } from "../../../shared/types/domain";
import { db, now, rows, run, type Db, type User } from "../db.server";
import { createNotification } from "../notifications.server";
import { reminderPoliciesForOrg, type ReminderPolicy } from "./reminder-policies.server";
import { orderScope } from "./store.server";

/** 逾期回看与推送上限：铃铛看 90 天，推送最多到逾期第 7 天，避免长期刷屏 */
const OVERDUE_LOOKBACK_DAYS = 90;
const PUSH_OVERDUE_DAYS = 7;
const REMINDER_LIMIT = 30;
const SEARCH_AHEAD_DAYS = 90;

export type OrderReminderCategory = "factory_due" | "customer_etd" | "inspection_date" | "planned_sailing" | "node_due";

export type OrderReminder = {
  /** 铃铛里的一天一条：带当天日期，已读只压当天 */
  key: string;
  /** 推送去重用的稳定 key（不含当天） */
  baseKey: string;
  orderId: string;
  nodeCode: string;
  contract: string;
  factory: string;
  category: OrderReminderCategory;
  title: string;
  dueDate: string;
  overdueDays: number;
  push: boolean;
};

const CATEGORY_LABEL: Record<OrderReminderCategory, string> = {
  factory_due: "工厂交期",
  customer_etd: "客户 ETD",
  inspection_date: "验货日期",
  planned_sailing: "计划船期",
  node_due: "节点截止",
};

type PolicyCache = Map<string, Map<string, ReminderPolicy>>;

function policyFor(cache: PolicyCache, orgId: string, key: string): ReminderPolicy {
  let policies = cache.get(orgId);
  if (!policies) {
    policies = reminderPoliciesForOrg(orgId);
    cache.set(orgId, policies);
  }
  return policies.get(key) ?? { enabled: true, offsets: [], push: false };
}

function daysUntil(dueDate: string, today: string): number {
  return dayjs(dueDate).diff(dayjs(today), "day");
}

/** 今天的铃铛条目：未到期看提醒日命中，逾期则每天出现（回看 90 天） */
function shouldRemind(policy: ReminderPolicy, dueDate: string, today: string): boolean {
  if (!policy.enabled) return false;
  const days = daysUntil(dueDate, today);
  if (days < 0) return -days <= OVERDUE_LOOKBACK_DAYS;
  return policy.offsets.includes(days);
}

/** 推送比铃铛保守：提醒日命中 + 逾期前 7 天每天一次 */
function shouldPush(policy: ReminderPolicy, dueDate: string, today: string): boolean {
  if (!policy.enabled || !policy.push) return false;
  const days = daysUntil(dueDate, today);
  if (days < 0) return -days <= PUSH_OVERDUE_DAYS;
  return policy.offsets.includes(days);
}

function messageFor(dueDate: string, today: string): string {
  const days = daysUntil(dueDate, today);
  if (days > 0) return `${days} 天后到期（${dueDate}）`;
  if (days === 0) return `今天到期（${dueDate}）`;
  return `已逾期 ${-days} 天（原定 ${dueDate}）`;
}

function orderLabel(contract: string, factory: string): string {
  return factory ? `${contract} · ${factory}` : contract;
}

function nodeCategory(nodeCode: string): OrderReminderCategory {
  return nodeCode === "inspection_date" ? "inspection_date" : nodeCode === "planned_sailing" ? "planned_sailing" : "node_due";
}

/**
 * 跟单到期提醒（不落库）：订单交期 + 有截止日的未完成销售节点。
 * 提醒日按「组织 + 节点类型」的策略展开，可见范围与 `/orders` 完全一致。
 */
export function listOrderReminders(user: User): OrderReminder[] {
  const database = db();
  const today = dayjs().format("YYYY-MM-DD");
  const from = dayjs(today).subtract(OVERDUE_LOOKBACK_DAYS, "day").format("YYYY-MM-DD");
  const to = dayjs(today).add(SEARCH_AHEAD_DAYS, "day").format("YYYY-MM-DD");
  const scope = orderScope(user);
  const cache: PolicyCache = new Map();
  const reminders: OrderReminder[] = [];

  const milestones = rows<Record<string, unknown>>(
    database,
    `SELECT o.id AS orderId, o.org_id AS orgId, o.customer_contract_no AS contract, o.factory AS factory,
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
    const orgId = String(row.orgId);
    const contract = String(row.contract);
    const factory = String(row.factory ?? "");
    for (const [category, date] of [
      ["factory_due", row.factoryDue],
      ["customer_etd", row.customerEtd],
    ] as const) {
      if (!date) continue;
      const dueDate = String(date);
      if (dueDate < from || dueDate > to) continue;
      const policy = policyFor(cache, orgId, category);
      if (!shouldRemind(policy, dueDate, today)) continue;
      const baseKey = `order-reminder:${orderId}:${category}:${dueDate}`;
      reminders.push({
        key: `${baseKey}:${today}`,
        baseKey,
        orderId,
        nodeCode: category,
        contract,
        factory,
        category,
        title: `${orderLabel(contract, factory)} · ${CATEGORY_LABEL[category]}`,
        dueDate,
        overdueDays: Math.max(0, -daysUntil(dueDate, today)),
        push: policy.push,
      });
    }
  }

  const nodes = rows<Record<string, unknown>>(
    database,
    `SELECT n.order_id AS orderId, o.org_id AS orgId, n.node_code AS nodeCode, n.node_name AS nodeName, n.due_date AS dueDate,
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
    const orgId = String(row.orgId);
    const nodeCode = String(row.nodeCode);
    const contract = String(row.contract);
    const factory = String(row.factory ?? "");
    const policy = policyFor(cache, orgId, nodeCode);
    if (!shouldRemind(policy, dueDate, today)) continue;
    const baseKey = `order-reminder:${orderId}:${nodeCode}:${dueDate}`;
    reminders.push({
      key: `${baseKey}:${today}`,
      baseKey,
      orderId,
      nodeCode,
      contract,
      factory,
      category: nodeCategory(nodeCode),
      title: `${orderLabel(contract, factory)} · ${String(row.nodeName)}`,
      dueDate,
      overdueDays: Math.max(0, -daysUntil(dueDate, today)),
      push: policy.push,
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

/** 提醒转成铃铛条目；已点掉的（按「节点 + 截止日 + 当天」）不再返回，第二天照常出现 */
export function orderReminderNotifications(user: User): Notification[] {
  const read = readKeys(user.id);
  const today = dayjs().format("YYYY-MM-DD");
  const stamp = now();
  return listOrderReminders(user)
    .filter((reminder) => !read.has(reminder.key))
    .map((reminder) => ({
      id: reminder.key,
      actorId: null,
      taskId: null,
      reportId: null,
      orderId: reminder.orderId,
      eventType: reminder.overdueDays > 0 ? "order_overdue" : "order_due",
      title: reminder.title,
      message: messageFor(reminder.dueDate, today),
      dueDate: reminder.dueDate,
      overdueDays: reminder.overdueDays,
      createdAt: stamp,
    }));
}

export function markOrderRemindersRead(userId: string, keys: string[]): void {
  const database = db();
  const stamp = now();
  // key 带当天日期，表会随天增长；超过逾期回看窗口的已读记录没有意义，顺手清掉
  run(
    database,
    "DELETE FROM order_reminder_reads WHERE user_id=? AND read_at < ?",
    userId,
    dayjs(stamp)
      .subtract(OVERDUE_LOOKBACK_DAYS + 30, "day")
      .toISOString(),
  );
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

/* ------------------------------------------------------------------ 推送 */

type PushOrder = {
  orderId: string;
  orgId: string;
  createdBy: string;
  salespersonId: string | null;
  contract: string;
  factory: string;
};

function activeRecipients(database: Db, ids: Array<string | null>): string[] {
  const unique = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (!unique.length) return [];
  const placeholders = unique.map(() => "?").join(",");
  return rows<{ id: string }>(database, `SELECT id FROM users WHERE is_active=1 AND id IN (${placeholders})`, ...unique).map((row) =>
    String(row.id),
  );
}

function recipientsFor(database: Db, order: PushOrder, assigneeId: string | null, managers: Map<string, string[]>): string[] {
  let orgManagers = managers.get(order.orgId);
  if (!orgManagers) {
    orgManagers = rows<{ id: string }>(
      database,
      `SELECT u.id AS id
         FROM organization_memberships m
         JOIN users u ON u.id = m.user_id
        WHERE m.org_id=? AND m.role='manager' AND m.ended_at IS NULL AND u.is_active=1`,
      order.orgId,
    ).map((row) => String(row.id));
    managers.set(order.orgId, orgManagers);
  }
  const granted = rows<{ id: string }>(
    database,
    "SELECT user_id AS id FROM order_access_grants WHERE order_id=? AND revoked_at IS NULL",
    order.orderId,
  ).map((row) => String(row.id));
  return activeRecipients(database, [order.createdBy, order.salespersonId, assigneeId, ...orgManagers, ...granted]);
}

function deliver(database: Db, recipientId: string, baseKey: string, day: string, orderId: string, title: string, message: string): void {
  const result = run(
    database,
    "INSERT OR IGNORE INTO order_reminder_deliveries(recipient_id,reminder_key,day,created_at) VALUES(?,?,?,?)",
    recipientId,
    baseKey,
    day,
    now(),
  ) as { changes?: number } | undefined;
  if (!result || Number(result.changes ?? 0) === 0) return;
  createNotification(database, {
    recipientId,
    orderId,
    eventType: message.includes("已逾期") ? "order_overdue" : "order_due",
    title,
    message,
  });
}

/**
 * 推送扫描：对开启推送的节点，按提醒日给可见人写站内通知（走 SSE 实时链路）。
 * 由常驻通知连接按间隔触发；按「收件人 + 提醒 key + 日期」去重，多连接并发也不会重复。
 */
export function scanOrderReminderPushes(database: Db = db()): void {
  const today = dayjs().format("YYYY-MM-DD");
  const from = dayjs(today).subtract(OVERDUE_LOOKBACK_DAYS, "day").format("YYYY-MM-DD");
  const to = dayjs(today).add(SEARCH_AHEAD_DAYS, "day").format("YYYY-MM-DD");
  // 推送去重表按天增长，保留最近 30 天足够覆盖重试窗口
  run(database, "DELETE FROM order_reminder_deliveries WHERE day < ?", dayjs(today).subtract(30, "day").format("YYYY-MM-DD"));
  const cache: PolicyCache = new Map();
  const managers = new Map<string, string[]>();

  const orders = rows<PushOrder & { factoryDue: string | null; customerEtd: string | null }>(
    database,
    `SELECT o.id AS orderId, o.org_id AS orgId, o.created_by AS createdBy, o.salesperson_id AS salespersonId,
            o.customer_contract_no AS contract, o.factory AS factory,
            o.factory_contract_due AS factoryDue, o.customer_contract_etd AS customerEtd
       FROM sales_orders o
      WHERE (o.factory_contract_due BETWEEN ? AND ?) OR (o.customer_contract_etd BETWEEN ? AND ?)`,
    from,
    to,
    from,
    to,
  );
  for (const order of orders) {
    const label = orderLabel(order.contract, order.factory);
    for (const [category, date] of [
      ["factory_due", order.factoryDue],
      ["customer_etd", order.customerEtd],
    ] as const) {
      if (!date) continue;
      const dueDate = String(date);
      if (dueDate < from || dueDate > to) continue;
      const policy = policyFor(cache, order.orgId, category);
      if (!shouldPush(policy, dueDate, today)) continue;
      const baseKey = `order-reminder:${order.orderId}:${category}:${dueDate}`;
      const title = `${label} · ${CATEGORY_LABEL[category]}`;
      const message = messageFor(dueDate, today);
      for (const recipientId of recipientsFor(database, order, null, managers)) {
        deliver(database, recipientId, baseKey, today, order.orderId, title, message);
      }
    }
  }

  const nodes = rows<Record<string, unknown>>(
    database,
    `SELECT n.order_id AS orderId, n.node_code AS nodeCode, n.node_name AS nodeName, n.due_date AS dueDate,
            n.assignee_id AS assigneeId,
            o.org_id AS orgId, o.created_by AS createdBy, o.salesperson_id AS salespersonId,
            o.customer_contract_no AS contract, o.factory AS factory
       FROM order_nodes n
       JOIN sales_orders o ON o.id = n.order_id
      WHERE n.department='sales' AND n.is_mounted=1 AND n.status NOT IN ('done','skipped')
        AND n.due_date IS NOT NULL AND n.due_date BETWEEN ? AND ?`,
    from,
    to,
  );
  for (const row of nodes) {
    const dueDate = String(row.dueDate);
    const orderId = String(row.orderId);
    const nodeCode = String(row.nodeCode);
    const orgId = String(row.orgId);
    const policy = policyFor(cache, orgId, nodeCode);
    if (!shouldPush(policy, dueDate, today)) continue;
    const order: PushOrder = {
      orderId,
      orgId,
      createdBy: String(row.createdBy),
      salespersonId: row.salespersonId === null || row.salespersonId === undefined ? null : String(row.salespersonId),
      contract: String(row.contract),
      factory: String(row.factory ?? ""),
    };
    const baseKey = `order-reminder:${orderId}:${nodeCode}:${dueDate}`;
    const title = `${orderLabel(order.contract, order.factory)} · ${String(row.nodeName)}`;
    const message = messageFor(dueDate, today);
    const assigneeId = row.assigneeId === null || row.assigneeId === undefined ? null : String(row.assigneeId);
    for (const recipientId of recipientsFor(database, order, assigneeId, managers)) {
      deliver(database, recipientId, baseKey, today, orderId, title, message);
    }
  }
}
