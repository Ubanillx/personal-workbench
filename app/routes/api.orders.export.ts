import { appConfig } from "../lib/context.server";
import { fail, withSecurityHeaders } from "../lib/http.server";
import { exportOrdersWorkbook } from "../lib/order-tracking/export.server";
import type { OrderFilters } from "../lib/order-tracking/store.server";
import { requireAuth } from "../lib/session.server";

/** GET /api/orders/export —— 按当前筛选导出与源表同构的 xlsx；可见范围与列表一致 */
export async function loader({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  const params = new URL(request.url).searchParams;
  const filters: OrderFilters = {
    ...(params.get("q") ? { q: params.get("q")! } : {}),
    ...(params.get("customer") ? { customer: params.get("customer")! } : {}),
    ...(params.get("factory") ? { factory: params.get("factory")! } : {}),
    ...(params.get("salespersonId") ? { salespersonId: params.get("salespersonId")! } : {}),
    ...(params.get("trackerId") ? { trackerId: params.get("trackerId")! } : {}),
    ...(params.get("orgId") ? { orgId: params.get("orgId")! } : {}),
    ...(params.get("month") ? { month: params.get("month")! } : {}),
  };
  try {
    const { buffer, filename, count } = await exportOrdersWorkbook(auth.user, filters);
    if (!count) return fail("VALIDATION_ERROR", "当前筛选下没有可导出的订单", 400);
    return withSecurityHeaders(
      new Response(buffer as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "content-disposition": `attachment; filename="orders-tracking.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "cache-control": "no-store",
        },
      }),
    );
  } catch {
    return fail("INTERNAL", "导出失败，请稍后重试", 500);
  }
}
