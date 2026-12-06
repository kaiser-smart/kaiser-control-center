import assert from "node:assert/strict";
// Match the historical scheduled event; synthetic source timestamps are intentional.
const originalDateNow = Date.now;
Date.now = () => Date.parse("2026-07-16T08:05:00.000Z");
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { runCollectionDailyRoutePreparationAutomation } from "../functions/_lib/collection-routes-automation-runner.js";
import { prepareCollectionDailyRouteDraftsAutomation } from "../functions/_lib/collection-daily-routes-store.js";

class D1Statement {
  constructor(database, sql, values = []) { this.database = database; this.sql = sql; this.values = values; }
  bind(...values) { return new D1Statement(this.database, this.sql, values); }
  async all() { return { results: this.database.prepare(this.sql).all(...this.values) }; }
  async first() { return this.database.prepare(this.sql).get(...this.values) || null; }
  async run() { return { success: true, meta: this.database.prepare(this.sql).run(...this.values) }; }
}

class D1Database {
  constructor(database) { this.database = database; }
  prepare(sql) { return new D1Statement(this.database, sql); }
  async batch(statements) {
    this.beforeBatch?.(statements);
    this.database.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(new URL("../migrations/modular/core/0009_collection_route_mutation_guards.sql", import.meta.url), "utf8"));
for (const migration of [
  "../migrations/0001_create_users.sql",
  "../migrations/0002_add_user_manager.sql",
  "../migrations/0015_create_module_rules.sql",
  "../migrations/0016_create_module_automation_runner_runs.sql",
  "../migrations/0017_create_collection_routes_phase1a.sql",
  "../migrations/0033_create_orwii_fuel_sync.sql",
  "../migrations/0034_add_orwii_fuel_sync_lock.sql",
  "../migrations/0037_create_vehicle_tracking_gps_history.sql",
  "../migrations/0038_create_collection_daily_routes.sql",
  "../migrations/0041_create_fleet_trip_job_pairing.sql",
  "../migrations/0042_activate_fleet_fuel_and_daily_route_phase1b.sql"
]) {
  sqlite.exec(readFileSync(new URL(migration, import.meta.url), "utf8"));
}
sqlite.exec(readFileSync(new URL("../migrations/modular/core/0001_core_foundation.sql", import.meta.url), "utf8"));
sqlite.exec(readFileSync(new URL("../migrations/modular/audit/0001_audit_foundation.sql", import.meta.url), "utf8"));
const db = new D1Database(sqlite);

sqlite.prepare(`
  INSERT INTO collection_import_batches (
    id, source, source_mode, status, api_status, message, row_count, issue_count,
    created_by_user_id, created_at, finished_at, metadata_json
  ) VALUES (
    'batch-phase1b', 'vistos', 'vistos-komunal-preview', 'preview', 'ready', 'test', 9, 0,
    'cloud-test', '2026-07-16T08:00:00.000Z', '2026-07-16T08:00:00.000Z', '{}'
  )
`).run();

for (let index = 1; index <= 9; index += 1) {
  const summary = {
    sourceContractId: `contract-${index}`,
    contractId: `contract-${index}`,
    contractNumber: `KS-${index}`,
    customerName: `Zákazník ${index}`,
    addressPlaceRaw: `Ulice ${index}, Brno`,
    stationName: `Stanoviště ${index}`,
    wasteType: "SKO",
    wasteCode: "20 03 01",
    frequency: "1x7",
    containerVolume: 1100,
    containerCount: 1,
    containerType: "nádoba",
    pickupDaysText: "čtvrtek lichá, čtvrtek sudá",
    serviceMode: "regular",
    onDemand: false,
    svozKaiserIncluded: true,
    issueCount: 0
  };
  sqlite.prepare(`
    INSERT INTO collection_import_rows (
      id, batch_id, row_number, source_entity, source_id, status, summary_json, issues_json, created_at
    ) VALUES (?, 'batch-phase1b', ?, 'ContractRow', ?, 'preview', ?, '[]', '2026-07-16T08:00:00.000Z')
  `).run(`row-${index}`, index, `source-${index}`, JSON.stringify(summary));
}

const env = { SMART_ODPADY_DB: db, DB_CORE: db, DB_AUDIT: db, DB_ARCHIVE: db };
const scheduledTime = new Date("2026-07-16T08:05:00.000Z").getTime();
// A future source clock is unverified, even though its age is below the upper limit.
sqlite.prepare("UPDATE collection_import_batches SET created_at = ? WHERE id = 'batch-phase1b'").run('2026-07-16T09:00:00.000Z');
const future = await prepareCollectionDailyRouteDraftsAutomation(env, { now: new Date(scheduledTime) });
assert.equal(future.status, 'skipped');
assert.equal(future.reason, 'snapshot_stale');
assert.equal(sqlite.prepare('SELECT count(*) AS n FROM collection_daily_route_runs').get().n, 0);
sqlite.prepare("UPDATE collection_import_batches SET created_at = ? WHERE id = 'batch-phase1b'").run('2026-07-16T08:00:00.000Z');
sqlite.exec(`
  CREATE TRIGGER fail_second_vehicle BEFORE INSERT ON collection_daily_route_runs
  WHEN NEW.vehicle_code = 'B'
  BEGIN SELECT RAISE(ABORT, 'Test interruption while writing the second vehicle'); END;
`);
await assert.rejects(runCollectionDailyRoutePreparationAutomation(env, {
  scheduledTime,
  triggeredBy: "test"
}), { code: "collection_daily_routes_store_failed" });
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs").get().count, 0);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_stops").get().count, 0);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_events").get().count, 0);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_route_mutation_guards").get().count, 0);
sqlite.exec("DROP TRIGGER fail_second_vehicle");

const first = await runCollectionDailyRoutePreparationAutomation(env, {
  scheduledTime: scheduledTime + 15 * 60 * 1000,
  cron: "*/15 * * * *",
  triggeredBy: "test"
});
assert.equal(first.status, "completed");
assert.equal(first.createdRuns, 3);
assert.equal(first.createdStops, 9);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs").get().count, 3);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_stops").get().count, 9);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs WHERE status = 'draft'").get().count, 3);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs WHERE confirmed_at IS NOT NULL OR started_at IS NOT NULL OR completed_at IS NOT NULL").get().count, 0);
assert.equal(sqlite.prepare("SELECT COUNT(DISTINCT source_row_id) AS count FROM collection_daily_route_stops").get().count, 9);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_events").get().count, 3);
const metadata = JSON.parse(sqlite.prepare("SELECT metadata_json FROM collection_daily_route_runs ORDER BY vehicle_code LIMIT 1").get().metadata_json);
assert.equal(metadata.automation.ruleId, "collection-routes-daily-draft-preparation-phase1b");
assert.equal(metadata.automation.autoConfirmed, false);
assert.equal(metadata.automation.sendsNotifications, false);

const second = await runCollectionDailyRoutePreparationAutomation(env, {
  scheduledTime: scheduledTime + 15 * 60 * 1000,
  cron: "*/15 * * * *",
  triggeredBy: "test"
});
assert.equal(second.status, "skipped");
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs").get().count, 3);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM module_automation_runs WHERE rule_id = 'collection-routes-daily-draft-preparation-phase1b'").get().count, 2);

// Model an incomplete day left by the former per-vehicle writer.
function keepOnlyFirstVehicle() {
  for (const table of ["collection_daily_route_stops", "collection_daily_route_events"]) {
    sqlite.exec(`DELETE FROM ${table} WHERE run_id IN (SELECT id FROM collection_daily_route_runs WHERE vehicle_code != 'A')`);
  }
  sqlite.exec("DELETE FROM collection_daily_route_runs WHERE vehicle_code != 'A'");
}
keepOnlyFirstVehicle();
const storedRoute = () => sqlite.prepare("SELECT * FROM collection_daily_route_runs WHERE vehicle_code = 'A'").get();
const storedStops = () => sqlite.prepare("SELECT * FROM collection_daily_route_stops WHERE run_id = ? ORDER BY route_order")
  .all(storedRoute().id);
sqlite.exec("UPDATE collection_daily_route_runs SET driver_user_id = 'assigned-driver' WHERE vehicle_code = 'A'");
const protectedRoute = storedRoute();
const protectedResult = await prepareCollectionDailyRouteDraftsAutomation(env, { now: new Date(scheduledTime) });
assert.equal(protectedResult.createdRuns, 0);
assert.deepEqual(storedRoute(), protectedRoute);
sqlite.exec("UPDATE collection_daily_route_runs SET driver_user_id = '' WHERE vehicle_code = 'A'");
db.beforeBatch = (statements) => {
  if (!statements[0]?.sql.includes("INSERT INTO collection_route_mutation_guards")) return;
  delete db.beforeBatch;
  sqlite.exec("UPDATE collection_daily_route_runs SET driver_user_id = 'concurrent-driver' WHERE vehicle_code = 'A'");
};
await assert.rejects(prepareCollectionDailyRouteDraftsAutomation(env, { now: new Date(scheduledTime) }),
  { code: "collection_daily_route_concurrent_change" });
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs").get().count, 1);
assert.equal(storedRoute().driver_user_id, "concurrent-driver");
sqlite.exec("UPDATE collection_daily_route_runs SET driver_user_id = '' WHERE vehicle_code = 'A'");
const routeBeforeResume = storedRoute();
const stopsBeforeResume = storedStops();
sqlite.prepare("UPDATE collection_daily_route_stops SET source_row_id = ? WHERE id = ?").run(
  sqlite.prepare(`SELECT id FROM collection_import_rows
    WHERE id NOT IN (SELECT source_row_id FROM collection_daily_route_stops)
    ORDER BY row_number LIMIT 1`).get().id,
  stopsBeforeResume[0].id
);
const changedAllocation = await prepareCollectionDailyRouteDraftsAutomation(env, { now: new Date(scheduledTime) });
assert.equal(changedAllocation.dateResults[0].reason, "existing_drafts_differ");
assert.equal(changedAllocation.createdRuns, 0);
sqlite.prepare("UPDATE collection_daily_route_stops SET source_row_id = ? WHERE id = ?")
  .run(stopsBeforeResume[0].source_row_id, stopsBeforeResume[0].id);

sqlite.exec(`
  CREATE TRIGGER fail_route_creation_audit BEFORE INSERT ON collection_daily_route_events
  WHEN NEW.event_type = 'route_created'
  BEGIN SELECT RAISE(ABORT, 'Test interruption while writing audit events'); END;
`);
await assert.rejects(prepareCollectionDailyRouteDraftsAutomation(env, { now: new Date(scheduledTime) }),
  /Test interruption while writing audit events/);
sqlite.exec("DROP TRIGGER fail_route_creation_audit");
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs").get().count, 3);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_events").get().count, 1);
const auditRetry = await prepareCollectionDailyRouteDraftsAutomation(env, { now: new Date(scheduledTime) });
assert.equal(auditRetry.createdRuns, 0);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_events").get().count, 3);
// Restore the legacy incomplete state to assert the normal runner response.
keepOnlyFirstVehicle();
const resumed = await runCollectionDailyRoutePreparationAutomation(env, {
  scheduledTime: scheduledTime + 30 * 60 * 1000,
  triggeredBy: "test"
});
assert.equal(resumed.dateResults[0].reason, "drafts_resumed");
assert.equal(resumed.createdRuns, 2);
assert.equal(resumed.createdStops, 9 - stopsBeforeResume.length);
assert.deepEqual(storedRoute(), routeBeforeResume);
assert.deepEqual(storedStops(), stopsBeforeResume);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs").get().count, 3);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_stops").get().count, 9);
assert.equal(sqlite.prepare("SELECT COUNT(DISTINCT source_row_id) AS count FROM collection_daily_route_stops").get().count, 9);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_events").get().count, 3);
const repeat = await prepareCollectionDailyRouteDraftsAutomation(env, { now: new Date(scheduledTime) });
assert.equal(repeat.createdRuns, 0);
assert.equal(repeat.createdStops, 0);
assert.equal(repeat.dateResults[0].reason, "date_already_prepared");

console.log("collection routes cloud preparation tests passed");

Date.now = originalDateNow;
