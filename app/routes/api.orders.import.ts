import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { importOrderTracking, previewOrderImport } from "../lib/order-tracking/import.server";
import { requireAuth } from "../lib/session.server";

const MAX_BYTES = 20 * 1024 * 1024;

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

  const outcome = confirm ? importOrderTracking(auth.user, buffer, file.name, orgId) : previewOrderImport(auth.user, buffer, orgId);
  if (!outcome.ok) return fail(outcome.code, outcome.message, outcome.status);
  return ok(outcome.data);
}
