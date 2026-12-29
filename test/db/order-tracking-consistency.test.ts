import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import ExcelJS from "exceljs";
import { db, type User } from "../../app/lib/db.server";
import {
  importOrderTracking,
  previewOrderImport,
  createOrderManually,
  type ImportResult,
} from "../../app/lib/order-tracking/import.server";
import { updateOrderNode, deleteOrder } from "../../app/lib/order-tracking/store.server";
import { ORDER_FIELD_DEFINITIONS, ORDER_NODE_CATALOG } from "../../app/lib/order-tracking/catalog";
import { SAMPLE_NODE_CATALOG } from "../../app/lib/sample-tracking/catalog";
import {
  actionableSampleNodes,
  createSample,
  deleteSample,
  listSamples,
  linkSampleToOrder,
  linkSamplesToOrder,
  orderSampleProgress,
  syncSampleLinksForOrder,
  updateSample,
  updateSampleNode,
} from "../../app/lib/sample-tracking/store.server";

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

test("是否需要线验由同货号工厂交期最早的首单驱动", () => {
  const productOrg = seedOrg("线验产品部");
  const salesOrg = seedOrg("线验销售部");
  const productUser = seedUser("线验产品", "member", productOrg);
  const tracker = seedUser("线验跟单", "member", salesOrg);
  const stamp = new Date().toISOString();
  const sampleId = `sample-${++seq}`;
  database
    .prepare("INSERT INTO sample_products(id,org_id,item_no,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run(sampleId, productOrg, "LY-001", productUser.id, stamp, stamp);
  database
    .prepare("INSERT INTO sample_nodes(id,sample_id,node_code,node_name,seq,status,source_kind,updated_at) VALUES(?,?,?,?,?,?,'mark',?)")
    .run(`node-${++seq}`, sampleId, "line_inspection", "是否需要线验", 12, "pending", stamp);

  const seedLinkedOrder = (contract: string, factoryDue: string): string => {
    const orderId = seedOrder(salesOrg, tracker.id, contract, "工厂 HY", `F-${contract}`);
    database.prepare("UPDATE sales_orders SET factory_contract_due=? WHERE id=?").run(factoryDue, orderId);
    database
      .prepare(
        `INSERT INTO order_nodes(id,order_id,node_code,node_name,seq,department,status,is_mounted,updated_at)
         VALUES(?,?,'line_inspection','是否线验',11,'sales','pending',1,?)`,
      )
      .run(`node-${++seq}`, orderId, stamp);
    database
      .prepare("INSERT INTO sample_order_links(sample_id,order_id,source,matched_at) VALUES(?,?,'item_no',?)")
      .run(sampleId, orderId, stamp);
    return orderId;
  };
  const earlyOrder = seedLinkedOrder("LY-EARLY", "2026-12-01");
  seedLinkedOrder("LY-LATE", "2027-02-01");

  const lineNode = () => listSamples(productUser, { sampleId })[0]!.nodes.find((node) => node.code === "line_inspection")!;
  assert.equal(lineNode().status, "pending");
  assert.match(lineNode().remark, /^需要（首单线验未完成）/u);

  database.prepare("UPDATE order_nodes SET status='done' WHERE order_id=? AND node_code='line_inspection'").run(earlyOrder);
  assert.equal(lineNode().status, "skipped", "首单线验完成后样品节点应跳过");
  assert.match(lineNode().remark, /^不需要（首单线验已完成/u);
});

test("导入跟单表可手动选择未关联样品，无货号时回填样品货号", async () => {
  const productOrg = seedOrg("手动关联产品部");
  const salesOrg = seedOrg("手动关联销售部");
  const productUser = seedUser("手动关联产品", "member", productOrg);
  const tracker = seedUser("手动关联跟单", "member", salesOrg);
  const stamp = new Date().toISOString();
  const sampleId = `sample-${++seq}`;
  database
    .prepare("INSERT INTO sample_products(id,org_id,item_no,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run(sampleId, productOrg, "MANUAL-001", productUser.id, stamp, stamp);
  database
    .prepare("INSERT INTO sample_nodes(id,sample_id,node_code,node_name,seq,status,source_kind,updated_at) VALUES(?,?,?,?,?,?,'mark',?)")
    .run(`node-${++seq}`, sampleId, "quote_docs", "报价资料是否提供", 1, "pending", stamp);

  const buffer = await seedWorkbook([{ contract: "MAN-1", factory: "工厂 M", factoryContractNo: "F-MAN" }]);
  const outcome = importOrderTracking(tracker, buffer, "manual.xlsx", salesOrg, new Map([[3, { sampleId, replaceItemNo: false }]]));
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.message);
  if (!outcome.ok) return;
  const result = outcome.data as ImportResult;
  assert.equal(result.manualLinks, 1);
  assert.equal(result.unlinkedRows.length, 0);

  const order = database.prepare("SELECT id, item_no AS itemNo FROM sales_orders WHERE customer_contract_no='MAN-1'").get() as {
    id: string;
    itemNo: string;
  };
  assert.equal(order.itemNo, "MANUAL-001", "没有货号时应回填样品货号");
  const link = database.prepare("SELECT source FROM sample_order_links WHERE sample_id=? AND order_id=?").get(sampleId, order.id) as
    { source: string } | undefined;
  assert.ok(link, "手动选择的样品应关联到订单");
});

test("无货号订单可在详情里补关联未关联样品，并回填货号", () => {
  const productOrg = seedOrg("详情关联产品部");
  const salesOrg = seedOrg("详情关联销售部");
  const productUser = seedUser("详情关联产品", "member", productOrg);
  const tracker = seedUser("详情关联跟单", "member", salesOrg);
  const stamp = new Date().toISOString();
  const sampleId = `sample-${++seq}`;
  database
    .prepare("INSERT INTO sample_products(id,org_id,item_no,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run(sampleId, productOrg, "DETAIL-001", productUser.id, stamp, stamp);
  database
    .prepare("INSERT INTO sample_nodes(id,sample_id,node_code,node_name,seq,status,source_kind,updated_at) VALUES(?,?,?,?,?,?,'mark',?)")
    .run(`node-${++seq}`, sampleId, "quote_docs", "报价资料是否提供", 1, "pending", stamp);

  const orderId = seedOrder(salesOrg, tracker.id, "DETAIL-ORDER", "工厂 D", "F-DETAIL");
  const linked = linkSampleToOrder(tracker, orderId, sampleId);
  assert.equal(linked.ok, true, linked.ok ? "" : linked.message);
  const order = database.prepare("SELECT item_no AS itemNo FROM sales_orders WHERE id=?").get(orderId) as { itemNo: string };
  assert.equal(order.itemNo, "DETAIL-001");
  const link = database.prepare("SELECT source FROM sample_order_links WHERE sample_id=? AND order_id=?").get(sampleId, orderId) as
    { source: string } | undefined;
  assert.ok(link, "详情补关联应写入 sample_order_links");

  const again = linkSampleToOrder(tracker, orderId, sampleId);
  assert.equal(again.ok, true, "已有货号仍可关联，重复关联保持幂等");

  const secondOrder = seedOrder(salesOrg, tracker.id, "DETAIL-ORDER-2", "工厂 D2", "F-DETAIL-2");
  const reused = linkSampleToOrder(tracker, secondOrder, sampleId);
  assert.equal(reused.ok, true, reused.ok ? "" : reused.message);
  const linkCount = database.prepare("SELECT COUNT(*) AS n FROM sample_order_links WHERE sample_id=?").get(sampleId) as { n: number };
  assert.equal(linkCount.n, 2, "同一张样品可以继续关联其他无货号订单");
});

test("041 迁移纠正同货号错厂自动关联，保留手动关联与历史节点", () => {
  const legacy = new DatabaseSync(":memory:");
  try {
    legacy.exec(`
      CREATE TABLE organizations(id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE sample_products(id TEXT PRIMARY KEY, org_id TEXT, item_no TEXT, factory TEXT);
      CREATE UNIQUE INDEX idx_sample_products_item ON sample_products(org_id,item_no);
      CREATE TABLE sales_orders(id TEXT PRIMARY KEY, item_no TEXT, factory TEXT);
      CREATE TABLE sample_order_links(sample_id TEXT, order_id TEXT, source TEXT, matched_at TEXT, PRIMARY KEY(sample_id,order_id));
      CREATE TABLE order_nodes(id TEXT, department TEXT, is_mounted INTEGER, status TEXT);
      INSERT INTO organizations VALUES('product','active');
      INSERT INTO sample_products VALUES('sample','product','ITEM','Factory A');
      INSERT INTO sales_orders VALUES('correct','ITEM',' Factory A '),('wrong','ITEM','Factory B'),('manual','OTHER','Factory C');
      INSERT INTO sample_order_links VALUES('sample','correct','item_no','old'),('sample','wrong','item_no','old'),('sample','manual','manual','old');
      INSERT INTO order_nodes VALUES('legacy-product','product',1,'done'),('sales','sales',1,'done');
    `);
    legacy.exec(fs.readFileSync(path.resolve("server/src/db/migrations/041_order_sample_multi_link.sql"), "utf8"));
    assert.deepEqual(
      legacy
        .prepare("SELECT order_id FROM sample_order_links ORDER BY order_id")
        .all()
        .map((row) => row.order_id),
      ["correct", "manual"],
    );
    const retired = legacy.prepare("SELECT is_mounted,status FROM order_nodes WHERE id='legacy-product'").get();
    assert.equal(retired?.is_mounted, 0);
    assert.equal(retired?.status, "done");
    assert.equal(legacy.prepare("SELECT is_mounted FROM order_nodes WHERE id='sales'").get()?.is_mounted, 1);
    assert.doesNotThrow(() => legacy.exec("INSERT INTO sample_products VALUES('another','product','ITEM','Factory B')"));
    assert.throws(() => legacy.exec("INSERT INTO sample_products VALUES('duplicate','product','ITEM','Factory A')"));
  } finally {
    legacy.close();
  }
});

test("多样品关联按货号和工厂隔离，手动关联保留已有样品并验证整批权限", () => {
  const productOrg = seedOrg("多样品产品部");
  const salesOrg = seedOrg("多样品跟单部");
  const product = seedUser("多样品产品", "member", productOrg);
  const tracker = seedUser("多样品跟单", "member", salesOrg);
  const outsider = seedUser("外部跟单", "member", seedOrg("外部组织"));
  const first = createSample(product, { itemNo: "MULTI-A", factory: "工厂 A" });
  const otherFactory = createSample(product, { itemNo: "MULTI-A", factory: "工厂 B" });
  const second = createSample(product, { itemNo: "MULTI-B", factory: "工厂 A" });
  assert.ok(first.ok && otherFactory.ok && second.ok);
  const order = createOrderManually(tracker, { customerContractNo: "MULTI-ORDER", itemNo: "MULTI-A", factory: "工厂 A" }, salesOrg);
  assert.ok(order.ok);
  assert.deepEqual(
    orderSampleProgress({ id: order.data.id }).map((sample) => sample.sampleId),
    [first.data.id],
  );
  assert.equal(linkSamplesToOrder(outsider, order.data.id, [second.data.id]).ok, false);
  assert.equal(linkSamplesToOrder(tracker, order.data.id, [second.data.id, "missing"]).ok, false);
  assert.equal(orderSampleProgress({ id: order.data.id }).length, 1, "无效批次不得写入部分关联");
  assert.equal(linkSamplesToOrder(tracker, order.data.id, [second.data.id, second.data.id]).ok, true);
  syncSampleLinksForOrder(database, order.data.id, "MULTI-A");
  assert.equal(orderSampleProgress({ id: order.data.id }).length, 2, "重新导入保留人工添加的第二个样品");
  assert.equal(
    updateSampleNode(product, second.data.id, "hd_photos", { action: "complete", remark: "https://example.com/hd.jpg" }).ok,
    true,
  );
  const hd = orderSampleProgress({ id: order.data.id })
    .find((sample) => sample.sampleId === second.data.id)
    ?.nodes.find((node) => node.code === "hd_photos");
  assert.equal(hd?.remark, "https://example.com/hd.jpg");
  assert.equal(hd?.status, "done");
  assert.equal(updateOrderNode(tracker, order.data.id, "line_inspection", { action: "complete" }).ok, true);
  assert.equal(
    actionableSampleNodes(tracker).find((node) => node.sampleId === second.data.id)?.progressPercent,
    10,
    "任务进度与首单线验派生后的样品完成率一致",
  );
  const missingFactory = createSample(product, { itemNo: "MULTI-A" });
  assert.ok(missingFactory.ok);
  assert.equal(orderSampleProgress({ id: order.data.id }).length, 2, "缺工厂样品不得自动串联");
  assert.equal(actionableSampleNodes(outsider).length, 0);
});

test("手动新建样品生成 11 个节点，并按货号和工厂关联已有订单", () => {
  const productOrg = seedOrg("新建样品产品部");
  const salesOrg = seedOrg("新建样品销售部");
  const productUser = seedUser("新建样品产品", "member", productOrg);
  const tracker = seedUser("新建样品跟单", "member", salesOrg);
  const orderId = seedOrder(salesOrg, tracker.id, "NEW-SAMPLE-ORDER", "工厂 NS", "F-NS");
  database.prepare("UPDATE sales_orders SET item_no='NEW-S' WHERE id=?").run(orderId);

  const created = createSample(productUser, { itemNo: "NEW-S", factory: "工厂 NS", sampleType: "自主开发", designer: "设计 A" });
  assert.equal(created.ok, true, created.ok ? "" : created.message);
  if (!created.ok) return;
  const nodes = database.prepare("SELECT COUNT(*) AS n FROM sample_nodes WHERE sample_id=?").get(created.data.id) as { n: number };
  assert.equal(nodes.n, SAMPLE_NODE_CATALOG.length);
  const link = database.prepare("SELECT source FROM sample_order_links WHERE sample_id=? AND order_id=?").get(created.data.id, orderId) as
    { source: string } | undefined;
  assert.ok(link, "新建样品应按货号关联已有订单");

  const duplicate = createSample(productUser, { itemNo: "NEW-S", factory: "工厂 NS" });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.code, "ITEM_EXISTS");

  const todo = actionableSampleNodes(productUser);
  assert.equal(todo.length, SAMPLE_NODE_CATALOG.length - 1, "仅派生线验不进入样品待办");
  assert.ok(todo.some((node) => node.nodeCode === "hd_photos"));
  const trackerNodes = actionableSampleNodes(tracker);
  assert.equal(trackerNodes.length, todo.length, "跟单可查看关联样品的待办");
  assert.ok(
    trackerNodes.every((node) => !node.canEdit),
    "跟单不能修改产品部样品",
  );
  assert.equal(updateSampleNode(productUser, created.data.id, "unpack", { action: "complete" }).ok, true);
  assert.equal(actionableSampleNodes(productUser).length, SAMPLE_NODE_CATALOG.length - 2);
  assert.equal(
    updateSampleNode(productUser, created.data.id, "hd_photos", {
      action: "complete",
      remark: "https://nas.example/hd/a.jpg",
    }).ok,
    true,
  );
  const hdNode = listSamples(productUser, { sampleId: created.data.id })[0]?.nodes.find((node) => node.code === "hd_photos");
  assert.equal(hdNode?.status, "done");
  assert.equal(hdNode?.remark, "https://nas.example/hd/a.jpg");
  assert.equal(updateSampleNode(productUser, created.data.id, "hd_photos", { action: "reopen" }).ok, true);
  const cleared = listSamples(productUser, { sampleId: created.data.id })[0]?.nodes.find((node) => node.code === "hd_photos");
  assert.equal(cleared?.status, "pending");
  assert.equal(cleared?.remark, "");

  assert.equal(deleteSample(tracker, created.data.id).ok, false, "非产品部账号不能删除样品");
  assert.equal(deleteSample(productUser, created.data.id).ok, true, "样品创建人可以删除");
  const left = database.prepare("SELECT COUNT(*) AS n FROM sample_products WHERE id=?").get(created.data.id) as { n: number };
  assert.equal(left.n, 0);
});

test("编辑样品基础信息校验唯一性并重建关联与节点截止日", () => {
  const productOrg = seedOrg("编辑样品产品部");
  const salesOrg = seedOrg("编辑样品销售部");
  const productUser = seedUser("编辑样品产品", "member", productOrg);
  const tracker = seedUser("编辑样品跟单", "member", salesOrg);
  const orderA = seedOrder(salesOrg, tracker.id, "EDIT-A", "工厂 EA", "F-EA");
  const orderB = seedOrder(salesOrg, tracker.id, "EDIT-B", "工厂 EB", "F-EB");
  database.prepare("UPDATE sales_orders SET item_no='EDIT-S' WHERE id=?").run(orderA);
  database.prepare("UPDATE sales_orders SET item_no='EDIT-S2' WHERE id=?").run(orderB);

  const created = createSample(productUser, { itemNo: "EDIT-S", factory: "工厂 EA", requiredSampleDate: "2026-12-21" });
  assert.ok(created.ok);
  if (!created.ok) return;
  const id = created.data.id;
  assert.equal(
    listSamples(productUser, { sampleId: id })[0]?.nodes.find((node) => node.code === "hd_photos")?.dueDate,
    "2026-12-28",
    "新建时按到样日估算高清图截止日",
  );
  const other = createSample(productUser, { itemNo: "EDIT-DUP", factory: "工厂 EA" });
  assert.ok(other.ok);

  const duplicate = updateSample(productUser, id, { itemNo: "EDIT-DUP", factory: "工厂 EA" });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.code, "ITEM_EXISTS");
  const invalidDate = updateSample(productUser, id, { itemNo: "EDIT-S", factory: "工厂 EA", requiredSampleDate: "2026/12/22" });
  assert.equal(invalidDate.ok, false);
  if (!invalidDate.ok) assert.equal(invalidDate.code, "VALIDATION_ERROR");

  const updated = updateSample(productUser, id, {
    itemNo: "EDIT-S2",
    factory: "工厂 EB",
    sampleType: "客户需求 A",
    designer: "设计师 B",
    color: "藏青",
    imageUrl: "https://example.com/a.jpg",
    plannedSampleDate: "2026-12-10",
    requiredSampleDate: "2026-12-22",
  });
  assert.ok(updated.ok);
  if (!updated.ok) return;
  const sample = listSamples(productUser, { sampleId: id })[0]!;
  assert.equal(sample.itemNo, "EDIT-S2");
  assert.equal(sample.factory, "工厂 EB");
  assert.equal(sample.sampleType, "客户需求 A");
  assert.equal(sample.designer, "设计师 B");
  assert.equal(sample.color, "藏青");
  assert.equal(sample.imageUrl, "https://example.com/a.jpg");
  assert.equal(sample.plannedSampleDate, "2026-12-10");
  assert.equal(sample.requiredSampleDate, "2026-12-22");
  assert.equal(sample.nodes.find((node) => node.code === "hd_photos")?.dueDate, "2026-12-29", "改到样日后重算高清图截止日");
  const links = database.prepare("SELECT order_id AS orderId FROM sample_order_links WHERE sample_id=? ORDER BY order_id").all(id) as {
    orderId: string;
  }[];
  assert.deepEqual(
    links.map((link) => link.orderId),
    [orderB],
    "改货号和工厂后按新值重建自动关联",
  );

  assert.equal(updateSample(tracker, id, { itemNo: "EDIT-S2", factory: "工厂 EB" }).ok, false, "其他组织跟单只读");

  const cleared = updateSample(productUser, id, {
    itemNo: "EDIT-S2",
    factory: "工厂 EB",
    plannedSampleDate: null,
    requiredSampleDate: null,
  });
  assert.ok(cleared.ok);
  const clearedSample = listSamples(productUser, { sampleId: id })[0]!;
  assert.equal(clearedSample.plannedSampleDate, null);
  assert.equal(clearedSample.requiredSampleDate, null);
  assert.equal(clearedSample.nodes.find((node) => node.code === "hd_photos")?.dueDate, null, "清空到样日后估算截止日一并清空");

  const targetOrg = seedOrg("编辑样品目标组织");
  const admin: User = {
    id: adminId,
    username: "admin",
    email: "",
    name: "管理员",
    role: "admin",
    orgId: null,
    orgName: null,
    isActive: true,
    mustChangePassword: false,
  };
  const moved = updateSample(admin, id, { orgId: targetOrg, itemNo: "EDIT-S2", factory: "工厂 EB" });
  assert.ok(moved.ok, moved.ok ? "" : moved.message);
  assert.equal(listSamples(productUser, { sampleId: id }).length, 0, "移出组织后原组织不再可见");
  assert.equal(listSamples(admin, { sampleId: id })[0]?.orgId, targetOrg);
});

test("助理之间互不可见样品，产品员可看自己与名下助理，组织管理者可看全组织", () => {
  const productOrg = seedOrg("样品隔离产品部");
  const manager = seedUser("样品隔离经理", "manager", productOrg);
  const product = seedUser("样品隔离产品员", "member", productOrg);
  const assistantA = seedUser("样品隔离助理A", "member", productOrg);
  const assistantB = seedUser("样品隔离助理B", "member", productOrg);
  database.prepare("UPDATE organization_memberships SET is_product=1 WHERE org_id=? AND user_id=?").run(productOrg, product.id);
  database.prepare("INSERT INTO work_visibility(org_id,viewer_id,subject_id) VALUES(?,?,?)").run(productOrg, product.id, assistantA.id);

  const ownA = createSample(assistantA, { itemNo: "SEP-A", factory: "工厂 A" });
  const ownB = createSample(assistantB, { itemNo: "SEP-B", factory: "工厂 B" });
  const ownP = createSample(product, { itemNo: "SEP-P", factory: "工厂 P" });
  const ownM = createSample(manager, { itemNo: "SEP-M", factory: "工厂 M" });
  assert.ok(ownA.ok && ownB.ok && ownP.ok && ownM.ok);
  if (!ownA.ok || !ownB.ok || !ownP.ok || !ownM.ok) return;

  assert.deepEqual(
    listSamples(assistantA).map((sample) => sample.itemNo),
    ["SEP-A"],
  );
  assert.deepEqual(
    listSamples(assistantB).map((sample) => sample.itemNo),
    ["SEP-B"],
  );
  assert.deepEqual(
    listSamples(product)
      .map((sample) => sample.itemNo)
      .toSorted(),
    ["SEP-A", "SEP-P"],
    "产品员只看自己与名下助理的样品",
  );
  assert.deepEqual(
    listSamples(manager)
      .map((sample) => sample.itemNo)
      .toSorted(),
    ["SEP-A", "SEP-B", "SEP-M", "SEP-P"],
  );
  assert.equal(listSamples(assistantA, { sampleId: ownB.data.id }).length, 0, "助理不能查看同组织其他助理的样品");
  assert.equal(updateSampleNode(assistantA, ownB.data.id, "unpack", { action: "complete" }).ok, false);
  assert.equal(updateSampleNode(product, ownA.data.id, "unpack", { action: "complete" }).ok, true, "产品员可维护名下助理的样品");
});

test("手动新建订单生成 27 个节点，并按货号关联已有样品", () => {
  const productOrg = seedOrg("新建订单产品部");
  const salesOrg = seedOrg("新建订单销售部");
  const productUser = seedUser("新建订单产品", "member", productOrg);
  const tracker = seedUser("新建订单跟单", "member", salesOrg);
  const stamp = new Date().toISOString();
  const sampleId = `sample-${++seq}`;
  database
    .prepare("INSERT INTO sample_products(id,org_id,item_no,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run(sampleId, productOrg, "NEW-O", productUser.id, stamp, stamp);
  database.prepare("UPDATE sample_products SET factory='工厂 MO' WHERE id=?").run(sampleId);

  const created = createOrderManually(
    tracker,
    { customerContractNo: "MANUAL-ORDER", factory: "工厂 MO", factoryContractNo: "F-MO", itemNo: "NEW-O" },
    salesOrg,
  );
  assert.equal(created.ok, true, created.ok ? "" : created.message);
  if (!created.ok) return;
  const nodes = database.prepare("SELECT COUNT(*) AS n FROM order_nodes WHERE order_id=?").get(created.data.id) as { n: number };
  assert.equal(nodes.n, ORDER_NODE_CATALOG.length, "只生成 27 个销售节点");
  const link = database.prepare("SELECT sample_id FROM sample_order_links WHERE order_id=?").get(created.data.id) as
    { sample_id: string } | undefined;
  assert.equal(link?.sample_id, sampleId);

  const duplicate = createOrderManually(tracker, { customerContractNo: "MANUAL-ORDER", factoryContractNo: "F-MO" }, salesOrg);
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.code, "ORDER_EXISTS");

  const outsider = seedUser("新建订单外部", "member", seedOrg("新建订单外部组织"));
  assert.equal(deleteOrder(outsider, created.data.id).ok, false, "不可见账号不能删除订单");
  assert.equal(deleteOrder(tracker, created.data.id).ok, true, "订单导入人可以删除");
  const leftOrders = database.prepare("SELECT COUNT(*) AS n FROM sales_orders WHERE id=?").get(created.data.id) as { n: number };
  const leftNodes = database.prepare("SELECT COUNT(*) AS n FROM order_nodes WHERE order_id=?").get(created.data.id) as { n: number };
  const leftLinks = database.prepare("SELECT COUNT(*) AS n FROM sample_order_links WHERE order_id=?").get(created.data.id) as { n: number };
  assert.equal(leftOrders.n, 0);
  assert.equal(leftNodes.n, 0);
  assert.equal(leftLinks.n, 0);
});
