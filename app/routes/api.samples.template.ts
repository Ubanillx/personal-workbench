import { appConfig } from "../lib/context.server";
import { fail, withSecurityHeaders } from "../lib/http.server";
import { sampleTrackingTemplateWorkbook } from "../lib/sample-tracking/export.server";
import { requireAuth } from "../lib/session.server";

/** GET /api/samples/template —— 下载产品部《样品跟进流程》空白模板（含填写说明） */
export async function loader({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  try {
    const { buffer, filename } = await sampleTrackingTemplateWorkbook();
    return withSecurityHeaders(
      new Response(buffer as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "content-disposition": `attachment; filename="sample-tracking-template.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "cache-control": "no-store",
        },
      }),
    );
  } catch {
    return fail("INTERNAL", "模板生成失败，请稍后重试", 500);
  }
}
