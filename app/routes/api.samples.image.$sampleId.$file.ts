import fs from "node:fs/promises";
import { appConfig } from "../lib/context.server";
import { fail, withSecurityHeaders } from "../lib/http.server";
import { locateSampleImage } from "../lib/sample-tracking/images.server";
import { requireAuth } from "../lib/session.server";

/** GET /api/samples/image/:sampleId/:file —— 读取已上传的样品产品图片（需登录且有该样品可见权） */
export async function loader({ request, params }: { request: Request; params: { sampleId?: string; file?: string } }): Promise<Response> {
  const auth = requireAuth(request, appConfig().sessionCookieName);
  if (!auth.ok) return auth.response;
  const located = locateSampleImage(auth.user, String(params.sampleId ?? ""), String(params.file ?? ""));
  if (!located.ok) return fail(located.code, located.message, located.status);
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(located.data.filePath);
  } catch {
    return fail("NOT_FOUND", "未找到该图片", 404);
  }
  return withSecurityHeaders(
    new Response(buffer as unknown as BodyInit, {
      status: 200,
      headers: {
        "content-type": located.data.contentType,
        "cache-control": "private, max-age=31536000, immutable",
      },
    }),
  );
}
