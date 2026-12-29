import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chromium, type Browser } from "playwright-core";
import { createFixture, removeFixture, type Fixture } from "../contract/fixture";
import { findFreePort, startServer } from "../contract/runner";
import { startFakeWebDav, type FakeWebDavServer } from "../webdav/fake-server";
import { check, log, output } from "./report";
import { drive } from "./journeys";

const root = process.cwd();
let fixture: Fixture | undefined;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
let dav: FakeWebDavServer | undefined;
let browser: Browser | undefined;
let baseURL = "";
const marker = randomUUID();

function build(directory: string): void {
  // 只复制构建输入。临时目录拥有自己的 build、数据库和上传目录。
  const sources = [
    "app",
    "server/src",
    "shared",
    "tools/build",
    "package.json",
    "tsconfig.json",
    "react-router.config.ts",
    "vite.config.mts",
  ];
  if (fs.existsSync("public")) sources.push("public");
  for (const source of sources) fs.cpSync(source, path.join(directory, source), { recursive: true });
  fs.symlinkSync(path.resolve("node_modules"), path.join(directory, "node_modules"), "junction");
  process.chdir(directory);
  const result = spawnSync("npm run build", { shell: true, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  fs.writeFileSync(path.join(output, "build.log"), result.stdout + result.stderr);
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "临时构建失败，见 build.log");
  fs.writeFileSync("build/client/verification.txt", marker);
}

async function launch(): Promise<void> {
  fixture = createFixture();
  log("临时夹具 " + fixture.directory);
  build(fixture.directory);
  dav = await startFakeWebDav();
  const port = await findFreePort();
  baseURL = "http://127.0.0.1:" + port;
  server = await startServer({ serveNpm: "serve", fixture, port, webdavUrl: dav.baseUrl });
  const channel = process.env.WORKBENCH_BROWSER ?? "chrome";
  browser = await chromium.launch({ channel, headless: !process.argv.includes("--headed") });
  log([baseURL, process.version, channel, browser.version()].join(" "));
}

async function doctor(): Promise<void> {
  assert(server?.output().includes(baseURL), "启动日志端口不匹配");
  const get = (url: string) => fetch(baseURL + url, { signal: AbortSignal.timeout(5000), redirect: "error" });
  assert.equal(await (await get("/verification.txt")).text(), marker, "端口未返回本次构建标记");
  const { data } = (await (await get("/api/ping")).json()) as {
    data: { name: string; status: string; version: string; database: { status: string } };
  };
  assert.equal(data.name, "personal-workbench");
  assert.equal(data.status, "ok");
  assert.equal(data.database.status, "ready");
  assert.match(await (await get("/login")).text(), /登录个人工作台/u);
  log("本轮构建匹配，数据库 ready，登录页可用，版本 " + data.version);
}

async function cleanup(): Promise<void> {
  process.chdir(root);
  const stopped = await Promise.allSettled([browser?.close(), server?.stop(), dav?.close()]);
  if (server) fs.writeFileSync(path.join(output, "server.log"), server.output());
  if (fixture) {
    removeFixture(fixture);
    assert(!fs.existsSync(fixture.directory), "临时目录清理失败 " + fixture.directory);
  }
  for (const operation of stopped) if (operation.status === "rejected") throw operation.reason;
  if (server) {
    const response = await fetch(baseURL + "/verification.txt", { signal: AbortSignal.timeout(2000) }).catch(() => null);
    assert(!response || (await response.text()) !== marker, "验证服务仍在运行");
  }
  assert(fs.statSync(path.join(output, "actions.log")).size > 0);
  log("已核对临时目录、服务和证据目录");
}

async function main(): Promise<void> {
  console.log("验证报告", path.join(output, "report.md"));
  try {
    if (!(await check("launch", "构建并启动临时实例", launch))) return;
    if (!(await check("doctor", "确认实例归属、数据库与登录页", doctor))) return;
    assert(browser && fixture);
    await drive(browser, baseURL, fixture.databasePath);
  } finally {
    await check("cleanup", "关闭浏览器和服务，回收临时目录", cleanup);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
