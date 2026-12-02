import { db, now, rows, run, type Db, type User } from "../db.server";
import { organizationKind } from "./access.server";
import { ORDER_NODE_CATALOG, orderNodeDefinition } from "./catalog";

/**
 * 跟单节点提醒策略：按组织 + 节点类型配置「提醒日」与「是否推送」。
 * 没有配置行的节点使用内置默认值，保证上线后行为与旧版接近（临近 7 天开始提醒）。
 */

export const REMINDER_MILESTONES = [
  { code: "factory_due", label: "工厂交期" },
  { code: "customer_etd", label: "客户 ETD" },
] as const;

export type ReminderMilestoneCode = (typeof REMINDER_MILESTONES)[number]["code"];
export type ReminderPolicyKey = ReminderMilestoneCode | string;

export type ReminderPolicy = {
  enabled: boolean;
  /** 距截止日的提醒天数：7 = 提前 7 天，0 = 当天 */
  offsets: number[];
  push: boolean;
};

export type ReminderPolicyRow = {
  nodeCode: string;
  label: string;
  kind: "milestone" | "node";
  /** 当前截止日来源说明，帮助管理员判断提醒是否生效 */
  deadline: string;
  enabled: boolean;
  offsets: number[];
  push: boolean;
  /** 是否保存过显式配置 */
  configured: boolean;
  updatedAt: string;
  updatedByName: string;
};

const MILESTONE_OFFSETS = [7, 3, 1, 0];
const NODE_OFFSETS = [3, 1, 0];
/** 提醒日最多提前 90 天，与逾期回看窗口一致 */
export const MAX_REMINDER_OFFSET = 90;
const MAX_OFFSETS = 31;

export function isReminderMilestone(code: string): code is ReminderMilestoneCode {
  return REMINDER_MILESTONES.some((item) => item.code === code);
}

export function defaultReminderPolicy(key: ReminderPolicyKey): ReminderPolicy {
  return {
    enabled: true,
    offsets: isReminderMilestone(key) ? [...MILESTONE_OFFSETS] : [...NODE_OFFSETS],
    push: false,
  };
}

export function normalizeOffsets(value: unknown): number[] | null {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_OFFSETS) return null;
  const days = new Set<number>();
  for (const item of parsed) {
    const day = Number(item);
    if (!Number.isInteger(day) || day < 0 || day > MAX_REMINDER_OFFSET) return null;
    days.add(day);
  }
  return [...days].toSorted((a, b) => b - a);
}

/** 组织的完整策略表：显式配置覆盖默认值 */
export function reminderPoliciesForOrg(orgId: string, database: Db = db()): Map<string, ReminderPolicy> {
  const policies = new Map<string, ReminderPolicy>();
  const keys: string[] = [...REMINDER_MILESTONES.map((item) => item.code), ...ORDER_NODE_CATALOG.map((item) => item.code)];
  for (const key of keys) policies.set(key, defaultReminderPolicy(key));
  for (const row of rows<Record<string, unknown>>(
    database,
    "SELECT node_code AS code, enabled, offsets, push FROM order_reminder_policies WHERE org_id=?",
    orgId,
  )) {
    const key = String(row.code);
    if (!policies.has(key)) continue;
    const offsets = normalizeOffsets(row.offsets);
    if (!offsets) continue;
    policies.set(key, {
      enabled: Number(row.enabled) === 1,
      offsets,
      push: Number(row.push) === 1,
    });
  }
  return policies;
}

function deadlineLabel(nodeCode: string): string {
  if (isReminderMilestone(nodeCode)) return "订单交期（导入时写入）";
  const definition = orderNodeDefinition(nodeCode);
  if (!definition) return "—";
  if (definition.sourceKind === "date") return "手动填写日期";
  if (!definition.anchor || definition.leadDays === null) return "无自动截止日";
  const unit = definition.dayType === "workday" ? "个工作日" : "天";
  const lead = `${definition.leadDays} ${unit}`;
  switch (definition.anchor) {
    case "factory_due":
      return `工厂交期前 ${lead}`;
    case "customer_etd":
      return `客户 ETD 前 ${lead}`;
    case "order_created":
      return `订单导入后 ${lead}`;
    case "inspection_date":
      return `验货日期前 ${lead}`;
    case "node_complete": {
      const upstream = definition.anchorNodeCode ? orderNodeDefinition(definition.anchorNodeCode)?.label : null;
      return upstream ? `「${upstream}」完成后 ${lead}` : "上游节点完成后";
    }
    default:
      return "无自动截止日";
  }
}

export function reminderPolicyRows(orgId: string, database: Db = db()): ReminderPolicyRow[] {
  const stored = new Map(
    rows<Record<string, unknown>>(
      database,
      `SELECT p.node_code AS code, p.enabled, p.offsets, p.push, p.updated_at AS updatedAt, u.name AS updatedByName
         FROM order_reminder_policies p LEFT JOIN users u ON u.id = p.updated_by
        WHERE p.org_id=?`,
      orgId,
    ).map((row) => [String(row.code), row]),
  );
  const sources: Array<{ code: string; kind: "milestone" | "node" }> = [
    ...REMINDER_MILESTONES.map((item) => ({ code: item.code, kind: "milestone" as const })),
    ...ORDER_NODE_CATALOG.map((item) => ({ code: item.code, kind: "node" as const })),
  ];
  return sources.map(({ code, kind }) => {
    const row = stored.get(code);
    const offsets = row ? normalizeOffsets(row.offsets) : null;
    const fallback = defaultReminderPolicy(code);
    return {
      nodeCode: code,
      label: isReminderMilestone(code)
        ? (REMINDER_MILESTONES.find((item) => item.code === code)?.label ?? code)
        : (orderNodeDefinition(code)?.label ?? code),
      kind,
      deadline: deadlineLabel(code),
      enabled: row ? Number(row.enabled) === 1 : fallback.enabled,
      offsets: offsets ?? fallback.offsets,
      push: row ? Number(row.push) === 1 : fallback.push,
      configured: Boolean(row),
      updatedAt: row ? String(row.updatedAt ?? "") : "",
      updatedByName: row ? String(row.updatedByName ?? "") : "",
    };
  });
}

type SaveResult = { ok: true } | { ok: false; message: string; status: number };

function canEditOrg(user: User, orgId: string): boolean {
  if (user.role === "admin") return true;
  return user.role === "manager" && user.orgId === orgId && organizationKind(orgId) !== "leadership";
}

/** 保存整张策略表；只接受目录内的节点，提醒日必须是 0–90 的整数 */
export function saveReminderPolicies(user: User, orgId: string, raw: unknown): SaveResult {
  if (!orgId) return { ok: false, message: "请先选择要配置的组织", status: 400 };
  if (!canEditOrg(user, orgId)) return { ok: false, message: "只有管理员或本组织管理者可以修改提醒设置", status: 403 };
  if (!Array.isArray(raw)) return { ok: false, message: "提醒设置格式不正确", status: 400 };

  const catalog = new Set<string>([...REMINDER_MILESTONES.map((item) => item.code), ...ORDER_NODE_CATALOG.map((item) => item.code)]);
  const parsed: Array<{ key: string; policy: ReminderPolicy }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return { ok: false, message: "提醒设置格式不正确", status: 400 };
    const record = item as Record<string, unknown>;
    const key = String(record.nodeCode ?? "");
    if (!catalog.has(key)) return { ok: false, message: `未知的提醒节点：${key || "（空）"}`, status: 400 };
    const offsets = normalizeOffsets(record.offsets);
    if (!offsets) {
      return { ok: false, message: `「${key}」的提醒日不合法：需为 0–${MAX_REMINDER_OFFSET} 的整数，且至少选一天`, status: 400 };
    }
    const enabled = record.enabled === true || record.enabled === "true" || record.enabled === 1;
    const push = record.push === true || record.push === "true" || record.push === 1;
    if (!enabled && push) {
      return { ok: false, message: `「${key}」未启用时不能开启推送`, status: 400 };
    }
    parsed.push({ key, policy: { enabled, offsets, push } });
  }
  if (!parsed.length) return { ok: false, message: "没有可保存的提醒设置", status: 400 };

  const database = db();
  const stamp = now();
  database.exec("SAVEPOINT order_reminder_policies");
  try {
    for (const { key, policy } of parsed) {
      run(
        database,
        `INSERT INTO order_reminder_policies(org_id,node_code,enabled,offsets,push,updated_by,updated_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(org_id,node_code) DO UPDATE SET enabled=excluded.enabled, offsets=excluded.offsets,
           push=excluded.push, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
        orgId,
        key,
        policy.enabled ? 1 : 0,
        JSON.stringify(policy.offsets),
        policy.push ? 1 : 0,
        user.id,
        stamp,
      );
    }
    database.exec("RELEASE order_reminder_policies");
  } catch (error) {
    database.exec("ROLLBACK TO order_reminder_policies; RELEASE order_reminder_policies");
    throw error;
  }
  return { ok: true };
}
