import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { createFixture, removeFixture } from "../../tools/contract/fixture";
import { db, type User } from "../../app/lib/db.server";
import { createSample, listSamples, samplesPage } from "../../app/lib/sample-tracking/store.server";
import { pagingOf } from "../../app/lib/paging";

test("样品分页只返回当前页摘要，保留筛选、总数、进度和全量导出数据", () => {
  const fixture = createFixture();
  const previousDatabase = process.env.DATABASE_PATH;
  const previousUploads = process.env.UPLOADS_DIR;
  process.env.DATABASE_PATH = fixture.databasePath;
  process.env.UPLOADS_DIR = fixture.uploadsDir;
  const database = db();
  try {
    const main = database.prepare("PRAGMA database_list").get();
    assert.equal(resolve(String(main?.file)), resolve(fixture.databasePath));
    const user: User = {
      id: "user-admin",
      username: "admin",
      email: "admin@local.invalid",
      name: "管理员",
      role: "admin",
      orgId: null,
      orgName: null,
      isActive: true,
      mustChangePassword: false,
    };
    for (let index = 1; index <= 43; index++) {
      const result = createSample(user, { orgId: "org-alpha", itemNo: `BENCH-${String(index).padStart(4, "0")}` });
      assert.ok(result.ok);
    }
    const read = (page: number, query = "BENCH-") =>
      samplesPage(user, { q: query }, pagingOf(new URLSearchParams({ page: String(page) }), 20));
    const all = listSamples(user, { q: "BENCH-" });
    assert.equal(all.length, 43);
    const second = read(2);
    assert.equal(second.total, 43);
    assert.equal(second.rows.length, 20);
    assert.deepEqual(
      second.rows.map((item) => item.id),
      all.slice(20, 40).map((item) => item.id),
    );
    for (const [index, item] of second.rows.entries()) {
      const full = all[index + 20];
      assert.ok(full);
      assert.equal(item.doneNodeCount, full.doneNodeCount);
      assert.equal(item.applicable, full.nodes.filter((node) => node.status !== "skipped").length);
      assert.equal("nodes" in item, false);
    }
    assert.equal(read(999).page, 3);
    assert.equal(read(999).rows.length, 3);
    assert.equal(read(1, "BENCH-0001").total, 1);
    assert.equal(read(1, "not-present").total, 0);
  } finally {
    database.close();
    if (previousDatabase === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabase;
    if (previousUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = previousUploads;
    removeFixture(fixture);
  }
});
