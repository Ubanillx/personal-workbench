import { appConfig } from "../lib/context.server";
import { fail, withSecurityHeaders } from "../lib/http.server";
import { exportSamplesWorkbook } from "../lib/sample-tracking/export.server";
import type { SampleFilters } from "../lib/sample-tracking/store.server";
import { requireAuth } from "../lib/session.server";

/** GET /api/samples/export —— 按当前筛选导出与源表同构的样品跟进 xlsx */
export async function loader({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  const params = new URL(request.url).searchParams;
  const filters: SampleFilters = {
    dimension: params.get("dimension") || undefined,
    ...(params.get("q") ? { q: params.get("q")! } : {}),
    ...(params.get("orgId") ? { orgId: params.get("orgId")! } : {}),
  };
  try {
    const { buffer, filename, count } = await exportSamplesWorkbook(auth.user, filters);
    if (!count) return fail("VALIDATION_ERROR", "当前筛选下没有可导出的样品", 400);
    return withSecurityHeaders(
      new Response(buffer as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "content-disposition": `attachment; filename="samples-tracking.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "cache-control": "no-store",
        },
      }),
    );
  } catch {
    return fail("INTERNAL", "导出失败，请稍后重试", 500);
  }
}
