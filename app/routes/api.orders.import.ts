import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { importOrderTracking, previewOrderImport, type ManualSampleLink } from "../lib/order-tracking/import.server";
import { requireAuth } from "../lib/session.server";

const MAX_BYTES = 20 * 1024 * 1024;

function parseSampleLinks(raw: string): Map<number, ManualSampleLink> | null {
  if (!raw.trim()) return new Map();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const links = new Map<number, ManualSampleLink>();
    for (const item of parsed) {
      if (!item || typeof item !== "object") return null;
      const record = item as Record<string, unknown>;
      const row = Number(record.row);
      const sampleId = typeof record.sampleId === "string" ? record.sampleId.trim() : "";
      if (!Number.isInteger(row) || row < 1 || !sampleId) return null;
      links.set(row, { sampleId, replaceItemNo: record.replaceItemNo === true });
    }
    return links;
  } catch {
    return null;
  }
}

/**
 * POST /api/orders/import —— 亿星《跟单跟进表》导入（multipart：file + 可选 orgId + confirm）。
 * 不带 confirm=1 时只解析并返回预检结果（成功/失败行、原因）；确认后才按批写入。
 * 支持 .xls（BIFF8）与 .xlsx。
 */
export async function action({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", "不支持该请求方法", 405);

  const form = await request.formData().catch(() => null);
  if (!form) return fail("VALIDATION_ERROR", "请上传跟单表文件", 400);
  const file = form.get("file");
  if (!(file instanceof File)) return fail("VALIDATION_ERROR", "请上传跟单表文件", 400);
  if (!/\.(xlsx|xls)$/iu.test(file.name)) return fail("VALIDATION_ERROR", "跟单表仅支持 .xls / .xlsx", 400);
  if (file.size > MAX_BYTES) return fail("VALIDATION_ERROR", "文件不能超过 20MB", 400);

  const buffer = Buffer.from(await file.arrayBuffer());
  const orgId = String(form.get("orgId") ?? "");
  const confirm = String(form.get("confirm") ?? "") === "1";
  const sampleLinks = parseSampleLinks(String(form.get("sampleLinks") ?? ""));
  if (!sampleLinks) return fail("VALIDATION_ERROR", "样品选择参数格式不正确", 400);

  const outcome = confirm
    ? importOrderTracking(auth.user, buffer, file.name, orgId, sampleLinks)
    : previewOrderImport(auth.user, buffer, orgId);
  if (!outcome.ok) return fail(outcome.code, outcome.message, outcome.status);
  return ok(outcome.data);
}
