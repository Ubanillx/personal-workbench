import { randomUUID } from "node:crypto";
import { db, now, one, rows, run, type Db } from "../db.server";
import { ALL_ORDER_NODES, orderNodeDefinition, type OrderNodeDefinition } from "./catalog";
import { computeNodeDue, isOrderNodeAnchor, type OrderNodeAnchor, type OrderRuleDayType } from "./rules";

/**
 * 节点时效规则的读写与截止日重算。
 *
 * 规则行只存「组织显式配置的值」；行里为 null 的列回退到目录里的默认定义，
 * 这样新增默认时效（例如审核 S/C 最迟 2 个工作日）不需要回填存量组织。
 */

export type EffectiveNodeRule = {
  anchor: OrderNodeAnchor;
  leadDays: number | null;
  anchorNodeCode: string | null;
  dayType: OrderRuleDayType;
};

function definitionRule(definition: OrderNodeDefinition): EffectiveNodeRule {
  return {
    anchor: definition.anchor,
    leadDays: definition.leadDays,
    anchorNodeCode: definition.anchorNodeCode,
    dayType: definition.dayType,
  };
}

/** 首次导入时为组织补齐规则行；已存在的行不回改，避免覆盖显式配置 */
export function ensureOrderNodeRules(orgId: string): void {
  const database = db();
  const stamp = now();
  for (const definition of ALL_ORDER_NODES) {
    run(
      database,
      `INSERT OR IGNORE INTO order_node_rules(id,org_id,node_code,anchor,lead_days,anchor_node_code,day_type,dependency_codes,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      randomUUID(),
      orgId,
      definition.code,
      definition.anchor,
      definition.leadDays,
      definition.anchorNodeCode,
      definition.dayType,
      JSON.stringify(definition.dependencies),
      stamp,
    );
  }
}

export function loadOrderNodeRules(orgId: string, database: Db = db()): Map<string, EffectiveNodeRule> {
  const rules = new Map<string, EffectiveNodeRule>();
  for (const row of rows<Record<string, unknown>>(
    database,
    "SELECT node_code AS code, anchor, lead_days AS leadDays, anchor_node_code AS anchorNodeCode, day_type AS dayType FROM order_node_rules WHERE org_id=?",
    orgId,
  )) {
    const definition = orderNodeDefinition(String(row.code));
    const fallback = definition ? definitionRule(definition) : null;
    const anchor = isOrderNodeAnchor(row.anchor) ? row.anchor : (fallback?.anchor ?? null);
    rules.set(String(row.code), {
      anchor,
      leadDays: row.leadDays === null || row.leadDays === undefined ? (fallback?.leadDays ?? null) : Number(row.leadDays),
      anchorNodeCode:
        typeof row.anchorNodeCode === "string" && row.anchorNodeCode ? row.anchorNodeCode : (fallback?.anchorNodeCode ?? null),
      dayType: row.dayType === "workday" ? "workday" : (fallback?.dayType ?? "calendar"),
    });
  }
  // 目录里有、库里还没建行的节点：直接用目录默认值
  for (const definition of ALL_ORDER_NODES) {
    if (!rules.has(definition.code)) rules.set(definition.code, definitionRule(definition));
  }
  return rules;
}

type DueRow = {
  code: string;
  dueDate: string | null;
  sourceKind: string;
  completedAt: string | null;
  department: string;
};

/**
 * 按当前规则重算一张订单的自动截止日（手动日期节点不动）。
 * 上游节点完成 / 重开 / 不适用后调用，下游截止日随之出现或清空。
 */
export function recomputeOrderDueDates(database: Db, orderId: string): void {
  const order = one<{ orgId: string; factoryDue: string | null; customerEtd: string | null; createdAt: string }>(
    database,
    `SELECT org_id AS orgId, factory_contract_due AS factoryDue, customer_contract_etd AS customerEtd, created_at AS createdAt
       FROM sales_orders WHERE id=?`,
    orderId,
  );
  if (!order) return;
  const rules = loadOrderNodeRules(order.orgId, database);
  const nodes = rows<DueRow>(
    database,
    `SELECT node_code AS code, due_date AS dueDate, source_kind AS sourceKind, completed_at AS completedAt, department
       FROM order_nodes WHERE order_id=?`,
    orderId,
  );
  const byCode = new Map(nodes.map((node) => [node.code, node]));
  const orderCreated = String(order.createdAt ?? "").slice(0, 10) || null;
  const inspectionDate = byCode.get("inspection_date")?.dueDate ?? null;
  for (const node of nodes) {
    if (node.department !== "sales" || node.sourceKind === "date") continue;
    const rule = rules.get(node.code);
    if (!rule) continue;
    const upstream = rule.anchorNodeCode ? byCode.get(rule.anchorNodeCode) : undefined;
    const due = computeNodeDue(
      rule.anchor,
      rule.leadDays,
      {
        factoryDue: order.factoryDue,
        customerEtd: order.customerEtd,
        orderCreated,
        inspectionDate,
        anchorNodeCompletedAt: upstream?.completedAt ? upstream.completedAt.slice(0, 10) : null,
      },
      rule.dayType,
    );
    if ((node.dueDate ?? null) !== due) {
      run(database, "UPDATE order_nodes SET due_date=? WHERE order_id=? AND node_code=?", due, orderId, node.code);
    }
  }
}
