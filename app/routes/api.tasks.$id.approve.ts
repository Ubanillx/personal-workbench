import { appConfig } from "../lib/context.server";
import { fail, ok } from "../lib/http.server";
import { requireAuth } from "../lib/session.server";
import { approveTask } from "../lib/task-service.server";

export async function action({ request, params }: { request: Request; params: { id?: string } }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const result = approveTask(auth.user, String(params.id), String(body.note ?? "验收通过"));
  return result.ok ? ok(result.data, result.status) : fail(result.code, result.message, result.status);
}
