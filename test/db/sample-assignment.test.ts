import assert from "node:assert/strict";
import { test } from "node:test";
import { Workbook } from "exceljs";
import { createFixture, IDS, removeFixture } from "../../tools/contract/fixture";
import { db, one, toUser, USER_SELECT } from "../../app/lib/db.server";
import { pagingOf } from "../../app/lib/paging";
import { manageSampleDimension, moveSample, sampleDimensions } from "../../app/lib/sample-tracking/dimensions.server";
import { sampleTrackingTemplateWorkbook, exportSamplesWorkbook } from "../../app/lib/sample-tracking/export.server";
import { importSampleWorkbook } from "../../app/lib/sample-tracking/import.server";
import {
  actionableSampleNodes,
  getSample,
  listSamples,
  reassignSample,
  samplesPage,
  updateSampleNode,
} from "../../app/lib/sample-tracking/store.server";

test("样品导入、经理转交产品员、助理接手与个人维度隔离", async () => {
  const fixture = createFixture();
  const previous = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = fixture.databasePath;
  const database = db();
  try {
    assert.equal(database.prepare("PRAGMA database_list").get()?.file, fixture.databasePath);
    const user = (id: string) => toUser(one(database, `${USER_SELECT} WHERE u.id=?`, id)!);
    const manager = user(IDS.userManagerA);
    const product = user(IDS.userMemberA);
    const assistant = user(IDS.userMemberA2);
    const other = user(IDS.userMemberB);
    database.prepare("UPDATE organization_memberships SET is_product=1 WHERE user_id=? AND org_id=?").run(product.id, manager.orgId);
    const book = new Workbook();
    const template = await sampleTrackingTemplateWorkbook();
    await book.xlsx.load(Uint8Array.from(template.buffer).buffer);
    const sheet = book.worksheets[0]!;
    for (let i = 0; i < 24; i++) sheet.addRow(["开发样", "", "", `TEST-${100 + i}`, "工厂"]);
    const buffer = Buffer.from(await book.xlsx.writeBuffer());
    const upload = () => importSampleWorkbook(manager, buffer, "samples.xlsx", "");
    assert.ok(upload().ok);
    const all = listSamples(manager);
    assert.equal(all.length, 24);
    const sample = all[23]!;
    assert.equal(sample.trackerId, manager.id);
    assert.ok(updateSampleNode(manager, sample.id, "sample_arrived", { action: "complete" }).ok);
    assert.equal(reassignSample(manager, sample.id, manager.id, other.id).ok, false);
    assert.ok(reassignSample(manager, sample.id, manager.id, product.id).ok);
    assert.equal(reassignSample(manager, sample.id, manager.id, assistant.id).ok, false);
    assert.equal(reassignSample(product, sample.id, product.id, assistant.id).ok, false);
    assert.equal(getSample(assistant, sample.id), null);
    database.prepare("INSERT INTO work_visibility(org_id,viewer_id,subject_id) VALUES(?,?,?)").run(manager.orgId, product.id, assistant.id);
    assert.ok(reassignSample(product, sample.id, product.id, assistant.id).ok);
    assert.equal(reassignSample(assistant, sample.id, assistant.id, product.id).ok, false);
    const repeated = upload();
    assert.ok(repeated.ok && "updatedSamples" in repeated.data && repeated.data.updatedSamples === 24);
    const detail = getSample(assistant, sample.id)!;
    assert.equal(detail.sample.createdBy, manager.id);
    assert.equal(detail.sample.trackerId, assistant.id);
    assert.equal(detail.sample.doneNodeCount, 1);
    assert.equal(detail.events.filter((event) => event.action === "reassign").length, 2);
    assert.equal(actionableSampleNodes(assistant)[0]?.sampleId, sample.id);
    assert.equal(listSamples(product).length, 1);
    assert.equal(listSamples(assistant).length, 1);
    assert.equal(listSamples(other).length, 0);

    manageSampleDimension(manager, "dimension-create", "", "优先");
    const dimension = sampleDimensions(manager)[0]!.id;
    assert.ok(moveSample(manager, sample.id, dimension).ok);
    assert.equal(moveSample(assistant, sample.id, dimension).ok, false);
    assert.equal(listSamples(assistant)[0]?.dimensionId, "unclassified");
    const paging = pagingOf(new URLSearchParams(), 20);
    assert.equal(samplesPage(manager, {}, paging, true).rows.length, 24);
    assert.equal(samplesPage(manager, { dimension }, paging).rows[0]?.id, sample.id);
    assert.equal((await exportSamplesWorkbook(manager, { dimension })).count, 1);
    manageSampleDimension(manager, "dimension-update", dimension, "本周");
    assert.equal(sampleDimensions(manager)[0]?.name, "本周");
    manageSampleDimension(manager, "dimension-delete", dimension, "");
    assert.equal(listSamples(manager, { dimension: "unclassified" }).length, 24);
    database.prepare("DELETE FROM work_visibility WHERE viewer_id=?").run(product.id);
    assert.equal(getSample(product, sample.id), null);
    assert.equal(moveSample(product, sample.id, "unclassified").ok, false);
    assert.ok(reassignSample(manager, sample.id, assistant.id, manager.id).ok);
    assert.equal(getSample(assistant, sample.id), null);
  } finally {
    database.close();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    removeFixture(fixture);
  }
});
