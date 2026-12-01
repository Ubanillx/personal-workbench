import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { importMembers, previewMemberImport, type MemberImportOptions } from "../lib/member-import.server";
import { requireAdmin } from "../lib/session.server";

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * POST /api/members/import —— 管理员批量导入成员（multipart：file + password + 可选 orgId / mapping / confirm）。
 * 不带 `confirm=1` 时只解析并返回预检结果（逐行可导入 / 已存在 / 原因）；确认后按批创建账号。
 * 支持 .xlsx 与 .csv（UTF-8 / GBK）。设计见 docs/harness/ACCOUNTS_AND_ORGS.md §27。
 */
export async function action({ request }: { request: Request }): Promise<Response> {
  const auth = requireAdmin(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", "不支持该请求方法", 405);

  const form = await request.formData().catch(() => null);
  if (!form) return fail("VALIDATION_ERROR", "请上传成员名单文件", 400);
  const file = form.get("file");
  if (!(file instanceof File)) return fail("VALIDATION_ERROR", "请上传成员名单文件", 400);
  if (!/\.(xlsx|csv)$/iu.test(file.name)) return fail("VALIDATION_ERROR", "名单仅支持 .xlsx / .csv", 400);
  if (file.size > MAX_BYTES) return fail("VALIDATION_ERROR", "文件不能超过 5MB", 400);

  const password = typeof form.get("password") === "string" ? String(form.get("password")) : "";
  const defaultOrgId = String(form.get("orgId") ?? "").trim();
  const confirm = String(form.get("confirm") ?? "") === "1";

  const mapping: Record<string, string> = {};
  const rawMapping = form.get("mapping");
  if (typeof rawMapping === "string" && rawMapping.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawMapping);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad mapping");
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string" && value) mapping[key] = value;
      }
    } catch {
      return fail("VALIDATION_ERROR", "部门映射格式不正确", 400);
    }
  }

  const options: MemberImportOptions = { mapping, ...(defaultOrgId ? { defaultOrgId } : {}) };
  const buffer = Buffer.from(await file.arrayBuffer());
  const outcome = confirm
    ? await importMembers(buffer, file.name, { ...options, password })
    : previewMemberImport(buffer, file.name, options);
  return outcome.ok ? ok(outcome.data) : fail(outcome.code, outcome.message, outcome.status);
}
