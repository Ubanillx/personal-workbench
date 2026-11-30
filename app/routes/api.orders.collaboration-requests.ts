import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { readPayload } from "../lib/form.server";
import { decideCollaborationRequest, listCollaborationRequests } from "../lib/order-tracking/collaboration-requests.server";
import { requireAuth } from "../lib/session.server";

/** GET /api/orders/collaboration-requests —— 与我相关的协作申请 */
export async function loader({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  return ok(listCollaborationRequests(auth.user));
}

/** POST /api/orders/collaboration-requests —— { requestId, approve, note } 订单所属管理者审批 */
export async function action({ request }: { request: Request }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  const payload = await readPayload(request);
  const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
  if (!requestId) return fail("VALIDATION_ERROR", "缺少申请编号", 400);
  const result = decideCollaborationRequest(auth.user, requestId, Boolean(payload.approve), String(payload.note ?? ""));
  if (!result.ok) return fail(result.status === 403 ? "FORBIDDEN" : "VALIDATION_ERROR", result.message, result.status);
  return ok(null);
}
