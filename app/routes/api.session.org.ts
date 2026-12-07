import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { requireAuth, switchSessionOrg } from "../lib/session.server";

/**
 * POST /api/session/org —— 切换当前组织（只影响当前会话）。
 * body: { orgId: string | null }；普通用户必须是该组织的有效成员，管理员暂只接受 null（全部组织）。
 */
export async function action({ request }: { request: Request }): Promise<Response> {
  if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", "只支持 POST", 405);
  const cookieName = appConfig().sessionCookieName;
  const auth = requireAuth(request, cookieName);
  if (!auth.ok) return auth.response;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const result = switchSessionOrg(auth.user, request, cookieName, body.orgId);
  return result.ok ? ok(result.data) : result.response;
}
