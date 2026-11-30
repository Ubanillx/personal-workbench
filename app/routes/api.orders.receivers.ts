import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { readPayload } from "../lib/form.server";
import { organizationKind } from "../lib/order-tracking/access.server";
import { listOrgReceivers, setReceiver } from "../lib/order-tracking/receivers.server";
import { requireAuth } from "../lib/session.server";

/** GET /api/orders/receivers —— 本部门协作接收人名单（管理者） */
export async function loader({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  const user = auth.user;
  const requestedOrg = new URL(request.url).searchParams.get("orgId") ?? "";
  const orgId = user.role === "admin" ? requestedOrg : (user.orgId ?? "");
  if (!orgId) return fail("VALIDATION_ERROR", "缺少组织", 400);
  if (user.role !== "admin" && user.role !== "manager") return fail("FORBIDDEN", "只有部门管理者可以维护接收人名单", 403);
  if (organizationKind(orgId) === "leadership") return fail("VALIDATION_ERROR", "领导组不能作为协作接收方", 400);
  return ok({ orgId, members: listOrgReceivers(orgId) });
}

/** POST /api/orders/receivers —— { userId, active } 增删本部门接收人 */
export async function action({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  const payload = await readPayload(request);
  const orgId = auth.user.role === "admin" ? String(payload.orgId ?? "") : (auth.user.orgId ?? "");
  const userId = typeof payload.userId === "string" ? payload.userId : "";
  if (!userId) return fail("VALIDATION_ERROR", "缺少成员", 400);
  const result = setReceiver(auth.user, orgId, userId, Boolean(payload.active));
  if (!result.ok) return fail(result.status === 403 ? "FORBIDDEN" : "VALIDATION_ERROR", result.message, result.status);
  return ok(null);
}
