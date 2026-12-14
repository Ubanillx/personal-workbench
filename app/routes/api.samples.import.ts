import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { importSampleWorkbook, previewSampleImport } from "../lib/sample-tracking/import.server";
import { requireAuth } from "../lib/session.server";

const MAX_BYTES = 20 * 1024 * 1024;

/** POST /api/samples/import —— 产品部《样品跟进流程》导入（multipart：file + 可选 orgId + confirm） */
export async function action({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", "不支持该请求方法", 405);

  const form = await request.formData().catch(() => null);
  if (!form) return fail("VALIDATION_ERROR", "请上传样品跟进表文件", 400);
  const file = form.get("file");
  if (!(file instanceof File)) return fail("VALIDATION_ERROR", "请上传样品跟进表文件", 400);
  if (!/\.(xlsx|xls)$/iu.test(file.name)) return fail("VALIDATION_ERROR", "样品表仅支持 .xls / .xlsx", 400);
  if (file.size > MAX_BYTES) return fail("VALIDATION_ERROR", "文件不能超过 20MB", 400);

  const buffer = Buffer.from(await file.arrayBuffer());
  const orgId = String(form.get("orgId") ?? "");
  const confirm = String(form.get("confirm") ?? "") === "1";

  const outcome = confirm ? importSampleWorkbook(auth.user, buffer, file.name, orgId) : previewSampleImport(auth.user, buffer, orgId);
  if (!outcome.ok) return fail(outcome.code, outcome.message, outcome.status);
  return ok(outcome.data);
}
