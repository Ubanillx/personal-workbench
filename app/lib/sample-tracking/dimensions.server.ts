import { db, newId, now, one, rows, run, type User } from "../db.server";
import { sampleFail, sampleOk, sampleVisibilityClause, type SampleResult } from "./store.server";

export function sampleDimensions(user: User) {
  return rows<{ id: string; name: string }>(db(), "SELECT id,name FROM sample_dimensions WHERE user_id=? ORDER BY created_at,id", user.id);
}

export function manageSampleDimension(
  user: User,
  intent: "dimension-create" | "dimension-update" | "dimension-delete",
  id: string,
  input: unknown,
) {
  const dimensions = sampleDimensions(user);
  const creating = intent === "dimension-create";
  if (!creating && !dimensions.some((item) => item.id === id)) return { error: "维度不存在或已删除" };
  if (intent === "dimension-delete") {
    run(db(), "DELETE FROM sample_dimensions WHERE user_id=? AND id=?", user.id, id);
    return { ok: true, notice: "维度已删除，样品已移至未分类" };
  }
  const name = typeof input === "string" ? input.trim() : "";
  if (!name || name.length > 40) return { error: "维度名称需要 1 至 40 个字符" };
  if (name === "未分类" || name === "全部维度" || dimensions.some((item) => item.name === name && (creating || item.id !== id))) {
    return { error: "维度名称已使用，请更换名称" };
  }
  const stamp = now();
  if (creating) {
    run(
      db(),
      "INSERT INTO sample_dimensions(id,user_id,name,created_at,updated_at) VALUES(?,?,?,?,?)",
      newId(),
      user.id,
      name,
      stamp,
      stamp,
    );
  } else {
    run(db(), "UPDATE sample_dimensions SET name=?,updated_at=? WHERE user_id=? AND id=?", name, stamp, user.id, id);
  }
  return { ok: true, notice: creating ? "样品维度已创建" : "维度名称已修改" };
}

export function moveSample(user: User, sampleId: string, dimensionId: string): SampleResult<{ notice: string }> {
  const scope = sampleVisibilityClause(user);
  const database = db();
  if (!one(database, `SELECT s.id FROM sample_products s WHERE s.id=? AND ${scope.clause}`, sampleId, ...scope.params)) {
    return sampleFail("NOT_FOUND", "未找到该样品", 404);
  }
  if (dimensionId === "unclassified") {
    run(database, "DELETE FROM sample_dimension_links WHERE user_id=? AND sample_id=?", user.id, sampleId);
    return sampleOk({ notice: "已移回未分类" });
  }
  const dimension = sampleDimensions(user).find((item) => item.id === dimensionId);
  if (!dimension) return sampleFail("NOT_FOUND", "维度不存在或已删除", 404);
  run(
    database,
    `INSERT INTO sample_dimension_links(user_id,sample_id,dimension_id) VALUES(?,?,?)
    ON CONFLICT(user_id,sample_id) DO UPDATE SET dimension_id=excluded.dimension_id`,
    user.id,
    sampleId,
    dimensionId,
  );
  return sampleOk({ notice: `已移至「${dimension.name}」` });
}
