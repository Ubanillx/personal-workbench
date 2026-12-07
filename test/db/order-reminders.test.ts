import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import dayjs from "dayjs";
import { db, type User } from "../../app/lib/db.server";
import {
  listOrderReminders,
  markOrderRemindersRead,
  orderReminderNotifications,
  scanOrderReminderPushes,
} from "../../app/lib/order-tracking/reminders.server";
import { saveReminderPolicies } from "../../app/lib/order-tracking/reminder-policies.server";
import { recomputeOrderDueDates } from "../../app/lib/order-tracking/rule-store.server";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-order-reminders-"));
process.env.DATABASE_PATH = path.join(directory, "workbench.sqlite");
process.env.NODE_ENV = "test";

let database: ReturnType<typeof db>;
let adminId = "";
let seq = 0;
let adminUser: User;

before(() => {
  database = db();
  const admin = database.prepare("SELECT id, username, email, name, role FROM users WHERE role='admin' LIMIT 1").get() as
    { id: string; username: string; email: string; name: string; role: string } | undefined;
  assert.ok(admin, "自举管理员应存在");
  adminId = admin.id;
  adminUser = {
    id: admin.id,
    username: admin.username,
    email: admin.email,
    name: admin.name,
    role: "admin",
    orgId: null,
    orgName: null,
    isActive: true,
    mustChangePassword: false,
  };
});

after(async () => {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch {
    // Windows 下应用连接未关闭时临时目录可能删不掉，留给系统清理
  }
});

function seedOrg(name: string): string {
  const id = `org-${++seq}`;
  const stamp = new Date().toISOString();
  database
    .prepare(
      "INSERT INTO organizations(id,name,description,status,kind,created_by,created_at,updated_at) VALUES(?,?,?,'active','department',?,?,?)",
    )
    .run(id, name, "", adminId, stamp, stamp);
  return id;
}

function seedUser(name: string, role: "manager" | "member", orgId: string | null): User {
  const id = `user-${++seq}`;
  const stamp = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO users(id,username,email,name,role,org_id,password_hash,must_change_password,is_active,created_at,updated_at)
       VALUES(?,?,?,?,?,?,'locked$',0,1,?,?)`,
    )
    .run(id, `u${seq}`, `u${seq}@local.invalid`, name, role, orgId, stamp, stamp);
  if (orgId) {
    database
      .prepare("INSERT INTO organization_memberships(user_id,org_id,role,joined_at,ended_at,created_by) VALUES(?,?,?,?,NULL,NULL)")
      .run(id, orgId, role, stamp);
  }
  return { id, username: `u${seq}`, email: "", name, role, orgId, orgName: null, isActive: true, mustChangePassword: false };
}

function seedOrder(
  orgId: string,
  createdBy: string,
  contract: string,
  dates: { factoryDue?: string | null; customerEtd?: string | null; createdAt?: string } = {},
): string {
  const id = `order-${++seq}`;
  const stamp = dates.createdAt ?? new Date().toISOString();
  database
    .prepare(
      `INSERT INTO sales_orders(id,org_id,customer_contract_no,po_no,salesperson_name,customer_name,payment_terms,factory,factory_contract_no,
              factory_contract_due,customer_contract_etd,special_ops,progress_percent,source_file,source_sheet,source_row,created_by,created_at,updated_at)
       VALUES(?,?,'','','','','','','',?,?,'',0,'','',NULL,?,?,?)`,
    )
    .run(id, orgId, dates.factoryDue ?? null, dates.customerEtd ?? null, createdBy, stamp, stamp);
  return id;
}

function seedNode(
  orderId: string,
  code: string,
  dueDate: string | null,
  assigneeId: string | null = null,
  completedAt: string | null = null,
): void {
  const stamp = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO order_nodes(id,order_id,node_code,node_name,seq,department,status,is_mounted,assignee_id,assignee_name,
              due_date,completed_at,completed_by,completed_by_name,remark,raw_mark,source_kind,updated_at)
       VALUES(?,?,?,?,1,'sales',?,1,?,'',?,?,NULL,'','','','mark',?)`,
    )
    .run(`node-${++seq}`, orderId, code, code, completedAt ? "done" : "pending", assigneeId, dueDate, completedAt, stamp);
}

const today = (): string => dayjs().format("YYYY-MM-DD");
const shift = (days: number): string => dayjs().add(days, "day").format("YYYY-MM-DD");

function addWorkdays(days: number): string {
  let date = dayjs();
  let remaining = days;
  while (remaining > 0) {
    date = date.add(1, "day");
    if (date.day() !== 0 && date.day() !== 6) remaining -= 1;
  }
  return date.format("YYYY-MM-DD");
}

test("默认策略只命中提醒日：节点提前 3/1 天与当天，交期提前 7 天起", () => {
  const orgId = seedOrg("备选组织");
  const tracker = seedUser("提醒跟单", "member", orgId);
  const orderId = seedOrder(orgId, tracker.id, "R-1", { factoryDue: shift(7) });
  seedNode(orderId, "marking_material", shift(3), tracker.id);
  seedNode(orderId, "production_progress_confirm", shift(6), tracker.id);

  const reminders = listOrderReminders(tracker);
  const keys = reminders.map((item) => item.nodeCode);
  assert.ok(keys.includes("marking_material"), "提前 3 天应命中默认提醒日");
  assert.ok(!keys.includes("production_progress_confirm"), "提前 6 天不在默认 3/1/0 内");
  assert.ok(keys.includes("factory_due"), "工厂交期提前 7 天应提醒");
  assert.ok(
    reminders.every((item) => item.key.endsWith(`:${today()}`)),
    "提醒 key 带当天日期",
  );
});

test("已读只压当天，第二天按新 key 照常出现", () => {
  const orgId = seedOrg("已读组织");
  const tracker = seedUser("已读跟单", "member", orgId);
  const orderId = seedOrder(orgId, tracker.id, "R-2");
  seedNode(orderId, "marking_material", shift(1), tracker.id);

  const [reminder] = listOrderReminders(tracker);
  assert.ok(reminder, "提前 1 天应有提醒");
  assert.equal(orderReminderNotifications(tracker).length, 1);

  markOrderRemindersRead(tracker.id, [reminder.key]);
  assert.equal(orderReminderNotifications(tracker).length, 0, "当天点掉后不再返回");

  const tomorrowKey = `${reminder.baseKey}:${dayjs().add(1, "day").format("YYYY-MM-DD")}`;
  markOrderRemindersRead(tracker.id, [tomorrowKey]);
  assert.equal(orderReminderNotifications(tracker).length, 0, "明天的 key 不影响今天");
  assert.notEqual(reminder.key, tomorrowKey, "跨天 key 必须不同");
});

test("组织管理者可改本组织提醒日，管理员可改任意组织", () => {
  const orgId = seedOrg("策略组织");
  const otherOrgId = seedOrg("另一个组织");
  const manager = seedUser("策略管理者", "manager", orgId);
  const otherManager = seedUser("别的管理者", "manager", otherOrgId);
  const tracker = seedUser("策略跟单", "member", orgId);
  const orderId = seedOrder(orgId, tracker.id, "R-3");
  seedNode(orderId, "production_progress_confirm", shift(6), tracker.id);
  assert.ok(!listOrderReminders(tracker).some((item) => item.nodeCode === "production_progress_confirm"));

  const denied = saveReminderPolicies(otherManager, orgId, [
    { nodeCode: "production_progress_confirm", enabled: true, offsets: [7, 6, 5, 4, 3, 2, 1, 0], push: false },
  ]);
  assert.equal(denied.ok, false, "不能配置别的组织");

  const memberDenied = saveReminderPolicies(tracker, orgId, [
    { nodeCode: "production_progress_confirm", enabled: true, offsets: [7, 6, 5, 4, 3, 2, 1, 0], push: false },
  ]);
  assert.equal(memberDenied.ok, false, "普通成员不能修改提醒设置");

  const saved = saveReminderPolicies(manager, orgId, [
    { nodeCode: "production_progress_confirm", enabled: true, offsets: [7, 6, 5, 4, 3, 2, 1, 0], push: false },
  ]);
  assert.equal(saved.ok, true);
  assert.ok(
    listOrderReminders(tracker).some((item) => item.nodeCode === "production_progress_confirm"),
    "改成每天提醒后，提前 6 天也应出现",
  );

  const byAdmin = saveReminderPolicies(adminUser, orgId, [
    { nodeCode: "production_progress_confirm", enabled: false, offsets: [3, 1, 0], push: false },
  ]);
  assert.equal(byAdmin.ok, true);
  assert.ok(!listOrderReminders(tracker).some((item) => item.nodeCode === "production_progress_confirm"), "禁用后不再提醒");
});

test("开启推送：当天写通知给可见人，重复扫描不重复发", () => {
  const orgId = seedOrg("推送组织");
  seedUser("推送管理者", "manager", orgId);
  const tracker = seedUser("推送跟单", "member", orgId);
  const orderId = seedOrder(orgId, tracker.id, "R-4");
  seedNode(orderId, "marking_material", today(), tracker.id);

  saveReminderPolicies(adminUser, orgId, [{ nodeCode: "marking_material", enabled: true, offsets: [0], push: true }]);
  scanOrderReminderPushes();
  const first = database.prepare("SELECT COUNT(*) AS n FROM notifications WHERE event_type='order_due' AND order_id=?").get(orderId) as {
    n: number;
  };
  assert.equal(first.n, 2, "跟单员 + 本组织管理者各一条");

  scanOrderReminderPushes();
  const second = database.prepare("SELECT COUNT(*) AS n FROM notifications WHERE event_type='order_due' AND order_id=?").get(orderId) as {
    n: number;
  };
  assert.equal(second.n, first.n, "同一天重复扫描不重复发");
  const delivered = database
    .prepare("SELECT COUNT(*) AS n FROM order_reminder_deliveries WHERE reminder_key LIKE ?")
    .get(`order-reminder:${orderId}:%`) as { n: number };
  assert.equal(delivered.n, 2);
});

test("时效重算：订单导入日 + 工作日；上游完成后下游出现截止日，重开后清空", () => {
  const orgId = seedOrg("时效组织");
  const tracker = seedUser("时效跟单", "member", orgId);
  const orderId = seedOrder(orgId, tracker.id, "R-5", { createdAt: new Date().toISOString() });
  seedNode(orderId, "audit_sc", null, tracker.id);
  seedNode(orderId, "deposit_lc", null, tracker.id);

  recomputeOrderDueDates(database, orderId);
  const audit = database.prepare("SELECT due_date AS dueDate FROM order_nodes WHERE order_id=? AND node_code='audit_sc'").get(orderId) as {
    dueDate: string;
  };
  assert.equal(audit.dueDate, addWorkdays(2), "审核 S/C 按订单导入日 + 2 个工作日");
  const depositBefore = database
    .prepare("SELECT due_date AS dueDate FROM order_nodes WHERE order_id=? AND node_code='deposit_lc'")
    .get(orderId) as { dueDate: string | null };
  assert.equal(depositBefore.dueDate, null, "上游未完成时没有截止日");

  database
    .prepare("UPDATE order_nodes SET status='done', completed_at=? WHERE order_id=? AND node_code='audit_sc'")
    .run(`${today()}T08:00:00.000Z`, orderId);
  recomputeOrderDueDates(database, orderId);
  const depositAfter = database
    .prepare("SELECT due_date AS dueDate FROM order_nodes WHERE order_id=? AND node_code='deposit_lc'")
    .get(orderId) as { dueDate: string };
  assert.equal(depositAfter.dueDate, dayjs(today()).add(7, "day").format("YYYY-MM-DD"), "上游完成后 + 7 天");

  database.prepare("UPDATE order_nodes SET status='pending', completed_at=NULL WHERE order_id=? AND node_code='audit_sc'").run(orderId);
  recomputeOrderDueDates(database, orderId);
  const depositCleared = database
    .prepare("SELECT due_date AS dueDate FROM order_nodes WHERE order_id=? AND node_code='deposit_lc'")
    .get(orderId) as { dueDate: string | null };
  assert.equal(depositCleared.dueDate, null, "重开后下游截止日清空");
});
