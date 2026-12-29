import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import net from "node:net";
import type { ContractCase, Role } from "./cases";
import { ACCOUNTS, type Fixture } from "./fixture";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu;
const TOKEN_RE = /\b[0-9a-f]{32,64}\b/giu;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/gu;

export type RecordedResponse = {
  name: string;
  role: string;
  request: { method: string; path: string; body?: unknown; upload?: string };
  status: number;
  headers: {
    contentType: string | null;
    contentDisposition: string | null;
    setCookie: boolean;
    csp: { present: boolean; upgradeInsecureRequests: boolean };
    hsts: boolean;
    coop: boolean;
    xContentTypeOptions: boolean;
  };
  body: unknown;
};

export type GoldenFile = {
  meta: { generatedAt: string; entry: string; node: string; caseCount: number };
  responses: RecordedResponse[];
};

/**
 * `lanUrls` 是「本机当下有几张网卡」的函数：开 WSL / VPN / Hyper-V 虚拟交换机会多出地址，
 * 逐条记进快照会让用例跟**机器状态**绑定（实测：本机多一张 `vEthernet` 就红一条）。
 * 这里只保留「有没有局域网地址」这个有意义的形状，条数不进快照，也不影响其它字段。
 */
function normalizeLanUrls(value: unknown): unknown {
  return Array.isArray(value) && value.length > 0 ? ["<lan-url>"] : [];
}

/** 易变值归一化：uuid / ISO 时间 / 令牌 / IP / 端口 —— 让 golden 与运行时刻、机器无关 */
export function normalizeValue(value: unknown, port: number): unknown {
  if (typeof value === "string") {
    return value
      .replace(UUID_RE, "<uuid>")
      .replace(ISO_RE, "<ts>")
      .replace(TOKEN_RE, "<token>")
      .replace(IPV4_RE, "<ip>")
      .replaceAll(`:${port}`, ":<port>");
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, port));
  if (value !== null && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = key === "port" ? "<port>" : key === "lanUrls" ? normalizeLanUrls(item) : normalizeValue(item, port);
    }
    return output;
  }
  return value;
}

export async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** 启动被测服务只需要这两个字段：允许调用方传入自定义库（例如"重置主人令牌后"的场景库） */
export type ServerFixture = Pick<Fixture, "databasePath" | "uploadsDir">;

/**
 * `webdavUrl` 是**周报正文的远端**（D-46）：契约与冒烟环境里放的是本地假 WebDAV
 * （`tools/webdav/fake-server.ts`）。没有它，`POST /api/reports` 会整体 503，
 * 上传/下载类用例就没法在契约里留下快照（见 docs/harness/REPORTS_WEBDAV.md §10 方案 A）。
 */
export async function startServer(options: {
  entry?: string;
  serveNpm?: string;
  fixture: ServerFixture;
  port: number;
  webdavUrl?: string;
}): Promise<{
  stop: () => Promise<void>;
  output: () => string;
}> {
  const env = {
    ...process.env,
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(options.port),
    DATABASE_PATH: options.fixture.databasePath,
    UPLOADS_DIR: options.fixture.uploadsDir,
    ...(options.webdavUrl ? { WEBDAV_URL: options.webdavUrl } : {}),
  };
  // serveNpm：被测实现用一个 npm script 启动（当前实现是 `npm run serve` —— 由 react-router-serve
  // 适配器监听端口，而 build/server/index.js 本身只导出请求处理器、不会监听）。
  // 只接受脚本名，不接受整条命令行：npm 在 Windows 下会把带空格的参数拆开。
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const child: ChildProcess = options.serveNpm
    ? // Windows 下不经 shell 无法 spawn .cmd（Node 对 CVE-2024-27980 的修复），
      // 这里的参数只有脚本名、不含空格，因此走 shell 是安全的
      spawn(npmCommand, ["run", options.serveNpm], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"], shell: true })
    : spawn(process.execPath, ["--import", "tsx", options.entry ?? "server/src/index.ts"], {
        cwd: process.cwd(),
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
  let log = "";
  child.stdout?.on("data", (chunk: Buffer) => (log += chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => (log += chunk.toString("utf8")));

  const baseUrl = `http://127.0.0.1:${options.port}`;
  const deadline = Date.now() + 40_000;
  let ready = false;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // 还没起来，继续等
    }
  }
  const server = {
    output: () => log,
    stop: async () => {
      if (child.exitCode !== null) return;
      // 走 shell 启动时，child 是 shell 进程，真正的服务是它的孙进程；
      // Windows 上必须用 taskkill /T 杀整棵进程树，否则它会继续占用夹具 SQLite 文件。
      if (process.platform === "win32" && child.pid !== undefined) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        await new Promise((resolve) => setTimeout(resolve, 500));
        return;
      }
      child.kill("SIGTERM");
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
      if (!exited) child.kill("SIGKILL");
    },
  };
  if (!ready) {
    await server.stop();
    throw new Error(`${options.entry} 启动失败（40s 内未通过 /api/health）\n${log}`);
  }
  return server;
}

function extractPath(value: unknown, dotted: string): string | undefined {
  let current: unknown = value;
  for (const key of dotted.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current === undefined || current === null ? undefined : String(current);
}

export async function runCases(options: {
  baseUrl: string;
  fixture: Fixture;
  port: number;
  cases: ContractCase[];
}): Promise<RecordedResponse[]> {
  const vars: Record<string, string> = { ...options.fixture.ids };
  const sessions = new Map<string, string>();
  const recorded: RecordedResponse[] = [];

  const login = async (role: Role): Promise<string> => {
    const account = (ACCOUNTS as Partial<Record<Role, { username: string; password: string }>>)[role];
    if (!account) throw new Error(`角色 ${role} 没有配置登录凭据（fixture.ACCOUNTS）`);
    const response = await fetch(`${options.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: account.username, password: account.password }),
    });
    const raw = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie") ?? "";
    const pair = raw.split(";")[0] ?? "";
    if (!pair.includes("=")) throw new Error(`角色 ${role} 登录失败：HTTP ${response.status}`);
    return pair;
  };
  const cookieFor = async (testCase: ContractCase): Promise<string | undefined> => {
    if (testCase.role === "anon") return undefined;
    if (testCase.freshLogin) return login(testCase.role);
    const cached = sessions.get(testCase.role);
    if (cached) return cached;
    const fresh = await login(testCase.role);
    sessions.set(testCase.role, fresh);
    return fresh;
  };

  for (const testCase of options.cases) {
    const path = testCase.path.replace(/\{\{(\w+)\}\}/gu, (_all, key: string) => {
      const value = vars[key];
      if (value === undefined) throw new Error(`用例 ${testCase.name} 引用了未定义变量 ${key}`);
      return value;
    });
    const cookie = await cookieFor(testCase);
    const headers: Record<string, string> = { accept: "application/json" };
    if (cookie) headers.cookie = cookie;

    let body: RequestInit["body"] | undefined;
    if (testCase.upload) {
      const form = new FormData();
      for (const [name, value] of Object.entries(testCase.upload.fields)) form.append(name, value);
      form.append("file", new Blob([testCase.upload.content]), testCase.upload.filename);
      body = form;
    } else if (testCase.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(testCase.body);
    }

    const init: RequestInit = { method: testCase.method, headers };
    if (body !== undefined) init.body = body;
    const response = await fetch(`${options.baseUrl}${path}`, init);
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      // 非 JSON（例如文件下载）保留原文
    }
    if (testCase.capture) {
      for (const [key, dotted] of Object.entries(testCase.capture)) {
        const value = extractPath(parsed, dotted);
        if (value === undefined) throw new Error(`用例 ${testCase.name} 未能捕获变量 ${key}（${dotted}）`);
        vars[key] = value;
      }
    }
    const csp = response.headers.get("content-security-policy");
    recorded.push({
      name: testCase.name,
      role: testCase.role,
      request: {
        method: testCase.method,
        // 路径里的 `{{变量}}` 会代入真实 id，而其中一部分（任务 / 申请单）每次建夹具都是新 uuid：
        // 与响应体用同一套归一化，golden 才不会被「这次建夹具恰好抽到什么 uuid」污染。
        // （比对本身不看 `request.path`，它只是给人读的请求说明。）
        path: String(normalizeValue(path, options.port)),
        ...(testCase.body === undefined ? {} : { body: normalizeValue(testCase.body, options.port) }),
        ...(testCase.upload === undefined ? {} : { upload: testCase.upload.filename }),
      },
      status: response.status,
      headers: {
        contentType: response.headers.get("content-type"),
        contentDisposition: response.headers.get("content-disposition"),
        setCookie: Boolean(response.headers.get("set-cookie")),
        csp: { present: Boolean(csp), upgradeInsecureRequests: Boolean(csp?.includes("upgrade-insecure-requests")) },
        hsts: Boolean(response.headers.get("strict-transport-security")),
        coop: Boolean(response.headers.get("cross-origin-opener-policy")),
        xContentTypeOptions: Boolean(response.headers.get("x-content-type-options")),
      },
      body: normalizeValue(parsed, options.port),
    });
  }
  return recorded;
}
