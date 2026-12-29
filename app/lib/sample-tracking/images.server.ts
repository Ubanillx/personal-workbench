import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { appConfig } from "../context.server";
import { db, now, one, run } from "../db.server";
import { isLeadershipUser } from "../order-tracking/access.server";
import { canEditSample, sampleFail, sampleOk, sampleVisibilityClause, type SampleResult } from "./store.server";
import type { User } from "../db.server";

export const MAX_SAMPLE_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

function imageExtension(name: string): string | null {
  const match = /\.([a-z0-9]+)$/iu.exec(name.trim());
  const ext = match?.[1]?.toLowerCase() ?? "";
  return ext in IMAGE_MIME ? ext : null;
}

/** 上传图片与周报上传目录并列，落在 <uploads 根>/samples/<sampleId>/<uuid>.<ext> */
function sampleImagesRoot(): string {
  return path.join(path.dirname(appConfig().uploadsDir), "samples");
}

function safeSegment(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/u.test(value);
}

function editableSample(user: User, sampleId: string): SampleResult<{ orgId: string }> {
  if (isLeadershipUser(user)) return sampleFail("FORBIDDEN", "领导组只读，不能修改样品资料", 403);
  const scope = sampleVisibilityClause(user);
  const row = one<{ orgId: string }>(
    db(),
    `SELECT s.org_id AS orgId FROM sample_products s WHERE s.id=? AND ${scope.clause}`,
    sampleId,
    ...scope.params,
  );
  if (!row) return sampleFail("NOT_FOUND", "未找到该样品", 404);
  if (!canEditSample(user, String(row.orgId))) return sampleFail("FORBIDDEN", "只有产品部本组织成员可以修改样品资料", 403);
  return sampleOk({ orgId: String(row.orgId) });
}

export async function uploadSampleImage(
  user: User,
  sampleId: string | null,
  file: { name: string; type: string; buffer: Buffer },
): Promise<SampleResult<{ url: string; filename: string; size: number }>> {
  if (sampleId) {
    const permission = editableSample(user, sampleId);
    if (!permission.ok) return permission;
  } else {
    // 新建样品时还没有 sampleId：先落到 pending 草稿目录，创建保存时再把 URL 写入样品
    if (isLeadershipUser(user)) return sampleFail("FORBIDDEN", "领导组只读，不能新建样品", 403);
    if (user.role !== "admin" && !user.orgId) return sampleFail("FORBIDDEN", "你还没有加入组织，无法新建样品", 403);
  }
  if (!file.buffer.length) return sampleFail("VALIDATION_ERROR", "图片内容为空", 400);
  if (file.buffer.length > MAX_SAMPLE_IMAGE_BYTES) {
    return sampleFail("VALIDATION_ERROR", "图片不能超过 10MB", 400);
  }
  const ext = imageExtension(file.name);
  if (!ext || (file.type && !file.type.startsWith("image/"))) {
    return sampleFail("VALIDATION_ERROR", "仅支持 JPG / PNG / WebP / GIF 图片", 400);
  }
  const filename = `${randomUUID()}.${ext}`;
  const folder = sampleId || "pending";
  const directory = path.join(sampleImagesRoot(), folder);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, filename), file.buffer);
  return sampleOk({
    url: `/api/samples/image/${folder}/${filename}`,
    filename,
    size: file.buffer.length,
  });
}

/** 新建样品保存后，把 pending 草稿图片移入该样品目录并回写 URL；非草稿或文件不存在时保持原样 */
export async function adoptPendingSampleImage(sampleId: string, imageUrl: string): Promise<string | null> {
  const match = /^\/api\/samples\/image\/pending\/([A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp|gif))$/iu.exec(imageUrl.trim());
  const filename = match?.[1];
  if (!filename || !safeSegment(sampleId)) return null;
  try {
    const source = path.join(sampleImagesRoot(), "pending", filename);
    await fs.access(source);
    const directory = path.join(sampleImagesRoot(), sampleId);
    await fs.mkdir(directory, { recursive: true });
    await fs.rename(source, path.join(directory, filename));
    const url = `/api/samples/image/${sampleId}/${filename}`;
    run(db(), "UPDATE sample_products SET image_url=?, updated_at=? WHERE id=?", url, now(), sampleId);
    return url;
  } catch {
    return null;
  }
}

export function locateSampleImage(user: User, sampleId: string, filename: string): SampleResult<{ filePath: string; contentType: string }> {
  if (!safeSegment(sampleId) || !/^[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp|gif)$/iu.test(filename)) {
    return sampleFail("NOT_FOUND", "未找到该图片", 404);
  }
  const ext = imageExtension(filename);
  if (!ext) return sampleFail("NOT_FOUND", "未找到该图片", 404);
  if (sampleId === "pending") {
    return sampleOk({
      filePath: path.join(sampleImagesRoot(), "pending", filename),
      contentType: IMAGE_MIME[ext]!,
    });
  }
  const scope = sampleVisibilityClause(user);
  const sample = one<{ id: string }>(
    db(),
    `SELECT s.id AS id FROM sample_products s WHERE s.id=? AND ${scope.clause}`,
    sampleId,
    ...scope.params,
  );
  if (!sample) return sampleFail("NOT_FOUND", "未找到该图片", 404);
  return sampleOk({
    filePath: path.join(sampleImagesRoot(), sampleId, filename),
    contentType: IMAGE_MIME[ext]!,
  });
}
