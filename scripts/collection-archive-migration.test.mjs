import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  advanceCollectionArchiveMigration, beginCollectionArchiveMigration, collectionArchiveSize, completeCollectionArchiveMigration,
  readCollectionArchiveMigration, verifyCollectionArchiveReferences
} from "../functions/_lib/collection-archive-migration.js";
import { getCollectionArchiveDatabase } from "../functions/_lib/collection-archive-storage.js";
import { getLatestCollectionRoutesVistosSnapshot } from "../functions/_lib/collection-routes-store.js";
import { assertCollectionRoutesRefreshCapacity } from "../functions/_lib/collection-routes-refresh-capacity.js";

const modulePath = process.env.COLLECTION_ARCHIVE_MINIFLARE_PATH;
const { Miniflare, convertV4MiniflareOptions } = await import(modulePath ? pathToFileURL(modulePath).href : "miniflare");
const runtimeOptions = {
  modules: true,
  script: "export default { fetch() { return new Response('local test'); } };",
  compatibilityDate: "2026-09-26",
  d1Databases: ["SOURCE", "TARGET", "CORE", "RECOVERY"]
};
const runtime = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(runtimeOptions) : runtimeOptions);
const migrationId = "collection-archive-isolated-test";
const rowsPerSnapshot = 3399;
const ddl = await readFile(new URL("../migrations/collection-archive/0001_isolated_collection_archive.sql", import.meta.url), "utf8");
const sourceDdl = await readFile(new URL("../migrations/modular/archive/0002_remaining_archive_schema.sql", import.meta.url), "utf8");
const coreDdl = await readFile(new URL("../migrations/modular/core/0003_remaining_core_schema.sql", import.meta.url), "utf8");

async function apply(database, sql) {
  await database.batch(sql.split(";").map((statement) => statement.trim()).filter(Boolean)
    .map((statement) => database.prepare(statement)));
}

async function seedSnapshot(database, sequence) {
  const batch = `snapshot-${String(sequence).padStart(3, "0")}`;
  const created = new Date(Date.UTC(2026, 11, 6, 12, sequence * 15)).toISOString();
  await database.prepare(`
    INSERT INTO collection_import_batches (id,source_mode,api_status,row_count,created_at,metadata_json)
    VALUES (?, 'vistos-komunal-preview', 'ready', ?, ?, ?)
  `).bind(batch, rowsPerSnapshot,
    created, JSON.stringify({ sourceVerifiedAt: created, persistedRowCount: rowsPerSnapshot })).run();
  for (let offset = 0; offset < rowsPerSnapshot; offset += 400) {
    const rows = Array.from({ length: Math.min(400, rowsPerSnapshot - offset) }, (_, index) => {
      const number = offset + index + 1;
      return [`${batch}-${String(number).padStart(4, "0")}`, number,
        JSON.stringify({
          customerName: `TEST organizace ${number % 460}`,
          siteName: `TEST stanoviště ${number % 755}`,
          addressRaw: "Syntetická svozová adresa, Brno",
          wasteType: "SKO",
          containerVolume: 1100,
          frequency: "1x7",
          svozKaiserIncluded: number <= 804,
          note: sequence % 2 ? "Modelová změna pro měření přírůstku." : "Modelové údaje pro ověření dat."
        })];
    });
    await database.prepare(`
      INSERT INTO collection_import_rows (id,batch_id,row_number,summary_json,created_at)
      SELECT json_extract(value,'$[0]'), ?, json_extract(value,'$[1]'), json_extract(value,'$[2]'), ?
      FROM json_each(?)
    `).bind(batch, created, JSON.stringify(rows)).run();
  }
  return batch;
}

async function migrate(source, target, state, { copying = 811, verifying = 397 } = {}) {
  while (["copying", "verifying"].includes(state.phase)) {
    state = await advanceCollectionArchiveMigration(source, target, {
      migrationId: state.migration_id, revision: state.revision,
      limit: state.phase === "copying" ? copying : verifying
    });
  }
  return state;
}

try {
  const [source, target, core, recovery] = await Promise.all(
    ["SOURCE", "TARGET", "CORE", "RECOVERY"].map((name) => runtime.getD1Database(name)));
  await Promise.all([apply(source, sourceDdl), apply(target, ddl), apply(recovery, ddl), apply(core, coreDdl)]);
  await source.prepare("CREATE TABLE unrelated_archive_fixture (id TEXT PRIMARY KEY, payload TEXT)").run();
  await source.prepare("INSERT INTO unrelated_archive_fixture VALUES ('untouched', ?)").bind("X".repeat(262144)).run();
  for (let index = 0; index < 3; index++) await seedSnapshot(source, index);
  await source.prepare("INSERT INTO collection_route_source_batches (id) VALUES ('excel-batch')").run();
  await source.prepare(`
    INSERT INTO collection_route_source_files (id,batch_id,filename)
    SELECT printf('excel-%02d', value), 'excel-batch', printf('TEST-%02d.xlsx', value)
    FROM json_each(?)
  `).bind(JSON.stringify(Array.from({ length: 13 }, (_, index) => index + 1))).run();
  await source.prepare(`
    INSERT INTO collection_route_source_rows
      (id,batch_id,file_id,original_text,estimated_weight_tons,estimated_service_minutes)
    VALUES ('excel-row','excel-batch','excel-01',?,1.2345678901234567,9007199254740993)
  `).bind("Žluťoučký kůň\u0000TEST").run();
  await source.prepare(`
    INSERT INTO collection_route_vistos_matches (id,source_row_id,status)
    VALUES ('match-row','excel-row','matched')
  `).run();
  await core.prepare(`
    INSERT INTO collection_daily_route_runs (id,route_key,source_batch_id,route_date,vehicle_code)
    VALUES ('run','TEST','snapshot-002','2026-12-06','A')
  `).run();
  await core.prepare(`
    INSERT INTO collection_daily_route_stops (id,run_id,route_date,source_batch_id,source_row_id)
    VALUES ('stop','run','2026-12-06','snapshot-002','snapshot-002-0001')
  `).run();
  await core.prepare(`
    INSERT INTO collection_route_driver_runs (id,source_batch_id,route_key)
    VALUES ('legacy-test','excel-batch','TEST')
  `).run();
  await core.batch([
    core.prepare("INSERT INTO collection_customer_sites (id,last_import_batch_id) VALUES ('site','snapshot-002')"),
    core.prepare("INSERT INTO collection_contract_services (id,site_id,last_import_batch_id) VALUES ('service','site','snapshot-002')"),
    core.prepare("INSERT INTO collection_containers (id,site_id,service_id,last_import_batch_id) VALUES ('container','site','service','snapshot-002')"),
    core.prepare("INSERT INTO collection_data_issues (id,batch_id) VALUES ('issue','snapshot-002')")
  ]);
  const base = {
    DB_ARCHIVE: source, DB_COLLECTION_ARCHIVE: target, DB_CORE: core, DB_AUDIT: core,
    COLLECTION_ARCHIVE_MIGRATION_ID: migrationId, COLLECTION_ARCHIVE_MODE: "copying"
  };
  const isolated = { ...base, COLLECTION_ARCHIVE_MODE: "isolated" };
  const shared = { ...base, COLLECTION_ARCHIVE_MODE: "shared" };
  const sourceBytes = await collectionArchiveSize(source);
  let state = await beginCollectionArchiveMigration(source, target, migrationId);
  await assert.rejects(getCollectionArchiveDatabase(isolated).prepare("SELECT COUNT(*) AS n FROM collection_import_rows").first(),
    { code: "collection_archive_cutover_not_verified" });
  await assert.rejects(getCollectionArchiveDatabase(base).prepare("DELETE FROM collection_import_rows").run(),
    { code: "collection_archive_source_frozen" });

  await target.prepare(`
    CREATE TRIGGER reject_test_checkpoint BEFORE UPDATE ON collection_archive_migration
    BEGIN SELECT RAISE(ABORT, 'fixture_interrupt'); END
  `).run();
  await assert.rejects(advanceCollectionArchiveMigration(source, target, { migrationId, revision: state.revision }),
    /fixture_interrupt/);
  assert.equal((await target.prepare("SELECT COUNT(*) AS n FROM collection_import_batches").first()).n, 0);
  assert.equal((await readCollectionArchiveMigration(target)).revision, state.revision);
  await target.prepare("DROP TRIGGER reject_test_checkpoint").run();
  while (state.phase === "copying") {
    state = await advanceCollectionArchiveMigration(source, target, { migrationId, revision: state.revision });
  }
  await assert.rejects(advanceCollectionArchiveMigration(source, target, { migrationId, revision: state.revision - 1 }),
    { code: "collection_archive_migration_conflict" });
  await target.prepare("UPDATE collection_import_batches SET message = 'changed fixture' WHERE id = 'snapshot-000'").run();
  await assert.rejects(advanceCollectionArchiveMigration(source, target, { migrationId, revision: state.revision }),
    { code: "collection_archive_content_mismatch" });
  await target.prepare("UPDATE collection_import_batches SET message = '' WHERE id = 'snapshot-000'").run();
  state = await migrate(source, target, state);
  assert.equal(state.phase, "verified");
  await assert.rejects(getCollectionArchiveDatabase(isolated).prepare("SELECT 1").first(),
    { code: "collection_archive_cutover_not_verified" });
  await core.prepare("UPDATE collection_daily_route_stops SET source_row_id = 'missing-fixture' WHERE id = 'stop'").run();
  await assert.rejects(completeCollectionArchiveMigration(core, target, { migrationId, revision: state.revision }),
    { code: "collection_archive_core_reference_mismatch" });
  await core.prepare("UPDATE collection_daily_route_stops SET source_row_id = 'snapshot-002-0001' WHERE id = 'stop'").run();
  const completion = await completeCollectionArchiveMigration(core, target, { migrationId, revision: state.revision });
  state = completion.state;
  const manifest = JSON.parse(state.manifest_json);
  assert.deepEqual(manifest.map(({ count }) => count), [3, 10_197, 1, 13, 1, 1]);
  const { references } = completion;
  assert.equal(references.reduce((sum, ref) => sum + ref.checked, 0), 8);
  assert.ok(references.every(({ missing }) => missing === 0));
  assert.equal((await target.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name = 'unrelated_archive_fixture'").first()).n, 0);
  assert.equal((await target.prepare("SELECT CAST(estimated_service_minutes AS TEXT) AS exact FROM collection_route_source_rows").first()).exact,
    "9007199254740993");
  const targetBytes = await collectionArchiveSize(target);

  const capacityEnv = { ...isolated, DB_ARCHIVE: {
    prepare(sql) {
      return { async all() { return { ...await source.prepare(sql).all(), meta: { size_after: 7_329_804_288 } }; } };
    }
  } };
  await assertCollectionRoutesRefreshCapacity(capacityEnv, { rows: rowsPerSnapshot, bytes: 1_000_000 });
  await assert.rejects(assertCollectionRoutesRefreshCapacity({ ...capacityEnv, COLLECTION_ARCHIVE_MODE: "shared" },
    { rows: rowsPerSnapshot, bytes: 1_000_000 }), { code: "collection_routes_refresh_target_full" });
  assert.equal((await getLatestCollectionRoutesVistosSnapshot(isolated, { limit: 3 })).batch.id, "snapshot-002");
  // A read-only cutover followed by return to shared observes the same snapshot.
  assert.equal((await getLatestCollectionRoutesVistosSnapshot(shared, { limit: 3 })).batch.id, "snapshot-002");
  assert.equal((await readCollectionArchiveMigration(target)).first_write_at, null);

  const writer = getCollectionArchiveDatabase(isolated);
  await writer.prepare(`
    UPDATE collection_import_batches SET metadata_json = json_set(metadata_json, '$.sourceVerifiedAt', ?)
    WHERE id = 'snapshot-002'
  `).bind("2026-12-07T12:00:00.000Z").run();
  const unchangedBytes = await collectionArchiveSize(target);
  await seedSnapshot(writer, 3);
  const changedBytes = await collectionArchiveSize(target);
  await assert.rejects(getCollectionArchiveDatabase(shared).prepare("SELECT 1").first(),
    { code: "collection_archive_rollback_requires_reconciliation" });
  assert.equal((await getLatestCollectionRoutesVistosSnapshot(isolated, { limit: 3 })).batch.id, "snapshot-003");
  assert.equal((await source.prepare("SELECT COUNT(*) AS n FROM collection_import_batches").first()).n, 3);

  const rescueId = "collection-archive-reconciliation-test";
  const copied = await migrate(target, recovery, await beginCollectionArchiveMigration(target, recovery, rescueId));
  const { state: recovered } = await completeCollectionArchiveMigration(core, recovery, {
    migrationId: rescueId, revision: copied.revision
  });
  assert.equal((await getLatestCollectionRoutesVistosSnapshot({
    ...isolated, DB_COLLECTION_ARCHIVE: recovery, COLLECTION_ARCHIVE_MIGRATION_ID: rescueId
  }, { limit: 3 })).batch.id, "snapshot-003");
  assert.equal(JSON.parse(recovered.manifest_json)[1].count, 13_596);
  assert.ok((await verifyCollectionArchiveReferences(core, recovery)).every(({ missing }) => missing === 0));
  console.log(JSON.stringify({
    sourceBytes, targetBytes, unchangedBytes, changedBytes,
    changedSnapshotGrowthBytes: changedBytes - unchangedBytes,
    recoveryBytes: await collectionArchiveSize(recovery), manifest, references,
    rollbackBeforeWrites: "passed", staleRollbackBlocked: true, recoveryPreservedNewSnapshot: true
  }, null, 2));
} finally {
  await runtime.dispose();
}
