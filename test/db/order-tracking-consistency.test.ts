import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import ExcelJS from "exceljs";
import { db, type User } from "../../app/lib/db.server";
import { importOrderTracking, previewOrderImport, type ImportResult } from "../../app/lib/order-tracking/import.server";
import { updateOrderNode } from "../../app/lib/order-tracking/store.server";
import { ORDER_FIELD_DEFINITIONS, ORDER_NODE_CATALOG } from "../../app/lib/order-tracking/catalog";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-order-tracking-"));
const databasePath = path.join(directory, "workbench.sqlite");
process.env.DATABASE_PATH = databasePath;
process.env.NODE_ENV = "test";

let database: ReturnType<typeof db>;
let adminId = "";
let seq = 0;

before(() => {
  database = db();
  const admin = database.prepare("SELECT id FROM users WHERE role='admin' LIMIT 1").get() as { id: string } | undefined;
  assert.ok(admin, "自举管理员应存在");
  adminId = admin.id;
});

after(async () => {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch {
    // Windows 下应用连接未关闭时临时目录可能删不掉，留给系统清理
  }
});

function seedOrg(name: string, kind: "department" | "leadership" = "department"): string {
  const id = `org-${++seq}`;
  const stamp = new Date().toISOString();
  database
    .prepare("INSERT INTO organizations(id,name,description,status,kind,created_by,created_at,updated_at) VALUES(?,?,?,'active',?,?,?,?)")
    .run(id, name, "", kind, adminId, stamp, stamp);
  return id;
}

function seedUser(name: string, role: "manager" | "member", orgId: string | null, active = 1): User {
  const id = `user-${++seq}`;
  const stamp = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO users(id,username,email,name,role,org_id,password_hash,must_change_password,is_active,created_at,updated_at)
       VALUES(?,?,?,?,?,?,'locked$',0,?,?,?)`,
    )
    .run(id, `u${seq}`, `u${seq}@local.invalid`, name, role, orgId, active, stamp, stamp);
  if (orgId) {
    database
      .prepare("INSERT INTO organization_memberships(user_id,org_id,role,joined_at,ended_at,created_by) VALUES(?,?,?,?,NULL,NULL)")
      .run(id, orgId, role, stamp);
  }
  return { id, username: `u${seq}`, email: "", name, role, orgId, orgName: null, isActive: active === 1, mustChangePassword: false };
}

function seedOrder(orgId: string, createdBy: string, contract: string, factory: string, factoryContractNo: string): string {
  const id = `order-${++seq}`;
  const stamp = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO sales_orders(id,org_id,customer_contract_no,factory,factory_contract_no,created_by,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(id, orgId, contract, factory, factoryContractNo, createdBy, stamp, stamp);
  return id;
}

function seedNode(orderId: string, assignee: User): void {
  const definition = ORDER_NODE_CATALOG[0]!;
  database
    .prepare(
      `INSERT INTO order_nodes(id,order_id,node_code,node_name,seq,department,status,is_mounted,assignee_id,assignee_name,updated_at)
       VALUES(?,?,?,?,?,'sales','pending',1,?,?,?)`,
    )
    .run(`node-${++seq}`, orderId, definition.code, definition.label, definition.seq, assignee.id, assignee.name, new Date().toISOString());
}

function seedReceiver(orgId: string, userId: string): void {
  database
    .prepare("INSERT INTO collaboration_receivers(id,org_id,user_id,created_by,created_at,active) VALUES(?,?,?,?,?,1)")
    .run(`receiver-${++seq}`, orgId, userId, adminId, new Date().toISOString());
}

async function seedWorkbook(rows: Array<{ contract: string; factory: string; factoryContractNo: string }>): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("跟单跟进表");
  const infoCount = ORDER_FIELD_DEFINITIONS.length;
  const flowCount = ORDER_NODE_CATALOG.length;
  sheet.addRow([
    "订单信息",
    ...Array.from({ length: infoCount - 1 }, () => ""),
    "工作流程查对",
    ...Array.from({ length: flowCount - 1 }, () => ""),
  ]);
  sheet.addRow([...ORDER_FIELD_DEFINITIONS.map((field) => field.label), ...ORDER_NODE_CATALOG.map((node) => node.headerText)]);
  for (const row of rows) {
    const values: string[] = Array.from({ length: infoCount + flowCount }, () => "");
    values[0] = row.contract;
    values[5] = row.factory;
    values[6] = row.factoryContractNo;
    sheet.addRow(values);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function importOutcome(outcome: Awaited<ReturnType<typeof importOrderTracking>>): ImportResult {
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.message);
  if (!outcome.ok) throw new Error("导入应成功");
  return outcome.data as ImportResult;
}

test("校验失败不遗留 SAVEPOINT：后续成功写入可被独立连接读到", () => {
  const orgId = seedOrg("Q1 组织");
  const tracker = seedUser("Q1 跟单", "member", orgId);
  const orderId = seedOrder(orgId, tracker.id, "Q1-1", "工厂 A", "F-Q1");
  seedNode(orderId, tracker);
  const code = ORDER_NODE_CATALOG[0]!.code;

  const failed = updateOrderNode(tracker, orderId, code, { action: "assign", assigneeId: "no-such-user" });
  assert.equal(failed.ok, false);

  const completed = updateOrderNode(tracker, orderId, code, { action: "complete" });
  assert.equal(completed.ok, true);

  const reader = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = reader.prepare("SELECT status FROM order_nodes WHERE order_id=? AND node_code=?").get(orderId, code) as
      { status: string } | undefined;
    assert.equal(row?.status, "done", "失败请求之后，成功请求必须已经提交并能被独立连接读到");
  } finally {
    reader.close();
  }
});

test("领导组在服务端导入入口被拒绝，预检与确认导入都不可用", () => {
  const orgId = seedOrg("Q2 领导组", "leadership");
  const user = seedUser("Q2 领导成员", "member", orgId);
  const buffer = Buffer.from("not-an-excel");

  const preview = previewOrderImport(user, buffer, orgId);
  assert.equal(preview.ok, false);
  assert.equal(preview.ok ? 0 : preview.status, 403);

  const imported = importOrderTracking(user, buffer, "x.xls", orgId);
  assert.equal(imported.ok, false);
  assert.equal(imported.ok ? 0 : imported.status, 403);
});

test("工厂合同号留空时，重复导入与同合同多工厂都按「工厂名」识别", async () => {
  const orgId = seedOrg("Q3 组织");
  const tracker = seedUser("Q3 跟单", "member", orgId);

  const first = await seedWorkbook([{ contract: "Q3-1", factory: "工厂 A", factoryContractNo: "" }]);
  const created = importOutcome(importOrderTracking(tracker, first, "first.xlsx", orgId));
  assert.equal(created.createdOrders, 1);
  assert.equal(created.failedRows, 0);

  const again = importOutcome(importOrderTracking(tracker, first, "first.xlsx", orgId));
  assert.equal(again.updatedOrders, 1, "同一文件重复导入应更新而不是撞唯一索引");
  assert.equal(again.failedRows, 0);

  const anotherFactory = await seedWorkbook([{ contract: "Q3-1", factory: "工厂 B", factoryContractNo: "" }]);
  const second = importOutcome(importOrderTracking(tracker, anotherFactory, "second.xlsx", orgId));
  assert.equal(second.createdOrders, 1, "同合同不同工厂（工厂合同号都为空）应能各自建单");
  assert.equal(second.failedRows, 0);
});

test("协作部门管理者只能改派到本部门成员，不能改到订单部门、第三方部门或无组织账号", () => {
  const orderOrg = seedOrg("Q4 订单部");
  const productOrg = seedOrg("Q4 产品部");
  const thirdOrg = seedOrg("Q4 第三方");
  const tracker = seedUser("Q4 跟单", "member", orderOrg);
  const productManager = seedUser("Q4 产品管理者", "manager", productOrg);
  const currentReceiver = seedUser("Q4 产品接收人", "member", productOrg);
  const otherReceiver = seedUser("Q4 产品接收人二", "member", productOrg);
  const orderColleague = seedUser("Q4 订单同事", "member", orderOrg);
  const outsider = seedUser("Q4 第三方成员", "member", thirdOrg);
  const noOrg = seedUser("Q4 无组织", "member", null);
  seedReceiver(productOrg, currentReceiver.id);
  seedReceiver(productOrg, otherReceiver.id);

  const orderId = seedOrder(orderOrg, tracker.id, "Q4-1", "工厂 Q4", "F-Q4");
  seedNode(orderId, tracker);
  const code = ORDER_NODE_CATALOG[0]!.code;

  const assigned = updateOrderNode(tracker, orderId, code, { action: "assign", assigneeId: currentReceiver.id });
  assert.equal(assigned.ok, true);

  const target = (userId: string | null) => updateOrderNode(productManager, orderId, code, { action: "assign", assigneeId: userId });
  assert.equal(target(orderColleague.id).ok, false, "不能改回订单所属部门");
  assert.equal(target(outsider.id).ok, false, "不能改到第三方部门");
  assert.equal(target(noOrg.id).ok, false, "不能改给无组织账号");
  assert.equal(target(null).ok, false, "本部门管理者不能清空责任人");

  const row = database.prepare("SELECT assignee_id AS assigneeId FROM order_nodes WHERE order_id=? AND node_code=?").get(orderId, code) as {
    assigneeId: string;
  };
  assert.equal(row.assigneeId, currentReceiver.id, "被拒绝的改派不能改变责任人");

  assert.equal(target(otherReceiver.id).ok, true, "改派给本部门接收人应成功");
});
