import fs from "node:fs";
import path from "node:path";
import { startFakeWebDav } from "../webdav/fake-server";
import { ACCOUNTS, IDS, createFixture, removeFixture } from "./fixture";
import ExcelJS from "exceljs";
import dayjs from "dayjs";
import { DatabaseSync } from "node:sqlite";
import { findFreePort, startServer } from "./runner";
import { workVisibilityCases } from "./cases";

/**
 * SSR 冒烟测试：不开浏览器也能验证"登录 → 外壳 → 各页面数据"整条链路。
 *
 *   npm run smoke:ui                                   # 默认自己拉起 npm run serve + 注入夹具库
 *   npm run smoke:ui -- --base-url http://127.0.0.1:18995
 *   npm run smoke:ui -- --paths /tasks,/todos --require-migrated
 *
 * --require-migrated：把"仍是占位页"也算失败，用于验收某页是否真的迁移完成。
 * 退出码 0 = 全部检查通过。
 *
 * ⚠️ 必须先 `npm run build`：`startServer` 跑的是 `npm run serve`（= react-router-serve
 * build/server/index.js），**不会重新构建**。`npm test` 已有 pretest 自动 build；
 * 手工跑本脚本时若源码比产物新，会在结果开头打印提醒（否则会拿旧产物报一堆莫名其妙的失败）。
 */

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
const pages: Array<{ path: string; status: number; migrated: boolean }> = [];

function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}
function check(name: string, ok: boolean, detail?: string): void {
  checks.push(detail === undefined ? { name, ok } : { name, ok, detail });
}
function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}
function setCookieOf(response: Response): string {
  const raw = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie") ?? "";
  return raw.split(";")[0] ?? "";
}

/** 目录下最新的源码修改时间（只看会进 build 的后缀） */
function newestSourceMtime(directory: string): number {
  try {
    let newest = 0;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(full));
      else if (/\.(ts|tsx|css)$/u.test(entry.name)) newest = Math.max(newest, fs.statSync(full).mtimeMs);
    }
    return newest;
  } catch {
    return 0;
  }
}

/**
 * 源码是否比 build 产物新。返回空串表示一致；否则返回一句给人看的提醒。
 * 只在"服务的产物"这条路径上有意义（--base-url 模式下测的是别人起的服务，不做判断）。
 */
function staleBuildNote(): string {
  const entry = path.join(process.cwd(), "build", "server", "index.js");
  if (!fs.existsSync(entry)) return "未找到 build/server/index.js：请先 `npm run build`，否则测的是旧产物或根本没有产物";
  const builtAt = fs.statSync(entry).mtimeMs;
  const newest = Math.max(...["app", "server", "shared"].map((name) => newestSourceMtime(path.join(process.cwd(), name))));
  return newest > builtAt ? "源码比 build 产物新：本次结果反映的可能不是当前代码，请先 `npm run build`" : "";
}

/** 用夹具账号走一次页面登录：POST /login（表单编码）→ 期望 302 + workbench_session Cookie */
async function loginAs(base: string, account: { username: string; password: string }): Promise<{ status: number; cookie: string }> {
  const response = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: formBody({ username: account.username, password: account.password, redirectTo: "/" }),
  });
  return { status: response.status, cookie: setCookieOf(response) };
}

/**
 * 每个页面在夹具库下必然渲染出的**页面正文**特征串：用来验证 loader 真的取到数据并渲染，
 * 而不是只返回 200 空壳。注意不能用导航标签（外壳里也有），要用页面正文或夹具数据里的独有内容。
 * `/settings` 是三个旧管理页（`/admin`、`/organization`、`/collaboration`）合并后的默认 Tab。
 *
 * 每个页面除了夹具数据，还带一个「新版列表页骨架」的结构标记（页头主操作或工具栏搜索框），
 * 这样页面被改回空壳、或统一骨架被拆掉时，冒烟测试会立刻报出来。
 */
const PAGE_MARKERS: Record<string, string[]> = {
  // 「最近更新」列与「更新时间范围」筛选器一一对应（D-47）：筛选字段必须在列表里看得见。
  // 企微导入（粘贴解析 → 批量导入）已并入本页页头的抽屉，因此这里盯着它的入口按钮
  "/calendar": ["周日", "点击日期空白处", "上个月"],
  // 夹具库没有订单：页面骨架必须完整渲染，并给出「去导入」的空态
  "/orders": ["跟单推进", "汇总表", "导入跟单表", "还没有订单"],
  // 夹具库没有样品：产品部页面骨架与导入入口必须存在
  "/samples": ["样品跟进", "导入样品表", "还没有样品"],
  "/tasks": [
    "日常任务",
    "样品跟进（",
    "跟单跟进（",
    "逾期任务",
    "待验收任务",
    "新建任务",
    "从企微导入",
    "搜索任务或负责人",
    "完成率",
    "全部时间",
    "最近更新",
    "所属组织",
    "手动提醒",
  ],
  // 待办 / 随手记自 D-54 起是**本人数据**：这一轮用的是**管理员**会话，而夹具里的待办归成员甲、
  // 随手记也归成员甲，所以管理员页面上一条都看不到。这里只钉页面骨架，
  // 「本人的能看到、别人的看不到」由上面的第 4f 段用成员甲 / 成员乙的会话专门断言。
  "/todos": ["新建待办", "搜索待办内容", "所属组织"],
  "/notes": ["新建记录", "搜索记录内容", "所属组织"],
  // 这一轮用的是**管理员**会话：D-46 起管理员不提交周报，页面上不该有「上传周报」入口，
  // 「上传入口按身份出现/隐藏」由后面的专项断言盯着
  "/reports": ["第八周", "全部类型", "全部状态", "归属人"],
  "/settings": ["组织与成员", "成员列表", "待审批申请", "阿尔法成员甲"],
  "/files": ["报价单模板", "添加文件", "搜索文件名称或路径", "所属组织"],
};

const DEFAULT_PAGES = "/tasks,/orders,/samples,/calendar,/todos,/notes,/reports,/settings,/files";

async function main(): Promise<void> {
  const baseUrlArg = argValue("--base-url", "");
  const serveNpm = argValue("--serve-npm", baseUrlArg ? "" : "serve");
  const pagePaths = argValue("--paths", DEFAULT_PAGES)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const requireMigrated = process.argv.includes("--require-migrated");

  const fixture = baseUrlArg ? null : createFixture();
  const buildNote = fixture ? staleBuildNote() : "";
  // 周报上传自 D-46 起要往 NAS 写（设置页/周报页的 SSR 断言与它相关），
  // 这里给夹具一个本地假远端，免得页面上出现「周报存储未配置」的告警
  const webdav = fixture ? await startFakeWebDav() : null;
  let server: Awaited<ReturnType<typeof startServer>> | null = null;
  let base = baseUrlArg;
  if (fixture) {
    const port = await findFreePort();
    // `exactOptionalPropertyTypes` 下不能显式传 undefined，所以按需展开
    server = await startServer({ serveNpm, fixture, port, ...(webdav ? { webdavUrl: webdav.baseUrl } : {}) });
    base = `http://127.0.0.1:${port}`;
  }
  base = base.replace(/\/$/u, "");

  // 页面 action 与 GET 的小工具：base 在这里才确定，所以定义在 main 内
  const pagePost = async (url: string, fields: Record<string, string>, cookie: string, json = false): Promise<string> => {
    const response = await fetch(`${base}${url}`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": json ? "application/json" : "application/x-www-form-urlencoded" },
      body: json ? JSON.stringify(fields) : formBody(fields),
    });
    return response.status === 200 ? await response.text() : "";
  };
  const pageHtml = async (url: string, cookie: string): Promise<string> => {
    const response = await fetch(`${base}${url}`, { headers: { cookie }, redirect: "manual" });
    return response.status === 200 ? await response.text() : "";
  };

  try {
    // 1) 未登录访问首页 → 应重定向到登录页（/login；老的 /access 仍会 302 到 /login）
    const anon = await fetch(`${base}/`, { redirect: "manual" });
    const anonLocation = anon.headers.get("location") ?? "";
    check(
      "未登录访问 / 重定向到登录页",
      anon.status === 302 && (anonLocation.startsWith("/login") || anonLocation.startsWith("/access")),
      `status=${anon.status} location=${anonLocation}`,
    );

    // 1b) 未入组用户唯一能访问的页面是 /join，未登录同样要落到登录页
    const anonJoin = await fetch(`${base}/join`, { redirect: "manual" });
    check(
      "未登录访问 /join 重定向到 /login",
      anonJoin.status === 302 && (anonJoin.headers.get("location") ?? "").startsWith("/login"),
      `status=${anonJoin.status}`,
    );

    // 2) 登录页 SSR 渲染（替代旧的 /access 令牌页）
    const loginPage = await fetch(`${base}/login`);
    const loginHtml = await loginPage.text();
    check("GET /login 返回 200", loginPage.status === 200, `status=${loginPage.status}`);
    check("登录页含标题与 antd 样式类", loginHtml.includes("登录个人工作台") && loginHtml.includes("ant-"));

    // 2b) 老书签 /access 保留 302 到 /login
    const legacy = await fetch(`${base}/access`, { redirect: "manual" });
    check(
      "GET /access 仍 302 到 /login",
      legacy.status === 302 && (legacy.headers.get("location") ?? "").startsWith("/login"),
      `status=${legacy.status} location=${legacy.headers.get("location") ?? ""}`,
    );

    // 2c) 注册页 SSR 渲染
    const registerPage = await fetch(`${base}/register`);
    const registerHtml = await registerPage.text();
    check("GET /register 返回 200", registerPage.status === 200, `status=${registerPage.status}`);
    check("注册页含标题与表单", registerHtml.includes("注册新账号") && registerHtml.includes("ant-"));

    // 2d) 令牌登录已整体退役：旧端点不再可用（不再下发任何会话）
    const tokenLogin = await fetch(`${base}/api/auth/access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "owner-token" }),
    });
    check("旧令牌端点 /api/auth/access 已退役", tokenLogin.status >= 400, `status=${tokenLogin.status}`);

    // 3) 用户名 + 密码换取会话（账号取自夹具：tools/contract/fixture.ts 的 ACCOUNTS）
    const badLogin = await fetch(`${base}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ username: ACCOUNTS.admin.username, password: "definitely-wrong", redirectTo: "/" }),
    });
    check("错误密码登录被拒绝（不下发会话 Cookie）", badLogin.status !== 302 && setCookieOf(badLogin) === "", `status=${badLogin.status}`);

    const login = await loginAs(base, ACCOUNTS.admin);
    const cookie = login.cookie;
    check("POST /login 成功并下发会话 Cookie", login.status === 302 && cookie.includes("workbench_session="), `status=${login.status}`);

    // 4) 会话对 API 与页面同时生效
    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
    const meBody = (await me.json().catch(() => null)) as {
      ok?: boolean;
      data?: { user?: { username?: string; orgId?: string | null; mustChangePassword?: boolean } };
    } | null;
    check(
      "GET /api/auth/me 返回账号上下文（username/orgId/mustChangePassword）",
      me.status === 200 && meBody?.data?.user?.username === ACCOUNTS.admin.username,
      `status=${me.status} username=${meBody?.data?.user?.username ?? ""}`,
    );

    const home = await fetch(`${base}/`, { headers: { cookie } });
    const homeHtml = await home.text();
    const homeHead = homeHtml.split("</head>", 1)[0] ?? "";
    check(
      "首页首屏包含侧栏布局、菜单选中样式和主题变量",
      homeHead.includes(".ant-layout-has-sider") &&
        homeHead.includes(".ant-menu-item-selected") &&
        homeHead.includes("--ant-menu-item-height:"),
    );
    check("带会话 GET / 返回 200", home.status === 200, `status=${home.status}`);
    for (const needle of ["每日概览", "未完成任务", "待办清单", "退出"]) {
      check(`首页含「${needle}」`, homeHtml.includes(needle));
    }

    // 4b) 新增的登录后页面：改密页与入组页
    const passwordPage = await fetch(`${base}/password`, { headers: { cookie } });
    const passwordHtml = await passwordPage.text();
    check("GET /password 返回 200", passwordPage.status === 200, `status=${passwordPage.status}`);
    check("改密页含标题与三个密码输入框", passwordHtml.includes("修改密码") && passwordHtml.includes("确认新密码"));

    const joinPage = await fetch(`${base}/join`, { headers: { cookie } });
    const joinHtml = await joinPage.text();
    check("GET /join 返回 200", joinPage.status === 200, `status=${joinPage.status}`);
    check("入组页含组织列表与我的申请", joinHtml.includes("组织列表") && joinHtml.includes("我的申请"));

    // 4c) 强制改密门禁：登录本身放行（否则没入口改密），但除改密与登出外一律送到 /password
    const mustChange = await loginAs(base, ACCOUNTS.mustChange);
    check(
      "待改密账号可以登录（否则没有入口改密）",
      mustChange.status === 302 && mustChange.cookie.includes("workbench_session="),
      `status=${mustChange.status}`,
    );
    const gateHome = await fetch(`${base}/`, { headers: { cookie: mustChange.cookie }, redirect: "manual" });
    check(
      "待改密账号访问 / 被送到 /password",
      gateHome.status === 302 && (gateHome.headers.get("location") ?? "").startsWith("/password"),
      `status=${gateHome.status} location=${gateHome.headers.get("location") ?? ""}`,
    );
    const gateJoin = await fetch(`${base}/join`, { headers: { cookie: mustChange.cookie }, redirect: "manual" });
    check(
      "待改密账号访问 /join 也被送到 /password",
      gateJoin.status === 302 && (gateJoin.headers.get("location") ?? "").startsWith("/password"),
      `status=${gateJoin.status} location=${gateJoin.headers.get("location") ?? ""}`,
    );
    const gatePassword = await fetch(`${base}/password`, { headers: { cookie: mustChange.cookie } });
    const gatePasswordHtml = await gatePassword.text();
    check(
      "待改密账号能打开 /password 并看到强制改密提示",
      gatePassword.status === 200 && gatePasswordHtml.includes("首次登录需要修改初始密码"),
      `status=${gatePassword.status}`,
    );
    const gateMe = await fetch(`${base}/api/auth/me`, { headers: { cookie: mustChange.cookie } });
    check("待改密账号仍能读 /api/auth/me（看自己不受门禁限制）", gateMe.status === 200, `status=${gateMe.status}`);

    // 4d) 管理员重置他人密码：随机生成 → 旧密码失效 → 新密码登录 → 强制改密门禁
    const resetResponse = await fetch(`${base}/api/members/${IDS.userMemberB}/password`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ generate: true }),
    });
    const resetPayload = (await resetResponse.json()) as { ok?: boolean; data?: { password?: string } };
    const temporaryPassword = resetPayload.data?.password ?? "";
    check("管理员重置他人密码返回一次性随机密码", resetResponse.status === 200 && temporaryPassword.length >= 8);
    const accountsHtml = await pageHtml("/settings?tab=accounts", cookie);
    check("账号总览提供「重置密码」入口", accountsHtml.includes('aria-label="重置密码"'));
    const staleLogin = await loginAs(base, ACCOUNTS.memberB);
    check("重置后旧密码不能登录", staleLogin.status !== 302 && staleLogin.cookie === "");
    const resetLogin = await loginAs(base, { username: ACCOUNTS.memberB.username, password: temporaryPassword });
    check("重置后的临时密码可以登录", resetLogin.status === 302 && resetLogin.cookie.includes("workbench_session="));
    const resetGate = await fetch(`${base}/api/tasks`, { headers: { cookie: resetLogin.cookie } });
    check("重置后的账号首次访问业务接口要求先改密", resetGate.status === 403, `status=${resetGate.status}`);

    // 4e) 未加入组织（D-34）：只能待在 /join，其它页面一律重定向回来
    const noOrg = await loginAs(base, ACCOUNTS.noOrg);
    const noOrgHome = await fetch(`${base}/`, { headers: { cookie: noOrg.cookie }, redirect: "manual" });
    check(
      "未入组账号访问 / 被送到 /join",
      noOrgHome.status === 302 && (noOrgHome.headers.get("location") ?? "").startsWith("/join"),
      `status=${noOrgHome.status} location=${noOrgHome.headers.get("location") ?? ""}`,
    );
    const noOrgTasks = await fetch(`${base}/tasks`, { headers: { cookie: noOrg.cookie }, redirect: "manual" });
    check(
      "未入组账号访问 /tasks 被送到 /join",
      noOrgTasks.status === 302 && (noOrgTasks.headers.get("location") ?? "").startsWith("/join"),
      `status=${noOrgTasks.status} location=${noOrgTasks.headers.get("location") ?? ""}`,
    );
    const noOrgJoin = await fetch(`${base}/join`, { headers: { cookie: noOrg.cookie } });
    const noOrgJoinHtml = await noOrgJoin.text();
    check(
      "未入组账号能打开 /join 并看到组织列表与入组申请表单",
      noOrgJoin.status === 200 &&
        noOrgJoinHtml.includes("申请加入组织") &&
        noOrgJoinHtml.includes("组织列表") &&
        noOrgJoinHtml.includes("阿尔法组"),
      `status=${noOrgJoin.status}`,
    );
    check(
      "未入组 /join 为全屏页（无工作台侧栏）",
      !noOrgJoinHtml.includes("每日概览") &&
        !noOrgJoinHtml.includes("app-sider") &&
        noOrgJoinHtml.includes("join-screen") &&
        noOrgJoinHtml.includes("退出登录"),
    );

    // 4e) 设置页：三个旧管理页（/admin、/organization、/collaboration）合并为 /settings
    const settingsPage = await fetch(`${base}/settings`, { headers: { cookie } });
    const settingsHtml = await settingsPage.text();
    check("管理员 GET /settings 返回 200", settingsPage.status === 200, `status=${settingsPage.status}`);
    check("顶栏显示当前组织（管理员为全部组织）", settingsHtml.includes('aria-label="当前组织"') && settingsHtml.includes("全部组织"));
    check(
      "/settings 默认 Tab 渲染出组织信息、成员列表与待审批申请（含夹具成员）",
      settingsHtml.includes("设置") &&
        settingsHtml.includes("组织与成员") &&
        settingsHtml.includes("成员列表") &&
        settingsHtml.includes("待审批申请") &&
        settingsHtml.includes("阿尔法成员甲"),
    );

    const settingsOrgsHtml = await pageHtml("/settings?tab=orgs", cookie);
    check(
      "/settings?tab=orgs 渲染出组织总览（含夹具组织）",
      settingsOrgsHtml.includes("组织总览") && settingsOrgsHtml.includes("阿尔法组"),
    );
    const settingsAccountsHtml = await pageHtml("/settings?tab=accounts", cookie);
    check(
      "/settings?tab=accounts 渲染出账号总览（含夹具账号）",
      settingsAccountsHtml.includes("账号总览") && settingsAccountsHtml.includes("阿尔法成员甲"),
    );
    check("账号总览提供「批量导入成员」入口", settingsAccountsHtml.includes("批量导入成员"));
    check(
      "账号总览提供「停用账号」与「删除账号」入口",
      settingsAccountsHtml.includes('aria-label="停用账号"') && settingsAccountsHtml.includes('aria-label="删除账号"'),
    );

    // WebDAV 配置按账号走：管理员与组织管理者都能打开这个 Tab（D-43）；
    // 「周报上传」卡的作用域是**一个组织**（D-53）：组织管理者配本组织，管理员可换组织。
    // 这张卡**不回显连接信息**——它就显示在正上方那张卡里，重复一遍属于信息层级错误。
    const settingsWebdavHtml = await pageHtml("/settings?tab=webdav", cookie);
    check(
      "管理员 /settings?tab=webdav 渲染出 WebDAV 配置表单",
      settingsWebdavHtml.includes("WebDAV 地址") && settingsWebdavHtml.includes("测试连接"),
    );
    check(
      "管理员能看到「周报上传」配置卡（上传根目录 + 组织，不填账号密码、也不回显连接）",
      settingsWebdavHtml.includes("周报上传") &&
        settingsWebdavHtml.includes("上传根目录") &&
        !settingsWebdavHtml.includes("统一上传账号") &&
        !settingsWebdavHtml.includes("共用连接"),
    );
    check(
      "管理员这张卡默认落在第一个组织上（阿尔法组）",
      settingsWebdavHtml.includes("周报上传") && settingsWebdavHtml.includes("阿尔法组"),
    );
    check("夹具里管理员那份连接就是周报用的连接 → 周报上传开箱可用", settingsWebdavHtml.includes("已启用"));

    // 「周报上传」的保存 / 恢复默认链路（页面 action，D-53）——组织管理者上线后点的第一步。
    // 这张卡只改目录：连接用上面那份，作用域是当前组织（管理员的 orgId 由卡片里的选择器带上）。
    const uploadConfig = { intent: "save-report-upload", orgId: IDS.orgAlpha, root: "/周报" };
    const savedUpload = await pagePost("/settings?tab=webdav", uploadConfig, cookie, true);
    check("管理员保存本组织的「周报上传」目录成功（action 返回页面）", savedUpload.includes("周报上传目录已保存"));
    check("保存后「周报上传」回填所选目录", (await pageHtml("/settings?tab=webdav", cookie)).includes('value="/周报"'));
    const resetUpload = await pagePost("/settings?tab=webdav", { intent: "reset-report-upload", orgId: IDS.orgAlpha }, cookie, true);
    check("管理员恢复默认上传目录成功", resetUpload.includes("已恢复默认"));
    const resetUploadHtml = await pageHtml("/settings?tab=webdav", cookie);
    check(
      "恢复默认后目录清空、卡片仍为已启用（默认即用连接的浏览根目录）",
      resetUploadHtml.includes("已启用") &&
        resetUploadHtml.includes("留空则使用连接的浏览根目录") &&
        !resetUploadHtml.includes('value="/周报"'),
    );

    // 目录按组织分开（D-53）：管理员给贝塔组配一个，阿尔法组的页面**不该**跟着变
    const betaConfig = { intent: "save-report-upload", orgId: IDS.orgBeta, root: "/贝塔周报" };
    check("管理员可以给指定组织保存目录", (await pagePost(`/settings?tab=webdav&org=${IDS.orgBeta}`, betaConfig, cookie, true)) !== "");
    const betaHtml = await pageHtml(`/settings?tab=webdav&org=${IDS.orgBeta}`, cookie);
    const alphaHtml = await pageHtml(`/settings?tab=webdav&org=${IDS.orgAlpha}`, cookie);
    check("贝塔组的页面上能看到刚保存的目录", betaHtml.includes('value="/贝塔周报"'));
    check("阿尔法组的页面看不到贝塔组的目录（各组织各一份）", !alphaHtml.includes('value="/贝塔周报"'));

    // 「重要文件」的 WebDAV 通道（D-41 / D-48）：按账号保存凭据后才亮起；
    // 新建/编辑抽屉里的「选择文件」与页头的「浏览 WebDAV」都依赖它（SSR 只验证入口与说明文案，
    // 抽屉里的浏览 / 选择是客户端交互，运行时验证仍缺——见 DEBT-16 / TODO-12）。
    // 夹具给管理员预置了连接（周报上传要用它），所以先清掉验证「未保存」那一侧的降级，
    // 保存回来再验证「已保存」那一侧——顺带把 clear / save 两条 action 都走一遍。
    const clearedWebdav = await pagePost("/settings?tab=webdav", { intent: "clear-webdav" }, cookie, true);
    check("管理员清除本账号 WebDAV 凭据成功", clearedWebdav !== "");
    const filesBeforeWebdav = await pageHtml("/files", cookie);
    check(
      "本账号未保存 WebDAV 凭据时 /files 只有「配置 WebDAV」，没有远端入口",
      !filesBeforeWebdav.includes("浏览 WebDAV") && filesBeforeWebdav.includes("配置 WebDAV"),
    );
    check("清掉连接后「周报上传」提示先保存连接", (await pageHtml("/settings?tab=webdav", cookie)).includes("未配置 WebDAV 连接"));
    const savedWebdav = await pagePost(
      "/settings?tab=webdav",
      { intent: "save-webdav", username: "", password: "", root: "/", timeoutMs: "15000" },
      cookie,
      true,
    );
    check("管理员保存本账号 WebDAV 凭据成功（假 WebDAV 匿名可用）", savedWebdav !== "");
    const filesWithWebdav = await pageHtml("/files", cookie);
    check(
      "/files 配置后亮出「浏览 WebDAV」入口与远端说明",
      filesWithWebdav.includes("浏览 WebDAV") && filesWithWebdav.includes("从 WebDAV"),
    );

    // 下载闭环（D-49）：上传到假 NAS 并登记索引 → 走 /api/files/:id/download 取回，内容与文件名一致；
    // 本机路径的 400、跨组织的 404 等失败面由契约的 files.download.* 用例盯，这里只验成功链路
    const uploadBody = new FormData();
    uploadBody.append("dir", "冒烟下载");
    uploadBody.append("register", "1");
    uploadBody.append("category", "临时");
    uploadBody.append("orgId", IDS.orgAlpha);
    uploadBody.append("file", new File(["冒烟下载内容"], "smoke-download.txt", { type: "text/plain" }), "smoke-download.txt");
    const uploaded = await fetch(`${base}/api/webdav`, { method: "POST", headers: { cookie }, body: uploadBody });
    const uploadResult = (await uploaded.json().catch(() => null)) as {
      ok?: boolean;
      data?: { path?: string; registered?: boolean; file?: { id?: string } };
    } | null;
    check(
      "上传到假 WebDAV 并登记索引成功（下载的前置）",
      uploaded.status === 201 && uploadResult?.ok === true && uploadResult.data?.registered === true,
    );
    const downloaded = await fetch(`${base}/api/files/${uploadResult?.data?.file?.id ?? "missing"}/download`, {
      headers: { cookie },
    });
    const downloadText = downloaded.status === 200 ? await downloaded.text() : "";
    check(
      "下载端点取回的内容与上传一致",
      downloaded.status === 200 && downloadText === "冒烟下载内容",
      `status=${downloaded.status} body=${JSON.stringify(downloadText)}`,
    );
    const downloadDisposition = downloaded.headers.get("content-disposition") ?? "";
    check(
      "下载响应带 attachment 与 UTF-8 文件名",
      downloadDisposition.includes("attachment") && downloadDisposition.includes("smoke-download.txt"),
      `disposition=${JSON.stringify(downloadDisposition)}`,
    );
    const filesWithDownload = await pageHtml("/files", cookie);
    check("远端条目在列表里有「下载」入口（本机条目没有）", filesWithDownload.includes('aria-label="下载"'));

    // 这里**不再**清掉管理员的连接：D-52 之后它就是「周报上传」共用的那份，
    // 清掉会让后面所有涉及周报正文的检查整体 503。「清除 → 降级」那一侧已在上面验过。

    const manager = await loginAs(base, ACCOUNTS.managerA);
    const managerSettings = await fetch(`${base}/settings`, { headers: { cookie: manager.cookie }, redirect: "manual" });
    const managerSettingsHtml = await managerSettings.text();
    check("组织管理者 GET /settings 返回 200", managerSettings.status === 200, `status=${managerSettings.status}`);
    check(
      "/settings 对组织管理者渲染出本组织成员与待审批申请（含夹具成员）",
      managerSettingsHtml.includes("组织与成员") &&
        managerSettingsHtml.includes("成员列表") &&
        managerSettingsHtml.includes("待审批申请") &&
        managerSettingsHtml.includes("阿尔法成员甲"),
    );
    const managerOrgs = await fetch(`${base}/settings?tab=orgs`, { headers: { cookie: manager.cookie }, redirect: "manual" });
    const managerOrgsHtml = await managerOrgs.text();
    check(
      "组织管理者访问 ?tab=orgs 回落到「组织与成员」，看不到组织总览",
      managerOrgs.status === 200 && managerOrgsHtml.includes("组织与成员") && !managerOrgsHtml.includes("组织总览"),
      `status=${managerOrgs.status}`,
    );
    const managerWebdavHtml = await pageHtml("/settings?tab=webdav", manager.cookie);
    check(
      "组织管理者也能打开 WebDAV 配置 Tab（本账号连接按账号走）",
      managerWebdavHtml.includes("WebDAV 地址") && !managerWebdavHtml.includes("组织总览"),
    );
    // 「周报上传」按组织配置（D-53）：组织管理者看得到、改得动**本组织**那一份
    check(
      "组织管理者能看到「周报上传」卡，且作用域是自己的组织（阿尔法组）",
      managerWebdavHtml.includes("周报上传") && managerWebdavHtml.includes("阿尔法组"),
    );
    const managerUpload = await pagePost(
      "/settings?tab=webdav",
      { intent: "save-report-upload", root: "/阿尔法周报" },
      manager.cookie,
      true,
    );
    check("组织管理者保存本组织的「周报上传」目录成功", managerUpload !== "");
    check("保存后本组织页面回填所选目录", (await pageHtml("/settings?tab=webdav", manager.cookie)).includes('value="/阿尔法周报"'));
    // 组织管理者传别人的 orgId 不生效：action 只用会话里的组织（与其它设置动作同一口径）
    await pagePost("/settings?tab=webdav", { intent: "save-report-upload", orgId: IDS.orgBeta, root: "/冒充贝塔" }, manager.cookie, true);
    const betaAfterManager = await pageHtml(`/settings?tab=webdav&org=${IDS.orgBeta}`, cookie);
    check("组织管理者改不动别的组织：贝塔组的目录没被写成 /冒充贝塔", !betaAfterManager.includes('value="/冒充贝塔"'));
    check(
      "那条请求落回了组织管理者自己的组织（orgId 被忽略）",
      (await pageHtml("/settings?tab=webdav", manager.cookie)).includes('value="/冒充贝塔"'),
    );

    const member = await loginAs(base, ACCOUNTS.memberA);
    const managerTasksHtml = await pageHtml("/tasks", manager.cookie);
    const memberTasksHtml = await pageHtml("/tasks", member.cookie);
    check("普通成员任务页说明只看本人发布/负责", memberTasksHtml.includes("仅显示本组织内我发布或当前负责的任务"));
    check("普通成员顶栏显示当前组织", memberTasksHtml.includes('aria-label="当前组织"') && memberTasksHtml.includes("阿尔法组"));
    check("任务页展示优先级排序入口", memberTasksHtml.includes("任务排序") && memberTasksHtml.includes("优先级：高优先在前"));
    check("任务页展示个人维度筛选与管理入口", memberTasksHtml.includes("任务维度") && memberTasksHtml.includes("管理维度"));
    check(
      "个人处理与任务进度分开显示",
      memberTasksHtml.includes("我的处理") && memberTasksHtml.includes("本人已处理") && memberTasksHtml.includes("进度另行汇报"),
    );
    check("任务显示选项使用开关", (memberTasksHtml.match(/role="switch"/g) ?? []).length === 2);
    check("筛选栏搜索在前、排序在后", memberTasksHtml.indexOf("搜索任务或负责人") < memberTasksHtml.indexOf('aria-label="任务排序"'));
    const checklistHtml = await pageHtml("/tasks?view=checklist", member.cookie);
    check("个人任务按维度分卡片展示", checklistHtml.includes("task-board") && checklistHtml.includes("未分类"));
    const calendarHtml = await pageHtml("/calendar?month=2026-09", member.cookie);
    check("日历按月汇总任务与待办", calendarHtml.includes("进行中任务") && calendarHtml.includes("跟进报价"));
    check("日历同日任务按优先级排序", calendarHtml.indexOf("进行中任务") < calendarHtml.indexOf("待验收任务"));
    check("日历任务按优先级着色", calendarHtml.includes("#fde2e1") && calendarHtml.includes("#fff0d1"));
    // 日历里直接编辑任务：页面 action → updateTask → 任务详情回读
    await pagePost(
      "/calendar",
      { intent: "update", taskId: IDS.taskDoing, title: "进行中任务（日历改名）", priority: "P2" },
      manager.cookie,
      true,
    );
    const calendarAfterEdit = await pageHtml("/calendar?month=2026-09", manager.cookie);
    check("日历里可直接编辑任务", calendarAfterEdit.includes("进行中任务（日历改名）"));
    // 维度看板拖拽：SSR 无法模拟拖拽手势，这里覆盖页面 action 与落库结果
    const dragDimension = "拖拽维度-冒烟";
    await pagePost("/api/task-dimensions", { name: dragDimension }, member.cookie, true);
    const dimensionList = (await (await fetch(`${base}/api/task-dimensions`, { headers: { cookie: member.cookie } })).json()) as {
      data?: Array<{ id: string; name: string }>;
    };
    const dragDimensionId = dimensionList.data?.find((item) => item.name === dragDimension)?.id ?? "";
    await pagePost("/tasks", { intent: "move-dimension", taskId: IDS.taskDoing, dimensionId: dragDimensionId }, member.cookie, true);
    const movedPersonal = (await (
      await fetch(`${base}/api/tasks/${IDS.taskDoing}/personal`, { headers: { cookie: member.cookie } })
    ).json()) as { data?: { dimensionIds: string[] } };
    const movedIds = movedPersonal.data?.dimensionIds ?? [];
    check("拖动任务到维度后只保留目标维度", movedIds.length === 1 && movedIds[0] === dragDimensionId);
    const rejectedMove = await pagePost(
      "/tasks",
      { intent: "move-dimension", taskId: IDS.taskDoing, dimensionId: "unclassified" },
      member.cookie,
      true,
    );
    check("「未分类」不能作为拖拽目标", rejectedMove.includes("未找到该资源"));
    // 普通成员的编辑边界：自己建的任务可改元信息，管理角色发布的不行
    await pagePost("/tasks", { intent: "create", title: "成员自建任务-冒烟", priority: "P1" }, member.cookie, true);
    const memberTasks = (await (await fetch(`${base}/api/tasks`, { headers: { cookie: member.cookie } })).json()) as {
      data?: Array<{ id: string; title: string }>;
    };
    const ownTask = memberTasks.data?.find((item) => item.title === "成员自建任务-冒烟");
    check("普通成员可以创建自己的任务", Boolean(ownTask));
    await pagePost(
      "/tasks",
      { intent: "update", taskId: ownTask?.id ?? "", title: "成员自建任务-已改", priority: "P2", dueDate: "2026-12-30" },
      member.cookie,
      true,
    );
    check("普通成员可以修改自己创建任务的元信息", (await pageHtml("/tasks", member.cookie)).includes("成员自建任务-已改"));
    const memberEditManagerTask = await pagePost(
      "/tasks",
      { intent: "update", taskId: IDS.taskDoing, title: "成员不该改成功" },
      member.cookie,
      true,
    );
    check(
      "普通成员不能修改管理角色发布的任务",
      memberEditManagerTask.includes("只有管理员、组织管理者或任务发布人可以修改任务") &&
        !(await pageHtml("/tasks", member.cookie)).includes("成员不该改成功"),
    );
    // 评论编辑：只有作者能改；改完在协作时间线里标注「已编辑」
    const memberEditAttempt = await pagePost(
      "/tasks",
      { intent: "edit-comment", taskId: IDS.taskDoing, commentId: "comment-1", content: "成员乙篡改的评论" },
      member.cookie,
      true,
    );
    const afterMemberAttempt = await pageHtml(`/tasks?task=${IDS.taskDoing}`, manager.cookie);
    check(
      "非作者不能修改他人评论",
      memberEditAttempt.includes("只能修改自己发的评论") &&
        afterMemberAttempt.includes("请补充报价单") &&
        !afterMemberAttempt.includes("成员乙篡改的评论"),
    );
    await pagePost(
      "/tasks",
      { intent: "edit-comment", taskId: IDS.taskDoing, commentId: "comment-1", content: "请补充报价单（更正）" },
      manager.cookie,
      true,
    );
    // 详情抽屉是客户端 Portal，SSR 里没有时间线 DOM，所以用 activity 接口确认写入与编辑时间
    const editedActivity = (await (
      await fetch(`${base}/api/tasks/${IDS.taskDoing}/activity`, { headers: { cookie: manager.cookie } })
    ).json()) as { data?: Array<{ id: string; content: string; editedAt: string | null }> };
    const editedComment = editedActivity.data?.find((item) => item.id === "comment-1");
    check("评论作者可以修改内容并记录编辑时间", editedComment?.content === "请补充报价单（更正）" && Boolean(editedComment?.editedAt));
    check("普通成员列表不展示其他成员的任务", !memberTasksHtml.includes("成员乙的任务"));
    check(
      "组织管理者在逾期任务上看到「手动提醒」入口",
      managerTasksHtml.includes("手动提醒"),
      managerTasksHtml.includes("手动提醒") ? undefined : "逾期任务没有渲染管理者提醒按钮",
    );
    check(
      "普通成员不看到「手动提醒」入口",
      !memberTasksHtml.includes("手动提醒"),
      memberTasksHtml.includes("手动提醒") ? "成员页面仍渲染了管理者提醒按钮" : undefined,
    );
    const managerPendingTasksHtml = await pageHtml("/tasks?status=pending_review", manager.cookie);
    const memberPendingTasksHtml = await pageHtml("/tasks?status=pending_review", member.cookie);
    check(
      "组织管理者在待验收任务上看到「通过验收」入口",
      managerPendingTasksHtml.includes("通过验收"),
      managerPendingTasksHtml.includes("通过验收") ? undefined : "待验收列表没有渲染管理者验收按钮",
    );
    check(
      "普通成员在待验收任务上不看到「提交验收」入口",
      !memberPendingTasksHtml.includes("提交验收"),
      memberPendingTasksHtml.includes("提交验收") ? "成员页面仍渲染了提交验收按钮" : undefined,
    );
    const settingsByMember = await fetch(`${base}/settings`, { headers: { cookie: member.cookie }, redirect: "manual" });
    check(
      "普通成员访问 /settings 被送回首页",
      settingsByMember.status === 302 && (settingsByMember.headers.get("location") ?? "") === "/",
      `status=${settingsByMember.status} location=${settingsByMember.headers.get("location") ?? ""}`,
    );

    /* ------------------------------------------------ 4f) D-54 的页面侧权限（普通成员） */

    // 标记串自带时间戳：本段在下面 `const stamp` 之前，不能借用那个变量（TDZ）
    const stamp = Date.now();

    // 「重要文件」自 D-54 起对组织内**所有人**开放：普通成员进得去、加得了、改得了，
    // 但**界面上没有删除入口**（服务端也会 403，接口侧由契约的 files.delete.memberA 盯）
    const memberFiles = await fetch(`${base}/files`, { headers: { cookie: member.cookie }, redirect: "manual" });
    const memberFilesHtml = memberFiles.status === 200 ? await memberFiles.text() : "";
    check("普通成员能打开 /files（D-54）", memberFiles.status === 200, `status=${memberFiles.status}`);
    check(
      "/files 对普通成员渲染出文件列表与「添加文件」入口",
      memberFilesHtml.includes("重要文件") && memberFilesHtml.includes("添加文件") && memberFilesHtml.includes("报价单模板"),
    );
    // 删除是**逐条**判的（D-55）：成员对自己登记的文件有删除入口，对管理者的 `fileOne` 没有。
    // 夹具里成员甲此时一条都没登记，所以整页不该出现「删除索引」。
    check(
      "/files 对普通成员**不显示**别人文件的「删除索引」入口",
      !memberFilesHtml.includes("删除索引"),
      memberFilesHtml.includes("删除索引") ? "HTML 里出现了「删除索引」" : undefined,
    );
    // 组织管理者的列表（稍后几处断言还要用，这里取一次；必须在本段之前取，否则成员的私密文件
    // 也会被断言「看不到」而实际上此时还没建）
    const managerFilesHtml = await pageHtml("/files", manager.cookie);
    // 成员乙的会话在本段与后面几处断言都要用，提前登录一次
    const memberA2 = await loginAs(base, ACCOUNTS.memberA2);
    const memberFileMarker = `冒烟成员文件-${stamp}`;
    const memberFileAdd = await pagePost(
      "/files",
      { name: memberFileMarker, filePath: "C:\\fixture\\member.txt", category: "临时" },
      member.cookie,
    );
    check("普通成员新增文件索引成功（组织归属按会话取）", memberFileAdd !== "" && !memberFileAdd.includes("只有组织管理者"));
    check("新增后普通成员能看到自己登记的文件", (await pageHtml("/files", member.cookie)).includes(memberFileMarker));
    check("自己的文件在页面上有「删除索引」入口（D-55：创建人可删自己的）", (await pageHtml("/files", member.cookie)).includes("删除索引"));

    /* ------------------------------------------------ 4g) 重要文件的可见范围（D-55） */

    // ⚠️ 「可见范围」字段在**新建 / 编辑抽屉**里，而抽屉是打开才挂载的（`FormDrawer` 的 children
    // 在 `open=false` 时不渲染），所以 SSR 页面里抓不到那两个选项——这里不写那种必然失败的断言，
    // 改为直接验证**行为**：建一条个人文件，看谁能看到它。
    const privateMarker = `冒烟个人文件-${stamp}`;
    const privateAdd = await pagePost(
      "/files",
      { name: privateMarker, filePath: "C:\\fixture\\member-private.txt", visibility: "private" },
      member.cookie,
    );
    check("普通成员可以登记「给自己看」的文件", privateAdd !== "");
    const memberOwnList = await pageHtml("/files", member.cookie);
    check("自己的个人文件在列表里带「仅自己」标识", memberOwnList.includes(privateMarker) && memberOwnList.includes("仅自己"));
    check("同组织的其他成员看不到这条个人文件", !(await pageHtml("/files", memberA2.cookie)).includes(privateMarker));
    check("组织管理者看不到别人的个人文件", !(await pageHtml("/files", manager.cookie)).includes(privateMarker));
    check("组织管理者的列表里看得到自己的「我的报价底稿」（夹具里的个人文件）", managerFilesHtml.includes("我的报价底稿"));
    check("/files 对组织管理者显示「删除索引」入口（自己的文件与组织文件都能删）", managerFilesHtml.includes("删除索引"));

    // 待办 / 随手记自 D-54 起是**本人数据**：夹具里那条待办归成员甲，成员乙看不到
    check("待办页只显示本人的待办（成员甲看得到夹具那条）", (await pageHtml("/todos", member.cookie)).includes("跟进报价"));
    check("待办页不显示别人的待办（成员乙看不到成员甲那条）", !(await pageHtml("/todos", memberA2.cookie)).includes("跟进报价"));
    check("随手记页只显示本人的记录（成员甲看得到会议要点）", (await pageHtml("/notes", member.cookie)).includes("会议要点"));
    check("随手记页不显示别人的记录（成员乙看不到会议要点）", !(await pageHtml("/notes", memberA2.cookie)).includes("会议要点"));

    // 私密任务：管理者甲发布并派给成员乙 → 成员甲看不到、成员乙看得到
    const privateTitle = `冒烟私密任务-${stamp}`;
    const privateCreated = await pagePost(
      "/tasks",
      { intent: "create", title: privateTitle, isPrivate: "true", ownerId: IDS.userMemberA2, priority: "P1" },
      manager.cookie,
      true,
    );
    check("组织管理者可以把私密任务派给本组织成员（发布人 ≠ 负责人）", privateCreated !== "");
    check("负责人（成员乙）在任务列表里看得到派给自己的私密任务", (await pageHtml("/tasks", memberA2.cookie)).includes(privateTitle));
    check("同组织的其他成员（成员甲）看不到这条私密任务", !(await pageHtml("/tasks", member.cookie)).includes(privateTitle));
    check("发布人（管理者甲）看得到自己发布的私密任务", (await pageHtml("/tasks", manager.cookie)).includes(privateTitle));

    // 周报自 D-54 起组织内全可见：成员乙不是提交人，但看得到组织里的周报
    const memberA2ReportsHtml = await pageHtml("/reports", memberA2.cookie);
    const memberA2SeesOthersReport = memberA2ReportsHtml.includes("第八周");
    check(
      "周报页对普通成员展示本组织全部周报（含别人的）",
      memberA2SeesOthersReport,
      memberA2SeesOthersReport ? undefined : "没渲染出夹具里成员甲的那份周报",
    );

    if (fixture) {
      check("组织管理者可设为产品员", managerSettingsHtml.includes("设为产品员"));
      const saveProduct = async (role: string, assistantIds: string[]) => {
        const result = await fetch(base + "/settings", {
          method: "POST",
          headers: { cookie: manager.cookie, "content-type": "application/json" },
          body: JSON.stringify({ intent: "product-role", orgId: IDS.orgAlpha, memberId: IDS.userMemberA, role, assistantIds }),
        });
        return (await result.text()).includes(role === "product" ? "产品员权限已保存" : "已设为普通用户");
      };
      check("跨组织助理被拒绝", !(await saveProduct("product", [IDS.userMemberB])));
      check(
        "产品员可暂不设置助理",
        (await saveProduct("product", [])) && !(await pageHtml("/tasks", member.cookie)).includes("成员乙的任务"),
      );
      for (const phase of ["granted", "revoked"] as const) {
        const granted = phase === "granted";
        check("产品员角色 " + phase, await saveProduct(granted ? "product" : "member", [IDS.userMemberA2]));
        const products = await pageHtml("/settings?role=product", manager.cookie);
        check("成员列表按产品员筛选 " + phase, products.includes("设置产品员和助理") === granted);
        const html = await pageHtml("/tasks?assignee=" + IDS.userMemberA2, member.cookie);
        check("按负责人查看授权任务且排除私密任务 " + phase, html.includes("成员乙的任务") === granted && !html.includes(privateTitle));
        for (const probe of workVisibilityCases) {
          const response = await fetch(base + probe.path, {
            method: probe.method,
            headers: { cookie: member.cookie, "content-type": "application/json" },
            ...(probe.method === "GET" ? {} : { body: JSON.stringify({ title: "禁止代改", progress: 50, content: "禁止代评" }) }),
          });
          check([phase, probe.method, probe.path].join(" "), response.status === probe[phase], "status=" + response.status);
        }
      }
    }

    // 周报上传入口按身份出现/隐藏，且上传表单里不再有「归属人」（D-46）
    const adminReportsHtml = await pageHtml("/reports", cookie);
    check("/reports 管理员看不到「上传周报」入口", !adminReportsHtml.includes("上传周报"));
    const managerReportsHtml = await pageHtml("/reports", manager.cookie);
    check("/reports 组织管理者能看到「上传周报」入口", managerReportsHtml.includes("上传周报"));
    const memberReportsHtml = await pageHtml("/reports", member.cookie);
    check("/reports 普通成员能看到「上传周报」入口", memberReportsHtml.includes("上传周报"));

    // 旧管理页已合并删除（不做重定向）：直接 404
    for (const legacyPath of ["/admin", "/organization", "/collaboration"]) {
      const legacyPage = await fetch(`${base}${legacyPath}`, { headers: { cookie }, redirect: "manual" });
      check(`已合并的旧页面 ${legacyPath} 不再存在（404）`, legacyPage.status === 404, `status=${legacyPage.status}`);
    }

    /* ------------------------------------------------ 5) 记录页面的 action 与组织口径 */

    // 概览页/待办/随手记/重要文件四个页面共用 app/lib/records.server.ts 的
    // `resolveRecordOrg`：组织管理者与普通成员写自己的组织，**管理员不隶属组织，必须显式指定**，
    // 否则写入被拒（页面 action 会把它渲染成提示文案）。四页口径必须一致，因此逐页验证两遍：
    // 不带 orgId → 拒绝；带 orgId → 写成功并能在列表里看到。
    // 索引路由的表单必须带 ?index（RR8 的 <Form> 会自动补，裸 fetch 要自己加），否则 405。
    // `stamp` 已经在上面第 4f 段声明过，这一段复用同一个时间戳（本次运行内的两个标记互不干扰）。
    const noOrgHint = "管理员必须指定记录所属组织";

    // 概览页（D-40）：改成只读展板，新增待办的 action 已移除 —— POST / 必须写不进去。
    // 展板内容本身由上面第 4 步的首页标记与下面的文案检查覆盖。
    const dashPost = await fetch(`${base}/?index`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ content: `冒烟待办-${stamp}`, todoDate: "2026-09-01", orgId: IDS.orgAlpha }),
    });
    check("概览页已移除新增待办（POST / 被拒绝，不再有 action）", dashPost.status >= 400, `status=${dashPost.status}`);
    const dashBoard = await pageHtml("/", cookie);
    check(
      "概览页为只读展板（含任务状态分布、需要关注的任务、最近随手记）",
      dashBoard.includes("任务状态分布") && dashBoard.includes("需要关注的任务") && dashBoard.includes("最近随手记"),
    );

    // 待办清单页（JSON 提交，payload.intent=create）
    const todoMarker = `冒烟待办页-${stamp}`;
    const todoNoOrg = await pagePost("/todos", { intent: "create", content: todoMarker, todoDate: "2026-09-01" }, cookie, true);
    check("/todos 新增不带 orgId → 提示必须指定组织", todoNoOrg.includes(noOrgHint));
    const todoAdd = await pagePost(
      "/todos",
      { intent: "create", content: todoMarker, todoDate: "2026-09-01", orgId: IDS.orgAlpha },
      cookie,
      true,
    );
    check("/todos 新增带 orgId → 不报错", todoAdd !== "" && !todoAdd.includes(noOrgHint));
    check("新增后 /todos 出现该待办", (await pageHtml("/todos", cookie)).includes(todoMarker));

    // 随手记页（JSON 提交，payload.intent=create）
    const noteMarker = `冒烟随手记-${stamp}`;
    const noteNoOrg = await pagePost("/notes", { intent: "create", content: noteMarker }, cookie, true);
    check("/notes 新增不带 orgId → 提示必须指定组织", noteNoOrg.includes(noOrgHint));
    const noteAdd = await pagePost("/notes", { intent: "create", content: noteMarker, orgId: IDS.orgAlpha }, cookie, true);
    check("/notes 新增带 orgId → 不报错", noteAdd !== "" && !noteAdd.includes(noOrgHint));
    check("新增后 /notes 出现该随手记", (await pageHtml("/notes", cookie)).includes(noteMarker));

    // 重要文件页（普通表单提交，字段名 name/filePath/category/orgId）
    const fileMarker = `冒烟文件-${stamp}`;
    const fileNoOrg = await pagePost("/files", { name: fileMarker, filePath: "C:\\fixture\\smoke.txt", category: "临时" }, cookie);
    check("/files 新增不带 orgId → 提示必须指定组织", fileNoOrg.includes(noOrgHint));
    const fileAdd = await pagePost(
      "/files",
      { name: fileMarker, filePath: "C:\\fixture\\smoke.txt", category: "临时", orgId: IDS.orgAlpha },
      cookie,
    );
    check("/files 新增带 orgId → 不报错", fileAdd !== "" && !fileAdd.includes(noOrgHint));
    check("新增后 /files 出现该文件", (await pageHtml("/files", cookie)).includes(fileMarker));

    /* ------------------------------------------------ 5b) 服务端分页（8 个列表共用一套口径） */

    /**
     * 分页对不对，只有「跨页不重不漏」能证明，所以先把数据造到多于一页：
     * 待办是**本人数据**，用管理员会话再造 11 条（加前面那条共 12 条），每页 10 条正好两页。
     *
     * 断言只依赖两个**服务端渲染出来**的钩子，不碰客户端 state：
     * - `data-row-key`：rc-table 给每个表体行的行标识 → 「这一页渲染了几行 / 是哪些行」；
     * - 分页条的「第 x-y 条 / 共 n 条」：`total` 与页码都是从服务端分页结果来的。
     */
    const pageMarker = `冒烟分页-${stamp}`;
    for (let index = 1; index <= 11; index += 1) {
      await pagePost(
        "/todos",
        { intent: "create", content: `${pageMarker}-${index}`, todoDate: "2026-09-01", orgId: IDS.orgAlpha },
        cookie,
        true,
      );
    }
    const rowKeysOf = (html: string): string[] => [...html.matchAll(/data-row-key="([^"]+)"/gu)].map((item) => item[1] ?? "");
    const pagingTextOf = (html: string): string => /第 \d+-\d+ 条 \/ 共 \d+ 条/u.exec(html)?.[0] ?? "";
    const totalOf = (html: string): number => Number(/共 (\d+) 条/u.exec(pagingTextOf(html))?.[1] ?? 0);

    const firstPage = await pageHtml("/todos?size=10", cookie);
    const allRows = await pageHtml("/todos?size=100", cookie);
    const total = totalOf(firstPage);
    check(
      "/todos 每页条数由服务端决定（只渲染当页的行）",
      rowKeysOf(firstPage).length === 10 && pagingTextOf(firstPage).startsWith("第 1-10 条"),
      `rows=${rowKeysOf(firstPage).length} ${pagingTextOf(firstPage)}`,
    );
    check("/todos 造出了多于一页的数据（下面的断言才有意义）", total > 10 && rowKeysOf(allRows).length === total, `total=${total}`);

    const lastPage = await pageHtml(`/todos?page=${Math.ceil(total / 10)}&size=10`, cookie);
    const firstKeys = rowKeysOf(firstPage);
    const lastKeys = rowKeysOf(lastPage);
    check(
      "/todos 最后一页取的是剩下的行",
      lastKeys.length === total - 10 && pagingTextOf(lastPage) === `第 11-${total} 条 / 共 ${total} 条`,
      `rows=${lastKeys.length} ${pagingTextOf(lastPage)}`,
    );
    check(
      "两页之间不重复（并列行的次序也必须稳定）",
      firstKeys.every((key) => !lastKeys.includes(key)),
    );
    check("两页合起来正好是全部行（不重不漏）", [...firstKeys, ...lastKeys].toSorted().join() === rowKeysOf(allRows).toSorted().join());
    check("页码越界钳到末页（不返回空表）", rowKeysOf(await pageHtml("/todos?page=999&size=10", cookie)).length === lastKeys.length);
    check("每页条数只认白名单（?size=5 回退到默认 10）", rowKeysOf(await pageHtml("/todos?size=5", cookie)).length === 10);
    check(
      "表头排序由服务端执行（同一列升降序的首行不同）",
      rowKeysOf(await pageHtml("/todos?size=100&sort=content&order=asc", cookie))[0] !==
        rowKeysOf(await pageHtml("/todos?size=100&sort=content&order=desc", cookie))[0],
    );
    check(
      "关键词筛选在服务端生效（命中行会从别的页被捞出来）",
      rowKeysOf(await pageHtml(`/todos?q=${encodeURIComponent(`${pageMarker}-11`)}`, cookie)).length === 1,
    );
    // 中文列的排序走「服务端算排序键」那条路（SQLite 没有 ICU collation）；
    // 组织名升/降序的首行必须是不同的组织，才能证明它真的排了而不是按原序返回
    check(
      "中文列（组织名称）的排序也由服务端执行",
      rowKeysOf(await pageHtml("/settings?tab=orgs&sort=name&order=asc", cookie))[0] !==
        rowKeysOf(await pageHtml("/settings?tab=orgs&sort=name&order=desc", cookie))[0],
    );

    // 6) 逐页检查：状态码 + 是否仍为占位页 + 是否渲染出夹具数据
    for (const pagePath of pagePaths) {
      const response = await fetch(`${base}${pagePath}`, { headers: { cookie }, redirect: "manual" });
      const html = response.status === 200 ? await response.text() : "";
      const migrated = response.status === 200 && !html.includes("迁移中");
      pages.push({ path: pagePath, status: response.status, migrated });
      check(`GET ${pagePath} 返回 200`, response.status === 200, `status=${response.status}`);
      if (requireMigrated) check(`${pagePath} 已完成迁移（非占位页）`, migrated);
      if (migrated) {
        const markers = PAGE_MARKERS[pagePath] ?? [];
        const missing = markers.filter((needle) => !html.includes(needle));
        check(
          `${pagePath} 渲染出页面数据（${markers.join("/") || "无标记"}）`,
          missing.length === 0,
          missing.length ? `缺少 ${missing.join(", ")}` : undefined,
        );
      }
    }

    // 样品来源可直接打开：待办下面展示同权限的样品概览。
    const sampleMarker = `冒烟样品概览-${stamp}`;
    await pagePost(
      "/samples",
      {
        intent: "create-sample",
        orgId: IDS.orgAlpha,
        itemNo: sampleMarker,
        factory: "概览工厂",
        designer: "概览设计师",
        plannedSampleDate: "2026-12-15",
        requiredSampleDate: "2026-12-25",
      },
      cookie,
      true,
    );
    const sampleTasksHtml = await pageHtml("/tasks?source=samples", cookie);
    check(
      "任务进展在样品待办下方展示样品跟进情况",
      sampleTasksHtml.indexOf("样品跟进待办") >= 0 && sampleTasksHtml.indexOf("样品跟进情况") > sampleTasksHtml.indexOf("样品跟进待办"),
    );
    check(
      "样品概览显示货号、工厂、设计师及打样到样日期",
      [sampleMarker, "概览工厂", "概览设计师", "2026-12-15", "2026-12-25", "打样 / 到样"].every((text) => sampleTasksHtml.includes(text)),
    );
    const otherSampleViewer = await loginAs(base, ACCOUNTS.managerB);
    const otherSampleHtml = await pageHtml("/tasks?source=samples", otherSampleViewer.cookie);
    check("跨组织账号不能从任务进展样品概览查看样品", otherSampleHtml.includes("样品跟进情况") && !otherSampleHtml.includes(sampleMarker));

    const orderMarker = `OVERVIEW-${stamp}`;
    for (const suffix of ["A", "B"]) {
      await pagePost(
        "/orders",
        {
          intent: "create-order",
          orgId: IDS.orgAlpha,
          customerContractNo: `${orderMarker}-${suffix}`,
          factory: `概览工厂${suffix}`,
          factoryContractDue: "2027-06-15",
          customerContractEtd: "2027-06-25",
        },
        cookie,
        true,
      );
    }
    const ordersUrl = "/tasks?source=orders";
    const orderHtml = await pageHtml(ordersUrl, cookie);
    const overviewStart = orderHtml.indexOf("跟单推进情况");
    const overviewHtml = orderHtml.slice(overviewStart).split("</table>")[0] ?? "";
    check(
      "跟单待办下方按订单汇总，不重复列出节点",
      orderHtml.indexOf("跟单节点待办") >= 0 && overviewStart > orderHtml.indexOf("跟单节点待办") && rowKeysOf(overviewHtml).length === 2,
    );
    check(
      "订单概览展示交期、下一待办和进度",
      ["2027-06-15", "2027-06-25", "审核SC", "已完成", "概览工厂B"].every((text) => overviewHtml.includes(text)),
    );
    const searchedOrders = await pageHtml(`${ordersUrl}&orderOverviewQ=${orderMarker}-B`, cookie);
    const filteredOverview = searchedOrders.split("跟单推进情况")[1]?.split("</table>")[0] ?? "";
    check(
      "搜索只筛选下方订单概览",
      searchedOrders.includes(`${orderMarker}-A`) && rowKeysOf(filteredOverview).length === 1 && filteredOverview.includes("概览工厂B"),
    );
    const otherOrderHtml = await pageHtml(ordersUrl, otherSampleViewer.cookie);
    check("其他组织的账号看不到未授权订单", otherOrderHtml.includes("跟单推进情况") && !otherOrderHtml.includes(orderMarker));

    // 回顾统计：「全部」筛选不能被解释为 owner_id='' 或日期上界=''。
    const legacyReview = await fetch(`${base}/review?range=all&ownerId=${IDS.userMemberA}`, { headers: { cookie }, redirect: "manual" });
    check(
      "旧回顾链接保留筛选并跳转任务页",
      legacyReview.status === 302 && legacyReview.headers.get("location") === `/tasks?range=all&assignee=${IDS.userMemberA}`,
    );
    const reviewAll = await pageHtml("/tasks?range=all", cookie);
    check("回顾统计全部时间包含不同负责人的任务", reviewAll.includes("待办任务") && reviewAll.includes("成员乙的任务"));
    const reviewOwner = await pageHtml(`/tasks?range=all&assignee=${IDS.userMemberA}`, cookie);
    check("回顾统计可按负责人筛选", reviewOwner.includes("待办任务") && !reviewOwner.includes("成员乙的任务"));
    const emptyRange = await pageHtml("/tasks?range=custom&from=1900-01-01&to=1900-01-02", cookie);
    check(
      "自定义更新时间筛选作用于任务列表",
      emptyRange.includes("没有符合条件的任务") && emptyRange.includes("完成率") && !emptyRange.includes("成员乙的任务"),
    );
    check("导航不再重复显示回顾统计入口", !reviewAll.includes('href="/review"'));
    // 企微导入并入「任务进展」后：导航里不再有独立页面入口，老链接仍然落到任务页
    const legacyInbox = await fetch(`${base}/inbox`, { headers: { cookie }, redirect: "manual" });
    check(
      "旧企微收件箱链接跳转任务页",
      legacyInbox.status === 302 && legacyInbox.headers.get("location") === "/tasks",
      `status=${legacyInbox.status} location=${legacyInbox.headers.get("location")}`,
    );
    check("导航不再单独显示企微收件箱入口", !reviewAll.includes("企微收件箱"));

    // 订单导入：放在页面文案断言之后，避免新增任务把夹具任务挤出第一页
    const orderDay = (offset: number): string => dayjs().add(offset, "day").format("YYYY-MM-DD");
    const orderMonth = (offset: number): string => dayjs().add(offset, "day").format("YYYY-MM");
    const orderBook = new ExcelJS.Workbook();
    const orderSheet = orderBook.addWorksheet("订单");
    orderSheet.addRow(["合同号", "客户交期", "工厂交期", "工厂名"]);
    orderSheet.addRow(["ORD-NEAR", orderDay(9), orderDay(20), "测试工厂"]);
    orderSheet.addRow(["ORD-FAR", orderDay(40), orderDay(60), "测试工厂"]);
    const orderBuffer = await orderBook.xlsx.writeBuffer();
    const importOrderBook = async (): Promise<{ ok?: boolean; data?: { created: number; updated: number } }> => {
      const form = new FormData();
      form.append("file", new Blob([orderBuffer]), "orders.xlsx");
      form.append("confirm", "1");
      const response = await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: manager.cookie }, body: form });
      return (await response.json()) as { ok?: boolean; data?: { created: number; updated: number } };
    };
    const importedOrders = await importOrderBook();
    check("订单导入生成唛头/验货任务", Boolean(importedOrders.ok) && (importedOrders.data?.created ?? 0) >= 2);
    const reimportedOrders = await importOrderBook();
    check(
      "重复导入只更新不重复建",
      Boolean(reimportedOrders.ok) && reimportedOrders.data?.created === 0 && (reimportedOrders.data?.updated ?? 0) >= 2,
    );
    const orderBoardHtml = await pageHtml("/tasks?view=checklist", manager.cookie);
    // 只在渲染出来的卡片标题里找，避免命中同一页里的序列化数据（antd Button 会把文字包进 span）
    const taskCardRendered = (html: string, title: string): boolean =>
      new RegExp(`task-board-title[^>]*>(?:\\s*<span[^>]*>)?\\s*${title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u").test(html);
    check(
      "看板订单节点卡显示近 7 天任务",
      taskCardRendered(orderBoardHtml, "【ORD-NEAR 测试工厂】唛头") && taskCardRendered(orderBoardHtml, "【ORD-NEAR 测试工厂】验货"),
    );
    check("看板隐藏更远的订单任务", !taskCardRendered(orderBoardHtml, "【ORD-FAR 测试工厂】唛头"));
    check(
      "看板订单卡显示客户交期与工厂交期",
      orderBoardHtml.includes(`客户交期 ${orderDay(9)}`) && orderBoardHtml.includes(`工厂交期 ${orderDay(20)}`),
    );
    const nearMairCalendar = await pageHtml(`/calendar?month=${orderMonth(-10)}`, manager.cookie);
    check("日历显示唛头 deadline", nearMairCalendar.includes("【ORD-NEAR 测试工厂】唛头"));
    const nearInspectionCalendar = await pageHtml(`/calendar?month=${orderMonth(2)}`, manager.cookie);
    check("日历显示验货 deadline", nearInspectionCalendar.includes("【ORD-NEAR 测试工厂】验货"));
    const farCalendar = await pageHtml(`/calendar?month=${orderMonth(30)}`, manager.cookie);
    check("日历保留更远订单的 deadline", farCalendar.includes("【ORD-FAR 测试工厂】唛头"));
    // 自定义规则文件：节点名称 / 基准交期 / 提前天数，覆盖默认规则
    const rulesBook = new ExcelJS.Workbook();
    const rulesSheet = rulesBook.addWorksheet("规则");
    rulesSheet.addRow(["节点名称", "基准交期", "提前天数"]);
    rulesSheet.addRow(["订舱", "客户交期", 14]);
    const rulesBuffer = await rulesBook.xlsx.writeBuffer();
    const ruleOrderBook = new ExcelJS.Workbook();
    const ruleOrderSheet = ruleOrderBook.addWorksheet("订单");
    ruleOrderSheet.addRow(["合同号", "客户交期", "工厂交期", "工厂名"]);
    ruleOrderSheet.addRow(["ORD-RULE", orderDay(5), orderDay(20), "测试工厂"]);
    const ruleOrderBuffer = await ruleOrderBook.xlsx.writeBuffer();
    const rulesForm = new FormData();
    rulesForm.append("file", new Blob([ruleOrderBuffer]), "orders.xlsx");
    rulesForm.append("rulesFile", new Blob([rulesBuffer]), "rules.xlsx");
    rulesForm.append("confirm", "1");
    const ruleImport = (await (
      await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: manager.cookie }, body: rulesForm })
    ).json()) as { ok?: boolean; data?: { created: number; dimensions: string[] } };
    check(
      "规则文件可导入自定义节点",
      Boolean(ruleImport.ok) && (ruleImport.data?.created ?? 0) >= 1 && (ruleImport.data?.dimensions ?? []).includes("订舱"),
    );
    check("自定义节点出现在看板", taskCardRendered(await pageHtml("/tasks?view=checklist", manager.cookie), "【ORD-RULE 测试工厂】订舱"));
    // 管理员是全局角色：导入必须显式指定目标组织
    const adminOrderBook = new ExcelJS.Workbook();
    const adminOrderSheet = adminOrderBook.addWorksheet("订单");
    adminOrderSheet.addRow(["合同号", "客户交期", "工厂交期", "工厂名"]);
    adminOrderSheet.addRow(["ORD-ADMIN", orderDay(10), orderDay(20), "测试工厂"]);
    const adminOrderBuffer = await adminOrderBook.xlsx.writeBuffer();
    const adminNoOrgForm = new FormData();
    adminNoOrgForm.append("file", new Blob([adminOrderBuffer]), "orders.xlsx");
    adminNoOrgForm.append("confirm", "1");
    const adminNoOrgResponse = await fetch(`${base}/api/order-import`, {
      method: "POST",
      headers: { cookie },
      body: adminNoOrgForm,
    });
    const adminNoOrgPayload = (await adminNoOrgResponse.json()) as { ok?: boolean; error?: { message?: string } };
    check("管理员导入必须指定组织", adminNoOrgResponse.status === 403 && (adminNoOrgPayload.error?.message ?? "").includes("组织"));
    const adminOrgForm = new FormData();
    adminOrgForm.append("file", new Blob([adminOrderBuffer]), "orders.xlsx");
    adminOrgForm.append("confirm", "1");
    adminOrgForm.append("orgId", IDS.orgAlpha);
    const adminImport = (await (
      await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie }, body: adminOrgForm })
    ).json()) as { ok?: boolean; data?: { created: number } };
    check("管理员指定组织后可以导入", Boolean(adminImport.ok) && (adminImport.data?.created ?? 0) >= 1);
    // 规则变化后重新导入：同一节点的 deadline 按新规则重算
    if (fixture) {
      const calcBook = new ExcelJS.Workbook();
      const calcSheet = calcBook.addWorksheet("订单");
      calcSheet.addRow(["合同号", "客户交期", "工厂交期", "工厂名"]);
      calcSheet.addRow(["ORD-CALC", orderDay(30), orderDay(40), "测试工厂"]);
      const calcBuffer = await calcBook.xlsx.writeBuffer();
      const calcRulesBook = new ExcelJS.Workbook();
      const calcRulesSheet = calcRulesBook.addWorksheet("规则");
      calcRulesSheet.addRow(["节点名称", "基准交期", "提前天数"]);
      calcRulesSheet.addRow(["唛头", "工厂交期", 20]);
      calcRulesSheet.addRow(["验货", "较早者", 7]);
      const calcRulesBuffer = await calcRulesBook.xlsx.writeBuffer();
      const importCalc = async (withRules: boolean): Promise<void> => {
        const form = new FormData();
        form.append("file", new Blob([calcBuffer]), "orders.xlsx");
        if (withRules) form.append("rulesFile", new Blob([calcRulesBuffer]), "rules.xlsx");
        form.append("confirm", "1");
        await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: member.cookie }, body: form });
      };
      const dueOf = (orderKey: string): string | null => {
        const database = new DatabaseSync(fixture.databasePath, { readOnly: true });
        try {
          const row = database
            .prepare("SELECT due_date AS dueDate FROM tasks WHERE created_by=? AND order_key=?")
            .get(IDS.userMemberA, orderKey) as { dueDate: string } | undefined;
          return row?.dueDate ?? null;
        } finally {
          database.close();
        }
      };
      await importCalc(false);
      const firstDue = dueOf("ORD-CALC|唛头");
      await importCalc(true);
      const secondDue = dueOf("ORD-CALC|唛头");
      check("规则变化后重新导入会重算 deadline", firstDue === orderDay(10) && secondDue === orderDay(20));
      // 工作日倒推：2026-11-20（周五）前 5 个工作日 = 2026-11-13
      const workdayBook = new ExcelJS.Workbook();
      const workdaySheet = workdayBook.addWorksheet("订单");
      workdaySheet.addRow(["合同号", "客户交期", "工厂交期", "工厂名"]);
      workdaySheet.addRow(["ORD-WORK", "2026-11-20", "2026-12-10", "测试工厂"]);
      const workdayBuffer = await workdayBook.xlsx.writeBuffer();
      const workdayRulesBook = new ExcelJS.Workbook();
      const workdayRulesSheet = workdayRulesBook.addWorksheet("规则");
      workdayRulesSheet.addRow(["节点名称", "基准交期", "提前天数", "计算方式"]);
      workdayRulesSheet.addRow(["验货", "较早者", 5, "工作日"]);
      const workdayRulesBuffer = await workdayRulesBook.xlsx.writeBuffer();
      const workdayForm = new FormData();
      workdayForm.append("file", new Blob([workdayBuffer]), "orders.xlsx");
      workdayForm.append("rulesFile", new Blob([workdayRulesBuffer]), "rules.xlsx");
      workdayForm.append("confirm", "1");
      await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: member.cookie }, body: workdayForm });
      check("规则支持按工作日倒推", dueOf("ORD-WORK|验货") === "2026-11-13");
      // 表头无法识别时：先返回工作表预览，再按手动映射导入
      const mapBook = new ExcelJS.Workbook();
      const mapSheet = mapBook.addWorksheet("订单");
      mapSheet.addRow(["编号", "客交", "厂交", "供应商"]);
      mapSheet.addRow(["ORD-MAP", "2026-12-10", "2026-11-30", "测试工厂"]);
      const mapBuffer = await mapBook.xlsx.writeBuffer();
      const mapPreviewForm = new FormData();
      mapPreviewForm.append("file", new Blob([mapBuffer]), "orders.xlsx");
      const mapPreview = (await (
        await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: member.cookie }, body: mapPreviewForm })
      ).json()) as { ok?: boolean; data?: { needsMapping?: boolean; sheets?: Array<{ name: string; rows: string[][] }> } };
      check(
        "表头无法识别时返回手动映射",
        Boolean(mapPreview.ok) &&
          mapPreview.data?.needsMapping === true &&
          Boolean(mapPreview.data?.sheets?.[0]?.rows[0]?.includes("编号")),
      );
      const mapForm = new FormData();
      mapForm.append("file", new Blob([mapBuffer]), "orders.xlsx");
      mapForm.append("confirm", "1");
      mapForm.append(
        "mapping",
        JSON.stringify({ sheetName: "订单", headerRow: 1, columns: { contract: 1, customerDue: 2, factoryDue: 3, factoryName: 4 } }),
      );
      const mappedImport = (await (
        await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: member.cookie }, body: mapForm })
      ).json()) as { ok?: boolean; data?: { created: number } };
      check("按手动映射导入成功", Boolean(mappedImport.ok) && (mappedImport.data?.created ?? 0) >= 1);
      check("手动映射的 deadline 正确", dueOf("ORD-MAP|验货") === "2026-11-23");
      // 同一合同号多个工厂：按合同+工厂分别生成唛头/验货任务
      const multiBook = new ExcelJS.Workbook();
      const multiSheet = multiBook.addWorksheet("订单");
      multiSheet.addRow(["合同号", "客户交期", "工厂交期", "工厂名"]);
      multiSheet.addRow(["ORD-MULTI", orderDay(9), orderDay(16), "华彪"]);
      multiSheet.addRow(["ORD-MULTI", orderDay(10), orderDay(17), "拜博"]);
      const multiBuffer = await multiBook.xlsx.writeBuffer();
      const multiRulesBook = new ExcelJS.Workbook();
      const multiRulesSheet = multiRulesBook.addWorksheet("规则");
      multiRulesSheet.addRow(["节点名称", "基准交期", "提前天数"]);
      multiRulesSheet.addRow(["唛头", "工厂交期", 30]);
      multiRulesSheet.addRow(["验货", "较早者", 7]);
      const multiRulesBuffer = await multiRulesBook.xlsx.writeBuffer();
      const importMulti = async (confirm: boolean) => {
        const form = new FormData();
        form.append("file", new Blob([multiBuffer]), "orders.xlsx");
        form.append("rulesFile", new Blob([multiRulesBuffer]), "rules.xlsx");
        if (confirm) form.append("confirm", "1");
        return (await (
          await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: member.cookie }, body: form })
        ).json()) as { ok?: boolean; data?: { rows?: Array<{ issues: string[] }>; created: number; updated: number } };
      };
      const multiPreview = await importMulti(false);
      check(
        "同合同不同工厂不算重复",
        Boolean(multiPreview.ok) &&
          (multiPreview.data?.rows ?? []).length === 2 &&
          (multiPreview.data?.rows ?? []).every((row) => !row.issues.some((issue) => issue.includes("重复"))),
      );
      const multiFirst = await importMulti(true);
      check("同合同多工厂分别生成任务", Boolean(multiFirst.ok) && multiFirst.data?.created === 4);
      const multiSecond = await importMulti(true);
      check("同合同多工厂重复导入只更新", multiSecond.data?.created === 0 && multiSecond.data?.updated === 4);
      const multiBoard = await pageHtml("/tasks?view=checklist", member.cookie);
      check(
        "看板按合同号归组并分行显示工厂",
        taskCardRendered(multiBoard, "ORD-MULTI 华彪") &&
          taskCardRendered(multiBoard, "ORD-MULTI 拜博") &&
          /task-board-contract-name[^>]*>\s*ORD-MULTI\s*</u.test(multiBoard),
      );
      const multiDatabase = new DatabaseSync(fixture.databasePath, { readOnly: true });
      try {
        const multiTitles = (
          multiDatabase
            .prepare("SELECT title FROM tasks WHERE created_by=? AND order_key=? ORDER BY title")
            .all(IDS.userMemberA, "ORD-MULTI|唛头") as Array<{ title: string }>
        ).map((row) => row.title);
        check("多工厂任务标题区分工厂", multiTitles.join("|") === "【ORD-MULTI 华彪】唛头|【ORD-MULTI 拜博】唛头");
      } finally {
        multiDatabase.close();
      }
      // 「跟单跟进表」：一个客户一个工作表，第 2 行才是表头（客户合同号 / 工厂 / 工厂合同交货期 / 客户合同ETD）
      const followBook = new ExcelJS.Workbook();
      const addFollowSheet = (
        sheetName: string,
        contract: string,
        po: string,
        factory: string,
        factoryContract: string,
        offset: number,
      ) => {
        const sheet = followBook.addWorksheet(sheetName);
        sheet.addRow(["订单信息", "订单信息", "订单信息", "订单信息", "订单信息", "订单信息", "订单信息", "订单信息", "订单信息"]);
        sheet.addRow(["客户合同号", "PO号", "销售员", "客户名", "付款方式", "工厂", "工厂合同号", "工厂合同交货期", "客户合同ETD"]);
        sheet.addRow([contract, po, "销售甲", sheetName, "TT", factory, factoryContract, orderDay(offset + 15), orderDay(offset + 30)]);
      };
      addFollowSheet("客户甲", "ORD-FOLLOW-A", "PO-1", "工厂甲", "FC-1", 5);
      addFollowSheet("客户乙", "ORD-FOLLOW-B", "PO-2", "工厂乙", "FC-2", 8);
      const followBuffer = await followBook.xlsx.writeBuffer();
      const followPreviewForm = new FormData();
      followPreviewForm.append("file", new Blob([followBuffer]), "follow.xlsx");
      const followPreview = (await (
        await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: member.cookie }, body: followPreviewForm })
      ).json()) as {
        ok?: boolean;
        data?: {
          sheet?: string;
          rows?: Array<{ issues: string[]; customerName: string; poNumber: string }>;
        };
      };
      const followRows = followPreview.data?.rows ?? [];
      check(
        "跟单跟进表按客户工作表整本解析",
        Boolean(followPreview.ok) &&
          followRows.length === 2 &&
          (followPreview.data?.sheet ?? "").includes("客户甲") &&
          (followPreview.data?.sheet ?? "").includes("客户乙"),
      );
      check(
        "跟单跟进表识别客户名与 PO 号",
        followRows.length === 2 && followRows.every((row) => Boolean(row.customerName) && Boolean(row.poNumber)),
      );
      check(
        "跟单跟进表不再误报客户交期晚于工厂交期",
        followRows.length === 2 && followRows.every((row) => !row.issues.some((issue) => issue.includes("晚于"))),
      );
      const followForm = new FormData();
      followForm.append("file", new Blob([followBuffer]), "follow.xlsx");
      followForm.append("rulesFile", new Blob([multiRulesBuffer]), "rules.xlsx");
      followForm.append("confirm", "1");
      const followImport = (await (
        await fetch(`${base}/api/order-import`, { method: "POST", headers: { cookie: member.cookie }, body: followForm })
      ).json()) as { ok?: boolean; data?: { created: number } };
      check("跟单跟进表两个客户都会生成任务", Boolean(followImport.ok) && followImport.data?.created === 4);
      const followDatabase = new DatabaseSync(fixture.databasePath, { readOnly: true });
      try {
        const followTask = followDatabase
          .prepare("SELECT description FROM tasks WHERE created_by=? AND order_key=?")
          .get(IDS.userMemberA, "ORD-FOLLOW-A|唛头") as { description?: string } | undefined;
        check(
          "跟单跟进表的客户与 PO 号写入任务说明",
          Boolean(followTask?.description?.includes("客户：客户甲") && followTask?.description?.includes("PO号：PO-1")),
        );
      } finally {
        followDatabase.close();
      }
    }
    const templateResponse = await fetch(`${base}/api/order-import/template?kind=rules`, {
      headers: { cookie: manager.cookie },
    });
    const templateBytes = new Uint8Array(await templateResponse.arrayBuffer());
    check(
      "订单规则模板可下载",
      templateResponse.status === 200 &&
        (templateResponse.headers.get("content-type") ?? "").includes("spreadsheetml") &&
        templateBytes.byteLength > 1000,
    );
    check("未登录不能下载导入模板", (await fetch(`${base}/api/order-import/template?kind=orders`)).status === 401);

    // 7) 移出成员后，设置页成员列表（服务端分页 membersPage）必须立刻不再显示该账号
    const removeMemberA2 = await fetch(`${base}/api/members/${IDS.userMemberA2}`, {
      method: "DELETE",
      headers: { cookie: manager.cookie },
    });
    check("组织管理者可以移出本组织成员", removeMemberA2.status === 200, `status=${removeMemberA2.status}`);
    const membersAfterRemove = await pageHtml("/settings?tab=members", manager.cookie);
    // hydration JSON（loader 数据）里仍会带候选账号；只看实际渲染的 DOM
    const visibleMembers = membersAfterRemove.replace(/<script[\s\S]*?<\/script>/giu, "");
    check("移出后设置页成员列表不再显示该账号", !visibleMembers.includes("member-a2@local.invalid"), "member-a2@local.invalid");
    check("移出后成员列表仍显示其他成员", visibleMembers.includes("member-a@local.invalid"));

    // 8) 退出登录并确认会话失效
    const logout = await fetch(`${base}/logout`, { method: "POST", redirect: "manual", headers: { cookie } });
    check("POST /logout 重定向回登录页", logout.status === 302, `status=${logout.status}`);
    const afterLogout = await fetch(`${base}/`, { headers: { cookie }, redirect: "manual" });
    check("退出后会话失效（/ 再次重定向）", afterLogout.status === 302, `status=${afterLogout.status}`);
  } finally {
    await server?.stop();
    await webdav?.close();
    if (fixture) removeFixture(fixture);
  }

  const failed = checks.filter((item) => !item.ok);
  if (buildNote) console.log(`⚠️  ${buildNote}\n`);
  for (const item of checks) {
    console.log(`${item.ok ? "✓" : "✗"} ${item.name}${item.detail === undefined ? "" : `  [${item.detail}]`}`);
  }
  if (pages.length > 0) {
    const pending = pages.filter((item) => !item.migrated).map((item) => item.path);
    console.log(`\n页面迁移进度：${pages.length - pending.length}/${pages.length} 已完成`);
    if (pending.length > 0) console.log(`仍是占位页：${pending.join(", ")}`);
  }
  console.log(`\n共 ${checks.length} 项，失败 ${failed.length} 项`);
  if (failed.length > 0) process.exitCode = 1;
}

void main();
