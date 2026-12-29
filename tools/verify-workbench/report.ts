import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";

const started = new Date().toISOString();
const parent = path.resolve("data/verification");
fs.mkdirSync(parent, { recursive: true });
export const output = fs.mkdtempSync(path.join(parent, started.replace(/:/g, "-") + "-"));
const results: { id: string; name: string; status: string; ms: number; error?: string }[] = [];
const actions: string[] = [];
let current = "launch";
let sequence = 0;
let errors: string[] = [];
let activePage: Page | undefined;

export function log(message: string): void {
  const line = [new Date().toISOString(), current, message].join(" ");
  actions.push(line);
  fs.appendFileSync(path.join(output, "actions.log"), line + "\n");
}

export function observe(page: Page): void {
  activePage = page;
  const problem = (message: string) => {
    errors.push(message);
    log(message);
  };
  page.on("pageerror", (error) => problem(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") problem(message.text());
  });
  page.on("response", (response) => {
    const request = response.request();
    const url = new URL(response.url());
    const summary = [request.method(), url.pathname, response.status()].join(" ");
    if (response.status() >= 400) problem(summary);
    else if (request.method() !== "GET" || url.pathname.startsWith("/api/")) log(summary);
  });
  page.on("requestfailed", (request) => {
    const reason = request.failure()?.errorText;
    const location = new URL(request.url()).pathname;
    // Chromium 将下载和被新导航取代的请求也标记为中止。
    if (reason === "net::ERR_ABORTED") log(location + " " + reason);
    else problem(location + " " + reason);
  });
}

export async function capture(page: Page, label: string): Promise<void> {
  const filename = String(++sequence).padStart(2, "0") + "-" + current + ".png";
  log(label + " " + page.url() + " " + filename);
  await page.screenshot({
    path: path.join(output, filename),
    animations: "disabled",
    mask: [page.locator('input[type="password"]')],
    timeout: 5000,
  });
  if (new URL(page.url()).pathname !== "/login") {
    fs.writeFileSync(path.join(output, filename.replace(".png", ".aria.txt")), await page.locator("body").ariaSnapshot({ timeout: 3000 }));
  }
}

async function captureFailure(): Promise<void> {
  if (activePage && !activePage.isClosed()) {
    await capture(activePage, "异常现场").catch((error) => log(String(error)));
  }
}

export async function check(id: string, name: string, run: () => Promise<void>): Promise<boolean> {
  current = id;
  errors = [];
  activePage = undefined;
  const start = Date.now();
  log(name);
  try {
    await run();
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    errors.unshift(detail);
    log(detail);
  }
  const status = errors.length ? "失败" : "通过";
  if (errors.length) {
    process.exitCode = 1;
    await captureFailure();
  }
  results.push({ id, name, status, ms: Date.now() - start, ...(errors.length ? { error: [...new Set(errors)].join("\n") } : {}) });
  console.log(status, id, name, errors[0]?.split("\n")[0] ?? "");
  save();
  return !errors.length;
}

function save(): void {
  const files = fs.readdirSync(output).filter((file) => /[.](png|txt|xlsx|log)$/.test(file));
  fs.writeFileSync(path.join(output, "results.json"), JSON.stringify({ started, results, actions, files }, null, 2));
  const summary = ["# 个人工作台浏览器验证", "", started, "", "| 用例 | 验证内容 | 结果 | 耗时 (ms) |", "| --- | --- | --- | ---: |"];
  for (const row of results) summary.push(["", row.id, row.name, row.status, row.ms, ""].join(" | ").trim());
  for (const row of results) {
    if (row.error) summary.push("", "## " + row.id, "", "~~~text", row.error, "~~~");
  }
  summary.push("", "## 操作与证据", "", ...files.map((file) => "- [" + file + "](" + file + ")"), "", "~~~text", ...actions, "~~~", "");
  fs.writeFileSync(path.join(output, "report.md"), summary.join("\n"));
}
