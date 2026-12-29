import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { MAX_SAMPLE_IMAGE_BYTES, uploadSampleImage } from "../lib/sample-tracking/images.server";
import { requireAuth } from "../lib/session.server";

/** POST /api/samples/image —— 上传样品产品图片（multipart：sampleId + file），仅样品可维护成员可用 */
export async function action({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", "不支持该请求方法", 405);

  const form = await request.formData().catch(() => null);
  if (!form) return fail("VALIDATION_ERROR", "请上传图片文件", 400);
  const file = form.get("file");
  if (!(file instanceof File)) return fail("VALIDATION_ERROR", "请上传图片文件", 400);
  if (file.size > MAX_SAMPLE_IMAGE_BYTES) return fail("VALIDATION_ERROR", "图片不能超过 10MB", 400);
  const sampleId = String(form.get("sampleId") ?? "").trim();
  const buffer = Buffer.from(await file.arrayBuffer());
  const result = await uploadSampleImage(auth.user, sampleId || null, { name: file.name, type: file.type, buffer });
  return result.ok ? ok(result.data) : fail(result.code, result.message, result.status);
}
