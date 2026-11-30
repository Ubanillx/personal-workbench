import { appConfig } from "../lib/context.server";
import { ok } from "../lib/http.server";
import { listOrders, orderFacets, type OrderFilters } from "../lib/order-tracking/store.server";
import { requireAuth } from "../lib/session.server";

/** GET /api/orders —— 当前账号可见的订单与节点（与 /orders 页面共用同一份服务） */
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
  return ok({ orders: listOrders(auth.user, filters), facets: orderFacets(auth.user) });
}
