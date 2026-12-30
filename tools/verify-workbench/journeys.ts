import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Workbook, type Worksheet } from "exceljs";
import type { Browser, Locator, Page } from "playwright-core";
import { ACCOUNTS, IDS, type AccountKey } from "../contract/fixture";
import { capture, check, log, observe, output } from "./report";

const modules = [
  {
    route: "orders",
    name: "订单",
    key: "客户合同号",
    manual: "QA-ORDER-A",
    imported: "QA-ORDER-B",
    node: "审核SC",
    form: "跟单表",
    search: "合同号 / PO / 货号 / 客户",
    empty: "还没有订单",
  },
  {
    route: "samples",
    name: "样品",
    key: "货号",
    manual: "QA-ITEM-A",
    imported: "QA-ITEM-B",
    node: "样品",
    form: "样品表",
    search: "货号 / 设计师 / 工厂 / 跟进人",
    empty: "还没有样品",
  },
] as const;
type Module = (typeof modules)[number];
const factory = "验证工厂";
const button = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(name.split("").join("\\s*")) });
const cell = (page: Page, key: string) => page.getByRole("row").getByText(key, { exact: true });

async function login(page: Page, role: AccountKey, testError = false): Promise<void> {
  const account = ACCOUNTS[role];
  log("打开登录表单 " + role);
  await page.goto("/login?redirectTo=/orders");
  await page.getByPlaceholder("用户名").fill(account.username);
  const password = page.getByPlaceholder("密码", { exact: true });
  if (testError) {
    await password.fill("invalid-fixture-value");
    await capture(page, "提交错误密码");
    await button(page, "登录").click();
    await page.getByText("用户名或密码不正确").waitFor();
    assert.equal((await page.request.get("/api/auth/me")).status(), 401);
    await capture(page, "错误提示可见，身份接口返回 401");
  }
  await password.fill(account.password);
  await button(page, "登录").click();
  await page.waitForURL("**/orders");
  await button(page, "新建订单").waitFor();
  const response = await page.request.get("/api/auth/me");
  assert.equal(response.status(), 200);
  const {
    data: { user },
  } = await response.json();
  assert.equal(user.username, account.username);
  assert.equal(user.role, role === "admin" ? "admin" : role.startsWith("manager") ? "manager" : "member");
  log("已核对登录身份 " + role + " " + user.role);
}

function sampleImageFile(): string {
  const filePath = path.join(output, "sample-image.png");
  fs.writeFileSync(
    filePath,
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  );
  return filePath;
}

function records(db: DatabaseSync, mod: Module, key: string, expected: number): void {
  const query =
    mod.route === "orders"
      ? "SELECT factory FROM sales_orders WHERE customer_contract_no=?"
      : "SELECT factory FROM sample_products WHERE item_no=?";
  const rows = db.prepare(query).all(key);
  log(key + " SQLite " + JSON.stringify(rows));
  assert.equal(rows.length, expected, key + " 记录数量");
  if (expected) assert.equal(rows[0]?.factory, factory);
}

async function waitForHydration(page: Page, text: string): Promise<void> {
  await page.waitForFunction((needle: string) => {
    const doc = (
      globalThis as unknown as {
        document: { querySelectorAll(selector: string): ArrayLike<{ textContent: string | null }> };
      }
    ).document;
    const target = Array.from(doc.querySelectorAll("button")).find((item) => (item.textContent ?? "").replace(/\s/g, "").includes(needle));
    return Boolean(target && Object.keys(target).some((key) => key.startsWith("__reactProps")));
  }, text);
}

async function openList(page: Page, mod: Module): Promise<void> {
  // SSR 表格先于事件绑定出现。通知组件的首次请求由客户端挂载触发。
  await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/notifications"),
    page.goto("/" + mod.route),
  ]);
  await waitForHydration(page, "新建" + mod.name);
  await button(page, "新建" + mod.name).waitFor();
}

async function create(page: Page, mod: Module, db: DatabaseSync): Promise<void> {
  await openList(page, mod);
  await button(page, "新建" + mod.name).click();
  await page.getByLabel(mod.key, { exact: true }).fill(mod.manual);
  await page.getByLabel("工厂", { exact: true }).fill(factory);
  if (mod.route === "orders") await page.getByLabel("货号", { exact: true }).fill(modules[1].manual);
  if (mod.route === "samples") {
    await page.locator('input[type="file"]').setInputFiles(sampleImageFile());
    await page.getByRole("img", { name: "产品图片预览" }).waitFor();
  }
  await capture(page, "提交新建" + mod.name);
  await button(page, "创建" + mod.name).click();
  await page.getByText(mod.name + " " + mod.manual + " 已创建").waitFor();
  records(db, mod, mod.manual, 1);
  if (mod.route === "samples") {
    const created = db.prepare("SELECT id, image_url FROM sample_products WHERE item_no=?").get(mod.manual) as
      { id: string; image_url: string } | undefined;
    assert.ok(created, "样品记录应存在");
    assert.match(created.image_url, /^\/api\/samples\/image\/[0-9a-f-]{36}\/[0-9a-f-]+\.png$/u);
    assert.ok(created.image_url.startsWith(`/api/samples/image/${created.id}/`), "新建图片应归档到样品目录");
    const createdImage = await page.request.get(created.image_url);
    assert.equal(createdImage.status(), 200);
    assert.match(createdImage.headers()["content-type"] ?? "", /^image\/png/u);
  }
  await openList(page, mod);
  await cell(page, mod.manual).click();
  const node = page.getByRole("checkbox", { name: mod.node, exact: true });
  await node.waitFor();
  assert.equal(await node.isChecked(), false);
  if (mod.route === "samples") await page.getByRole("dialog").getByText(modules[0].manual, { exact: true }).waitFor();
  await node.click();
  await page.getByRole("dialog", { name: "确认完成节点" }).waitFor();
  await capture(page, "确认完成「" + mod.node + "」");
  await page.getByRole("button", { name: /^确\s*认$/u }).click();
  await page.getByText(mod.route === "orders" ? "已更新，汇总进度同步刷新" : "节点已更新").waitFor();
  await page.reload();
  await node.waitFor();
  assert(await node.isChecked(), mod.node + " 刷新后应保持完成");
  await node.scrollIntoViewIfNeeded();
  await capture(page, "重新加载后节点仍已完成");
  if (mod.route === "samples") {
    const sampleImagePath = sampleImageFile();
    await button(page, "编辑资料").click();
    const dialog = page.getByRole("dialog", { name: /编辑样品资料/u });
    await dialog.waitFor();
    await dialog.getByLabel("样品类型", { exact: true }).fill("客户需求 验证客户");
    await dialog.getByLabel("设计师", { exact: true }).fill("验证设计师");
    await dialog.locator('input[type="file"]').setInputFiles(sampleImagePath);
    await dialog.getByRole("img", { name: "产品图片预览" }).waitFor();
    await capture(page, "修改样品基础信息并上传产品图片");
    await dialog.getByRole("button", { name: /保存修改/u }).click();
    await page.getByText("样品资料已更新").waitFor();
    const stored = db.prepare("SELECT sample_type, designer, image_url FROM sample_products WHERE item_no=?").get(mod.manual) as
      { sample_type: string; designer: string; image_url: string } | undefined;
    assert.equal(stored?.sample_type, "客户需求 验证客户");
    assert.equal(stored?.designer, "验证设计师");
    assert.match(stored?.image_url ?? "", /^\/api\/samples\/image\/[0-9a-f-]{36}\/[0-9a-f-]+\.png$/u);
    const imageResponse = await page.request.get(stored!.image_url);
    assert.equal(imageResponse.status(), 200);
    assert.match(imageResponse.headers()["content-type"] ?? "", /^image\/png/u);
    await page.reload();
    await button(page, "编辑资料").waitFor();
    await page
      .getByRole("img", { name: `${mod.manual} 产品图片` })
      .first()
      .waitFor();
    await page.getByText("验证设计师").first().waitFor();
    await capture(page, "刷新后样品基础信息与产品图片已保存");
    await page.goto("/samples");
    const sampleRow = page.getByRole("row").filter({ hasText: mod.manual });
    await sampleRow.getByRole("img", { name: `${mod.manual} 产品图片` }).waitFor();
    await capture(page, "列表货号旁显示产品图片缩略图");
  }
}

async function download(page: Page, target: Locator, filename: string): Promise<Workbook> {
  const [file] = await Promise.all([page.waitForEvent("download"), target.click()]);
  assert.match(file.suggestedFilename(), /\.xlsx$/iu);
  const local = path.join(output, filename);
  await file.saveAs(local);
  log("下载 " + file.suggestedFilename() + " → " + filename);
  const book = new Workbook();
  await book.xlsx.readFile(local);
  return book;
}

function column(sheet: Worksheet, label: string): number {
  let index = 0;
  sheet.getRow(2).eachCell((value, col) => {
    if (value.text.trim() === label) index = col;
  });
  assert(index > 0, "缺少表头 " + label);
  return index;
}

async function importFile(page: Page, mod: Module, db: DatabaseSync): Promise<void> {
  await openList(page, mod);
  await button(page, "导入" + mod.form).click();
  const link = page.getByRole("link", { name: "下载" + mod.form + "模板" });
  const book = await download(page, link, mod.route + "-template.xlsx");
  const sheet = book.worksheets[0];
  assert(sheet);
  sheet.getRow(3).getCell(column(sheet, mod.key)).value = mod.imported;
  sheet.getRow(3).getCell(column(sheet, "工厂")).value = factory;
  if (mod.route === "orders") sheet.getRow(3).getCell(column(sheet, "货号")).value = modules[1].imported;
  const input = path.join(output, mod.route + "-input.xlsx");
  await book.xlsx.writeFile(input);
  log("上传 " + input);
  await page.locator('input[type="file"]').setInputFiles(input);
  await page.getByText("可导入 1", { exact: true }).waitFor();
  records(db, mod, mod.imported, 0);
  await capture(page, "预检通过，尚未写入");
  await button(page, "确认导入").click();
  await page
    .getByText(/导入完成：成功 1 行，失败 0 行/u)
    .first()
    .waitFor();
  await openList(page, mod);
  await cell(page, mod.imported).waitFor();
  records(db, mod, mod.imported, 1);
  await capture(page, "重新打开列表，已写入 " + mod.imported);
}

async function search(page: Page, mod: Module, q: string): Promise<void> {
  const input = page.getByPlaceholder(mod.search, { exact: true });
  await input.fill(q);
  log("提交筛选 q=" + q);
  await input.press("Enter");
  await page.waitForURL((url) => (url.searchParams.get("q") ?? "") === q);
}

async function filter(page: Page, mod: Module): Promise<void> {
  await openList(page, mod);
  await cell(page, mod.manual).waitFor();
  await cell(page, mod.imported).waitFor();
  await capture(page, "筛选前两条记录");
  await search(page, mod, mod.imported);
  await cell(page, mod.manual).waitFor({ state: "hidden" });
  await cell(page, mod.imported).waitFor();
  await capture(page, "仅命中 " + mod.imported);
  await search(page, mod, "QA-NONE");
  await page.getByText(mod.empty, { exact: false }).waitFor();
  assert(await button(page, "导出").isDisabled());
  await capture(page, "无匹配，导出禁用");
  await search(page, mod, "");
  await cell(page, mod.manual).waitFor();
  await cell(page, mod.imported).waitFor();
  await capture(page, "清空后两条记录恢复");
}

async function exportFile(page: Page, mod: Module): Promise<void> {
  await openList(page, mod);
  await cell(page, mod.manual).waitFor();
  await cell(page, mod.imported).waitFor();
  await search(page, mod, mod.imported);
  await cell(page, mod.manual).waitFor({ state: "hidden" });
  await cell(page, mod.imported).waitFor();
  await capture(page, "导出当前筛选结果");
  const book = await download(page, button(page, "导出"), mod.route + "-export.xlsx");
  const sheet = book.worksheets[0];
  assert(sheet);
  assert.equal(sheet.rowCount, 3, "两行表头和一条数据");
  assert.equal(sheet.getRow(3).getCell(column(sheet, mod.key)).text, mod.imported);
  assert.equal(sheet.getRow(3).getCell(column(sheet, "工厂")).text, factory);
  log("Excel 第三行核对通过 " + mod.imported + " " + factory);
}

async function assignAndGroup(page: Page, db: DatabaseSync): Promise<void> {
  const mod = modules[1];
  await openList(page, mod);
  await cell(page, mod.manual).click();
  await page.getByRole("combobox", { name: "改派跟进人" }).click();
  await page
    .getByText(/阿尔法成员乙（member-a2）/u)
    .first()
    .click();
  const confirm = page.getByRole("dialog", { name: "确认改派跟进人" });
  await confirm.getByRole("button", { name: /^确\s*认$/u }).click();
  await page.getByText("已改派给 阿尔法成员乙").waitFor();
  await page.reload();
  await page.getByText(/阿尔法成员甲 → 阿尔法成员乙/u).waitFor();
  assert(await page.getByRole("checkbox", { name: mod.node, exact: true }).isChecked());
  const stored = db.prepare("SELECT created_by,tracker_id FROM sample_products WHERE item_no=?").get(mod.manual);
  assert.equal(stored?.created_by, IDS.userMemberA);
  assert.equal(stored.tracker_id, IDS.userMemberA2);
  await capture(page, "改派后保留原创建人和节点进度");
  await openList(page, mod);
  await search(page, mod, "阿尔法成员乙");
  await cell(page, mod.manual).waitFor();
  await cell(page, mod.imported).waitFor({ state: "hidden" });
  await search(page, mod, "");
  await page.getByRole("switch", { name: "维度看板" }).click();
  await page.locator(".task-board").waitFor();
  await button(page, "新建维度").click();
  const manager = page.getByRole("dialog", { name: "管理个人维度" });
  await manager.getByLabel("新建维度").fill("本周看样");
  await manager.getByRole("button", { name: "新建维度" }).click();
  await manager.getByLabel("维度名称：本周看样").waitFor();
  await page.keyboard.press("Escape");
  await manager.waitFor({ state: "hidden" });
  const group = (name: string) => page.locator(".task-board-card").filter({ hasText: name });
  const item = page.locator(".task-board-item").filter({ hasText: mod.manual });
  await item.dragTo(group("本周看样"));
  await page.getByText("已移至「本周看样」").waitFor();
  await page.reload();
  await waitForHydration(page, "管理维度");
  await group("本周看样").getByText(mod.manual).waitFor();
  await group("未分类").getByText(mod.imported).waitFor();
  await capture(page, "拖动样品后刷新，个人维度持久化");
  await item.dragTo(group("未分类"));
  await page.getByText("已移回未分类").waitFor();
  await group("未分类").getByText(mod.manual).waitFor();
}

export async function drive(browser: Browser, baseURL: string, databasePath: string): Promise<void> {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  async function scenario(id: string, title: string, role: AccountKey, action: (page: Page) => Promise<void>): Promise<void> {
    const page = await browser.newPage({ baseURL, viewport: { width: 1600, height: 1000 }, locale: "zh-CN" });
    page.setDefaultTimeout(9000);
    try {
      await check(id, title, async () => {
        observe(page);
        await login(page, role, id === "login");
        await action(page);
      });
    } finally {
      await page.close();
    }
  }
  try {
    await scenario("login", "错误提示、正确登录、退出与会话失效", "memberA", async (page) => {
      await capture(page, "登录后进入跟单推进");
      await button(page, "退出").click();
      await page.waitForURL((url) => url.pathname === "/login");
      assert.equal((await page.request.get("/api/auth/me")).status(), 401);
      await capture(page, "退出后身份接口返回 401");
    });
    for (const mod of modules) await scenario(mod.route, mod.name + "新建、详情与节点持久化", "memberA", (page) => create(page, mod, db));
    for (const role of ["admin", "managerA", "memberA2", "memberB"] as const) {
      const visible = role === "admin" || role === "managerA";
      await scenario("roles-" + role, role + (visible ? " 可查看成员甲的订单" : " 看不到成员甲的订单"), role, async (page) => {
        const order = modules[0];
        records(db, order, order.manual, 1);
        if (visible) await cell(page, order.manual).waitFor();
        else await page.getByText(order.empty).waitFor();
        assert.equal(await cell(page, order.manual).count(), visible ? 1 : 0);
        const response = await page.request.get("/api/orders");
        assert.equal(response.status(), 200);
        const rows = (await response.json()).data.orders;
        assert.equal(rows.length, visible ? 1 : 0);
        if (visible) assert.equal(rows[0].contract, order.manual);
        await capture(page, role + " 订单列表与服务返回一致，记录数 " + rows.length);
      });
    }
    for (const mod of [...modules].reverse())
      await scenario("import-" + mod.route, mod.name + "模板、预检与确认写入", "memberA", (page) => importFile(page, mod, db));
    for (const mod of modules) {
      await scenario("filter-" + mod.route, mod.name + "命中、空结果、清空", "memberA", (page) => filter(page, mod));
      await scenario("export-" + mod.route, mod.name + "筛选导出与 Excel 内容", "memberA", (page) => exportFile(page, mod));
    }
    await scenario("sample-board", "经理改派样品、按跟进人搜索、拖动维度并刷新", "managerA", (page) => assignAndGroup(page, db));
    await scenario("sample-assignee", "新跟进人接收样品并独立管理维度", "memberA2", async (page) => {
      await openList(page, modules[1]);
      await cell(page, modules[1].manual).click();
      assert(await page.getByRole("checkbox", { name: modules[1].node, exact: true }).isChecked());
      assert.equal(await page.getByRole("combobox", { name: "改派跟进人" }).count(), 0);
      await openList(page, modules[1]);
      await page.getByRole("switch", { name: "维度看板" }).click();
      await page.locator(".task-board").getByText(modules[1].manual).waitFor();
      assert.equal(await page.locator(".task-board-card").count(), 1);
      await capture(page, "新跟进人仅见本人样品和个人维度");
    });
  } finally {
    db.close();
  }
}
