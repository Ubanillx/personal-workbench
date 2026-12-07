import { randomUUID } from "node:crypto";
import * as XLSX from "xlsx";
import { hashPassword, validatePassword } from "../../server/src/security/password";
import { db, now, one, rows, run } from "./db.server";
import { upsertMembership } from "./memberships.server";
import { EMAIL_PATTERN, USERNAME_PATTERN } from "./session.server";

/**
 * 成员批量导入（管理员）：xlsx / csv → 直接创建账号并挂到指定组织。
 *
 * 设计要点（docs/harness/ACCOUNTS_AND_ORGS.md §27）：
 * - 用户名 = 邮箱 @ 前的小写部分（非法字符转 `-`，合法之后才允许导入）；
 * - 初始密码由管理员在导入时统一指定，全部账号 `must_change_password=1`；
 * - 部门列按组织名称匹配：精确 → 唯一后缀（「销售一部」→「户外销售一部」）→ 手动映射；
 * - 已存在的用户名 / 邮箱跳过，不覆盖、不改密码；
 * - 不通过导入创建全局管理员（admin 是全局角色，不隶属组织）。
 */

export type MemberRole = "member" | "manager";

export type MemberImportRow = {
  row: number;
  name: string;
  email: string;
  username: string;
  department: string;
  role: MemberRole;
  orgId: string | null;
  orgName: string | null;
  action: "create" | "exists" | "error";
  reasons: string[];
};

export type MemberImportPreview = {
  sheetName: string;
  headerRow: number;
  totalRows: number;
  validRows: number;
  existingRows: number;
  invalidRows: number;
  missingColumns: string[];
  errors: string[];
  /** 文件里出现、但没能自动匹配到组织的部门名 */
  unmatchedDepartments: string[];
  /** 当前可选的组织（供手动映射下拉框） */
  organizations: { id: string; name: string }[];
  rows: MemberImportRow[];
};

export type MemberImportResult = {
  created: number;
  skipped: number;
  failed: number;
  accounts: { row: number; username: string; name: string; orgName: string }[];
  failures: { row: number; reasons: string[] }[];
};

export type MemberImportOutcome<T> = { ok: true; data: T } | { ok: false; code: string; message: string; status: number };

export type MemberImportOptions = {
  /** 部门列为空时使用的组织 */
  defaultOrgId?: string;
  /** 手动映射：部门原文 → 组织 id */
  mapping?: Record<string, string>;
};

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 500;
const MAX_HEADER_SCAN_ROWS = 10;

const HEADER_ALIASES = {
  name: ["姓名", "名字", "员工姓名", "成员姓名", "name"],
  email: ["邮箱", "电子邮件", "邮件", "email", "e-mail"],
  department: ["部门", "所属部门", "所在部门", "组织", "所属组织", "团队", "department", "org"],
  role: ["角色", "权限", "role"],
  title: ["职位", "岗位", "职务", "title", "position"],
} as const;

/* ------------------------------------------------------------------ 解析 */

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/\u00a0/gu, " ")
    .replace(/[\u200b-\u200d\ufeff]/gu, "")
    .trim();
}

/** 表头比较用：去空白、去尾部冒号 / 星号、转小写 */
function normalizeHeader(value: string): string {
  return value
    .replace(/\s+/gu, "")
    .replace(/[:：*＊]+$/u, "")
    .toLowerCase();
}

function decodeCsv(buffer: Buffer): string {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString("utf8");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    // 中文 Windows 的 Excel 默认导出 GBK 编码的 CSV
    try {
      return new TextDecoder("gbk").decode(buffer);
    } catch {
      return buffer.toString("utf8");
    }
  }
}

function readTable(buffer: Buffer, filename: string): { sheetName: string; table: string[][] } {
  const workbook = /\.csv$/iu.test(filename) ? XLSX.read(decodeCsv(buffer), { type: "string" }) : XLSX.read(buffer, { type: "buffer" });
  const sheetName = workbook.SheetNames[0] ?? "";
  const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  const raw = sheet ? (XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "" }) as unknown[][]) : [];
  return { sheetName, table: raw.map((row) => (Array.isArray(row) ? row.map(cellText) : [])) };
}

function columnOf(header: string[], aliases: readonly string[]): number {
  for (let index = 0; index < header.length; index += 1) {
    if (aliases.includes(normalizeHeader(header[index] ?? ""))) return index;
  }
  return -1;
}

export function usernameFromEmail(email: string): string {
  return (email.split("@")[0] ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32);
}

function parseRole(rawRole: string, rawTitle: string): { role: MemberRole } | { error: string } {
  const role = rawRole.trim().toLowerCase();
  if (role) {
    if (/admin|管理员/u.test(role)) return { error: "不能通过导入创建全局管理员" };
    if (/manager|管理者|经理|主管|负责人/u.test(role)) return { role: "manager" };
    if (/member|成员|员工|普通/u.test(role)) return { role: "member" };
    return { error: `无法识别的角色：${rawRole}` };
  }
  // 「销售经理 / 跟单主管」这类职位默认给组织管理者权限；总监、总经理不自动提权
  if (/经理|主管|负责人/u.test(rawTitle.trim())) return { role: "manager" };
  return { role: "member" };
}

/* ------------------------------------------------------------------ 组织匹配 */

function activeOrganizations(): { id: string; name: string; status: string }[] {
  return rows<{ id: string; name: string; status: string }>(
    db(),
    "SELECT id, name, status FROM organizations WHERE status='active' ORDER BY name",
  );
}

function resolveOrganization(
  department: string,
  options: MemberImportOptions,
  organizations: { id: string; name: string }[],
): { org: { id: string; name: string } } | { error: string } {
  const value = department.trim();
  if (!value) {
    if (!options.defaultOrgId) return { error: "缺少部门（或在导入时选择默认组织）" };
    const fallback = organizations.find((org) => org.id === options.defaultOrgId);
    return fallback ? { org: fallback } : { error: "默认组织不存在或已解散" };
  }
  const mapped = options.mapping?.[value];
  if (mapped) {
    const target = organizations.find((org) => org.id === mapped);
    return target ? { org: target } : { error: `手动映射的组织不存在或已解散：${value}` };
  }
  const exact = organizations.filter((org) => org.name === value);
  if (exact.length === 1) return { org: exact[0]! };
  // 「销售一部」对应「户外销售一部」：只接受唯一后缀匹配，多义时要求手动映射
  const suffixed = organizations.filter((org) => org.name.endsWith(value));
  if (suffixed.length === 1) return { org: suffixed[0]! };
  if (suffixed.length > 1) {
    return { error: `部门「${value}」匹配到多个组织（${suffixed.map((org) => org.name).join("、")}），请手动选择` };
  }
  return { error: `部门「${value}」没有匹配到组织` };
}

/* ------------------------------------------------------------------ 校验 */

function analyze(
  buffer: Buffer,
  filename: string,
  options: MemberImportOptions,
): { preview: MemberImportPreview; creatable: MemberImportRow[] } | { error: string } {
  if (buffer.length === 0) return { error: "文件是空的" };
  if (buffer.length > MAX_BYTES) return { error: "文件不能超过 5MB" };

  const { sheetName, table } = readTable(buffer, filename);
  if (table.length === 0) return { error: "没有读取到任何行，请确认文件内容" };

  let headerRow = -1;
  let header: string[] = [];
  const limit = Math.min(table.length, MAX_HEADER_SCAN_ROWS);
  for (let index = 0; index < limit; index += 1) {
    const candidate = (table[index] ?? []).map((cell) => normalizeHeader(cell));
    if (columnOf(candidate, HEADER_ALIASES.name) >= 0 && columnOf(candidate, HEADER_ALIASES.email) >= 0) {
      headerRow = index;
      header = table[index] ?? [];
      break;
    }
  }
  if (headerRow < 0) {
    return { error: "没有找到表头：文件需要包含「姓名」和「邮箱」两列（可参考导入模板）" };
  }

  const columns = {
    name: columnOf(header, HEADER_ALIASES.name),
    email: columnOf(header, HEADER_ALIASES.email),
    department: columnOf(header, HEADER_ALIASES.department),
    role: columnOf(header, HEADER_ALIASES.role),
    title: columnOf(header, HEADER_ALIASES.title),
  };
  const organizations = activeOrganizations();

  const records: { row: number; cells: string[] }[] = [];
  for (let index = headerRow + 1; index < table.length; index += 1) {
    const cells = table[index] ?? [];
    if (cells.every((cell) => cell === "")) continue;
    records.push({ row: index + 1, cells });
  }
  if (records.length === 0) return { error: "表头下面没有数据行" };
  if (records.length > MAX_ROWS) return { error: `一次最多导入 ${MAX_ROWS} 行，当前 ${records.length} 行` };

  const preview: MemberImportPreview = {
    sheetName,
    headerRow: headerRow + 1,
    totalRows: records.length,
    validRows: 0,
    existingRows: 0,
    invalidRows: 0,
    missingColumns: [],
    errors: [],
    unmatchedDepartments: [],
    organizations: organizations.map((org) => ({ id: org.id, name: org.name })),
    rows: [],
  };
  if (columns.department < 0 && !options.defaultOrgId) {
    preview.missingColumns.push("部门");
    preview.errors.push("缺少「部门」列：也可以在导入时选择一个默认组织");
  }

  const creatable: MemberImportRow[] = [];
  const seenUsernames = new Set<string>();
  const seenEmails = new Set<string>();
  const unmatched = new Set<string>();

  for (const record of records) {
    const cell = (index: number): string => (index >= 0 ? (record.cells[index] ?? "") : "");
    const name = cell(columns.name);
    const email = cell(columns.email).toLowerCase();
    const department = cell(columns.department);
    const reasons: string[] = [];

    let username = email ? usernameFromEmail(email) : "";
    if (!name) reasons.push("缺少姓名");
    if (!email) reasons.push("缺少邮箱");
    else if (!EMAIL_PATTERN.test(email)) reasons.push("邮箱格式不正确");
    else if (!USERNAME_PATTERN.test(username)) reasons.push("无法从邮箱生成合法用户名（需 3-32 位字母、数字、下划线或短横线）");

    const role = parseRole(cell(columns.role), cell(columns.title));
    if ("error" in role) reasons.push(role.error);

    const orgResult = resolveOrganization(department, options, preview.organizations);
    if ("error" in orgResult) {
      reasons.push(orgResult.error);
      if (department.trim()) unmatched.add(department.trim());
    }

    let action: MemberImportRow["action"] = reasons.length ? "error" : "create";
    if (action === "create") {
      const emailKey = email.toLowerCase();
      const usernameKey = username.toLowerCase();
      if (seenUsernames.has(usernameKey)) reasons.push("文件内用户名重复");
      else if (seenEmails.has(emailKey)) reasons.push("文件内邮箱重复");
      if (reasons.length) {
        action = "error";
      } else {
        const taken = one<{ id: string }>(db(), "SELECT id FROM users WHERE lower(username)=? OR lower(email)=?", usernameKey, emailKey);
        if (taken) {
          action = "exists";
          reasons.push("账号已存在，将跳过");
        } else {
          seenUsernames.add(usernameKey);
          seenEmails.add(emailKey);
        }
      }
    }

    const row: MemberImportRow = {
      row: record.row,
      name,
      email,
      username,
      department,
      role: "role" in role ? role.role : "member",
      orgId: "org" in orgResult ? orgResult.org.id : null,
      orgName: "org" in orgResult ? orgResult.org.name : null,
      action,
      reasons,
    };
    preview.rows.push(row);
    if (action === "create") creatable.push(row);
    else if (action === "exists") preview.existingRows += 1;
    else preview.invalidRows += 1;
  }

  preview.validRows = creatable.length;
  preview.unmatchedDepartments = [...unmatched].toSorted((left, right) => left.localeCompare(right, "zh-CN"));
  return { preview, creatable };
}

/* ------------------------------------------------------------------ 对外入口 */

export function previewMemberImport(
  buffer: Buffer,
  filename: string,
  options: MemberImportOptions,
): MemberImportOutcome<MemberImportPreview> {
  const result = analyze(buffer, filename, options);
  if ("error" in result) return { ok: false, code: "VALIDATION_ERROR", message: result.error, status: 400 };
  return { ok: true, data: result.preview };
}

export async function importMembers(
  buffer: Buffer,
  filename: string,
  options: MemberImportOptions & { password: string },
): Promise<MemberImportOutcome<MemberImportResult>> {
  const invalidPassword = validatePassword(options.password);
  if (invalidPassword) return { ok: false, code: "VALIDATION_ERROR", message: invalidPassword, status: 400 };

  const result = analyze(buffer, filename, options);
  if ("error" in result) return { ok: false, code: "VALIDATION_ERROR", message: result.error, status: 400 };
  const { preview, creatable } = result;

  const hashes = new Map<number, string>();
  for (const row of creatable) hashes.set(row.row, await hashPassword(options.password));

  const accounts: MemberImportResult["accounts"] = [];
  const failures: MemberImportResult["failures"] = preview.rows
    .filter((row) => row.action === "error")
    .map((row) => ({ row: row.row, reasons: row.reasons }));
  let created = 0;
  let skipped = preview.existingRows;

  const database = db();
  database.exec("BEGIN IMMEDIATE");
  try {
    const stamp = now();
    for (const row of creatable) {
      const dup = one<{ id: string }>(
        database,
        "SELECT id FROM users WHERE lower(username)=? OR lower(email)=?",
        row.username.toLowerCase(),
        row.email.toLowerCase(),
      );
      if (dup) {
        skipped += 1;
        continue;
      }
      const userId = randomUUID();
      run(
        database,
        `INSERT INTO users(id,username,email,name,role,org_id,password_hash,must_change_password,is_active,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,1,1,?,?)`,
        userId,
        row.username,
        row.email,
        row.name,
        row.role,
        row.orgId,
        hashes.get(row.row) ?? "",
        stamp,
        stamp,
      );
      if (row.orgId) upsertMembership(userId, row.orgId, row.role, null);
      created += 1;
      accounts.push({ row: row.row, username: row.username, name: row.name, orgName: row.orgName ?? "" });
    }
    database.exec("COMMIT");
  } catch {
    database.exec("ROLLBACK");
    return { ok: false, code: "INTERNAL", message: "导入失败，已全部回滚，请稍后重试", status: 500 };
  }

  return {
    ok: true,
    data: { created, skipped, failed: failures.length, accounts, failures },
  };
}
