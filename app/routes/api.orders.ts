import { appConfig } from "../lib/context.server";
import { ok } from "../lib/http.server";
import { listOrders, orderFacets, ordersPage, type OrderFilters } from "../lib/order-tracking/store.server";
import { pagingOf } from "../lib/paging";
import { requireAuth } from "../lib/session.server";

/** GET /api/orders —— 当前账号可见的订单与节点（与 /orders 页面共用同一份服务）；可选用 ?page=&size= 分页 */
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
  // 显式带 page/size 时才分页：不传仍返回全量，保持既有调用方行为不变
  if (params.has("page") || params.has("size")) {
    const page = ordersPage(auth.user, filters, pagingOf(params, 20));
    return ok({ orders: page.rows, facets: orderFacets(auth.user), total: page.total, page: page.page, size: page.size });
  }
  return ok({ orders: listOrders(auth.user, filters), facets: orderFacets(auth.user) });
}
