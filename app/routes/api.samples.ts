import { appConfig } from "../lib/context.server";
import { ok } from "../lib/http.server";
import { listSamples, type SampleFilters } from "../lib/sample-tracking/store.server";
import { requireAuth } from "../lib/session.server";

/** GET /api/samples —— 当前账号可见的样品与节点 */
export async function loader({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  const params = new URL(request.url).searchParams;
  const filters: SampleFilters = {
    dimension: params.get("dimension") || undefined,
    ...(params.get("q") ? { q: params.get("q")! } : {}),
    ...(params.get("orgId") ? { orgId: params.get("orgId")! } : {}),
  };
  return ok({ samples: listSamples(auth.user, filters) });
}
