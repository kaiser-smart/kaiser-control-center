import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  loadFleetTripJobPairingPreview,
  runFleetTripJobPairing
} from "../functions/_lib/fleet-trip-job-pairing.js";
import { DATABASE_TABLE_DOMAINS } from "../functions/_lib/database-table-domains.js";

const RULE_ID = "vehicle-tracking-trip-job-pairing-phase1a";
const DATES = Array.from({ length: 7 }, (_, index) => `2026-07-${String(9 + index).padStart(2, "0")}`);
const PLATES = { A: "3BN 3558", B: "1BP 8373", C: "3BE 2831" };
const FLEET = Object.entries(PLATES).map(([code, licensePlate]) => ({
  id: `synthetic-master-${code}`,
  vistosVehicleId: `synthetic-vistos-${code}`,
  licensePlate
}));

// Exercise the real SQL with SQLite while recording the size of each D1 response
// and transaction. A failing batch is atomic, like a D1 batch, not a partial
// Promise.all of unrelated statement executions.
class Statement {
  constructor(owner, sql, values = []) {
    this.owner = owner;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new Statement(this.owner, this.sql, values);
  }

  async all() {
    const results = this.owner.sqlite.prepare(this.sql).all(...this.values);
    this.owner.reads.push({ sql: this.sql, values: this.values, rows: results });
    return { results };
  }

  async first() {
    return this.owner.sqlite.prepare(this.sql).get(...this.values) || null;
  }

  async run() {
    const result = this.owner.sqlite.prepare(this.sql).run(...this.values);
    return { meta: { changes: Number(result.changes || 0) } };
  }
}

class Database {
  constructor(sqlite) {
    this.sqlite = sqlite;
    this.reads = [];
    this.allocationBatchSizes = [];
    this.allocationBatchCount = 0;
    this.failAllocationBatch = null;
  }

  prepare(sql) {
    return new Statement(this, sql);
  }

  async batch(statements) {
    const isAllocationBatch = statements.some((statement) => /INSERT INTO fleet_trip_job_allocations/i.test(statement.sql));
    if (isAllocationBatch) {
      this.allocationBatchSizes.push(statements.length);
      this.allocationBatchCount += 1;
      if (this.allocationBatchCount === this.failAllocationBatch) {
        throw new Error("synthetic D1 allocation batch failure");
      }
    }
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of [
    "modular/core/0009_collection_route_mutation_guards.sql",
    "0015_create_module_rules.sql",
    "0017_create_collection_routes_phase1a.sql",
    "0038_create_collection_daily_routes.sql",
    "0040_create_vehicle_tracking_trip_analytics.sql",
    "0041_create_fleet_trip_job_pairing.sql"
  ]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));
  }
  const db = new Database(sqlite);
  sqlite.prepare("INSERT INTO collection_import_batches (id, status, api_status) VALUES ('synthetic-batch', 'ready', 'ready')").run();
  return { sqlite, db, env: { SMART_ODPADY_DB: db, DB_CORE: db, DB_AUDIT: db, DB_ARCHIVE: db } };
}

function trip(f, { id, key = "tcars-a", plate = PLATES.A, date = DATES[6], start = "06:35", finish = "06:45", distance = 1 }) {
  f.sqlite.prepare(`INSERT INTO vehicle_tracking_trip_summaries (
    id, vehicle_key, license_plate, local_date, started_at, finished_at, distance_km,
    duration_minutes, moving_minutes, point_count, segment_count, quality_score,
    quality_status, distance_source, calculated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 10, 10, 3, 2, 100, 'ready', 'gps_geometry', ?)`)
    .run(id, key, plate, date, `${date}T${start}:00.000Z`, `${date}T${finish}:00.000Z`, distance, `${date}T08:00:00.000Z`);
}

function alias(f, code, key = `tcars-${code.toLowerCase()}`) {
  const at = "2026-07-01T00:00:00.000Z";
  for (const [system, externalKey] of [["collection_routes", code], ["tcars", key], ["vistos", `synthetic-vistos-${code}`]]) {
    f.sqlite.prepare(`INSERT INTO fleet_vehicle_external_aliases (
      id, vehicle_id, external_system, external_key, normalized_license_plate,
      route_vehicle_code, status, match_method, confidence, valid_from, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'active', 'bootstrap_unique_plate', 'high', ?, ?, ?)`)
      .run(`alias-${system}-${code}`, `synthetic-master-${code}`, system, externalKey,
        PLATES[code].replaceAll(" ", ""), code, at, at, at);
  }
}

function route(f, date, code = "A", status = "completed") {
  const id = `route-${date}-${code}`;
  f.sqlite.prepare(`INSERT INTO collection_daily_route_runs (
    id, route_key, source_batch_id, route_date, vehicle_code, vehicle_registration,
    status, started_at, completed_at
  ) VALUES (?, ?, 'synthetic-batch', ?, ?, ?, ?, ?, ?)`)
    .run(id, `${date}|${code}`, date, code, PLATES[code], status,
      `${date}T06:00:00.000Z`, status === "completed" ? `${date}T07:30:00.000Z` : null);
  return id;
}

function stop(f, { id, runId, date, order = 1, status = "done", completedAt = `${date}T06:30:00.000Z` }) {
  f.sqlite.prepare(`INSERT INTO collection_import_rows (id, batch_id, row_number)
    VALUES (?, 'synthetic-batch', ?)`).run(`source-${id}`, order);
  f.sqlite.prepare(`INSERT INTO collection_daily_route_stops (
    id, run_id, route_date, source_batch_id, source_row_id, route_order, status,
    completed_at, contract_number, source_contract_id
  ) VALUES (?, ?, ?, 'synthetic-batch', ?, ?, ?, ?, 'unused-synthetic-contract', 'unused-synthetic-source')`)
    .run(id, runId, date, `source-${id}`, order, status, completedAt);
}

function stableOptions(scheduledAt) {
  return {
    scheduledAt,
    days: 7,
    triggeredBy: "test",
    get fleetVehicles() {
      throw new Error("stable aliases must not load the fleet master");
    }
  };
}

function assertClosedGates(result) {
  assert.equal(result.phase, "read-only-pilot");
  assert.equal(result.qualityGate.dashboardActivationAllowed, false);
  assert.equal(result.qualityGate.status, "blocked");
  assert.ok(result.qualityGate.reasons.includes("phase_1a_preview_only"));
}

test("bounded reads preserve 485 pilot trips, equal timestamp cursors and all seven days", async (t) => {
  const f = fixture(t);
  for (const code of ["A", "B", "C"]) alias(f, code);

  const expectedIds = [];
  for (const [dayIndex, date] of DATES.entries()) {
    const runId = route(f, date);
    stop(f, { id: `stop-${date}-first`, runId, date });
    stop(f, { id: `stop-${date}-last`, runId, date, order: 999, completedAt: `${date}T07:00:00.000Z` });
    const count = 10 + (dayIndex === 0 ? 210 : dayIndex === 1 ? 205 : 0);
    for (let index = 0; index < count; index += 1) {
      const id = `pilot-${date}-${String(index).padStart(4, "0")}`;
      // The exact raw key differs from the normalized stable alias. One trip's
      // plate changes, but its stable key still makes it a pilot trip.
      trip(f, { id, date, key: " TCARS-A ", plate: dayIndex === 6 && index === 0 ? "CHANGED-PLATE" : PLATES.A });
      expectedIds.push(id);
    }
  }
  assert.equal(expectedIds.length, 485);
  for (let index = 0; index < 410; index += 1) {
    trip(f, { id: `nonpilot-${index}`, key: `unrelated-${String(index).padStart(4, "0")}`, plate: `OTHER ${index}`, date: DATES[index % 7] });
  }
  // More than one stop page, including a done stop on an active route: it is
  // counted by the historical summary contract, but cannot create candidates.
  for (let index = 0; index < 210; index += 1) {
    stop(f, { id: `extra-stop-${String(index).padStart(4, "0")}`, runId: `route-${DATES[0]}-A`, date: DATES[0], order: index + 2, completedAt: `${DATES[0]}T06:40:00.000Z` });
  }
  const activeRunId = route(f, DATES[6], "B", "active");
  stop(f, { id: "active-route-done-stop", runId: activeRunId, date: DATES[6] });
  stop(f, { id: "invalid-done-stop", runId: activeRunId, date: DATES[6], order: 2, completedAt: "invalid-date" });
  stop(f, { id: "planned-stop", runId: activeRunId, date: DATES[6], order: 3, status: "planned", completedAt: null });

  const first = await runFleetTripJobPairing(f.env, stableOptions("2026-07-15T08:00:00.000Z"));
  assert.equal(first.status, "ok");
  assert.equal(first.periodFrom, DATES[0]);
  assert.equal(first.periodTo, DATES[6]);
  assert.equal(first.summary.aliasesReady, 3);
  assert.equal(first.summary.tripsSeen, 485);
  assert.equal(first.summary.candidateTrips, 485);
  assert.equal(first.summary.unclassifiedTrips, 0);
  assert.equal(first.summary.actualRouteRuns, 7);
  assert.equal(first.summary.actualStops, 225);
  assertClosedGates(first);

  const tripReads = f.db.reads.filter((entry) => /FROM\s+vehicle_tracking_trip_summaries\b/i.test(entry.sql));
  const identityReads = tripReads.filter((entry) => /\bDISTINCT\b/i.test(entry.sql));
  const fullTripReads = tripReads.filter((entry) => entry.rows.some((row) => Object.hasOwn(row, "id")));
  assert.ok(identityReads.length >= 3, "more than 400 distinct identities must be traversed in bounded pages");
  assert.ok(fullTripReads.length >= 3, "all 485 pilot rows must be traversed in bounded pages");
  for (const read of tripReads) assert.ok(read.rows.length <= 200, "a trip/identity read exceeded 200 rows");
  assert.equal(fullTripReads.flatMap((entry) => entry.rows).length, 485, "full trip reads must exclude unrelated vehicle keys");
  assert.deepEqual(new Set(fullTripReads.flatMap((entry) => entry.rows.map((row) => row.id))), new Set(expectedIds));
  const stopReads = f.db.reads.filter((entry) => /FROM\s+collection_daily_route_stops\b/i.test(entry.sql));
  assert.ok(stopReads.length >= 2);
  for (const read of stopReads) {
    assert.ok(read.rows.length <= 200, "a stop read exceeded 200 rows");
    for (const row of read.rows) {
      assert.equal(String(row.status).trim().toLowerCase(), "done");
      assert.equal(Object.hasOwn(row, "contract_number"), false);
      assert.equal(Object.hasOwn(row, "source_contract_id"), false);
      assert.equal(Object.hasOwn(row, "source_row_id"), false);
    }
  }
  assert.ok(f.db.allocationBatchSizes.length >= 25);
  assert.ok(f.db.allocationBatchSizes.every((size) => size <= 20), "allocation writes must stay within 20-statement batches");

  const firstPreview = await loadFleetTripJobPairingPreview(f.env, { limit: 500 });
  assert.equal(firstPreview.allocations.length, 485);
  assert.deepEqual(new Set(firstPreview.allocations.map((row) => row.tripId)), new Set(expectedIds));
  assertClosedGates(firstPreview);
  assert.ok(firstPreview.allocations.every((row) => row.evidence.dashboardActivationAllowed === false && row.evidence.externalSystemsReadOnly === true));

  const repeat = await runFleetTripJobPairing(f.env, stableOptions("2026-07-15T08:15:00.000Z"));
  assert.equal(repeat.status, "ok");
  assert.deepEqual(repeat.summary, first.summary);
  const repeatedPreview = await loadFleetTripJobPairingPreview(f.env, { limit: 500 });
  assert.equal(repeatedPreview.dataRun.id, repeat.runId);
  assert.equal(repeatedPreview.allocations.length, 485, "a repeated run must retain the entire latest snapshot");
  assert.deepEqual(new Set(repeatedPreview.allocations.map((row) => row.tripId)), new Set(expectedIds));
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM fleet_trip_job_allocations WHERE pairing_run_id = ?").get(repeat.runId).n, 485);
  assertClosedGates(repeat);
});

test("missing and ambiguous aliases keep fallback pilot trips without admitting unrelated shared-key trips", async (t) => {
  const f = fixture(t);
  alias(f, "A");
  for (const input of [
    { id: "a-stable", key: " TCARS-A ", plate: PLATES.A },
    { id: "a-stable-plate-changed", key: " TCARS-A ", plate: "CHANGED-PLATE" },
    { id: "a-new-key", key: "tcars-a-new", plate: "3BN-3558" },
    { id: "b-key-one", key: "tcars-b-one", plate: PLATES.B },
    { id: "b-key-two", key: "tcars-b-two", plate: PLATES.B },
    { id: "c-no-master", key: "tcars-c", plate: PLATES.C },
    { id: "unrelated-same-key", key: "tcars-b-one", plate: "UNRELATED" },
    { id: "unrelated", key: "other-key", plate: "UNRELATED" }
  ]) trip(f, input);
  let fleetReads = 0;
  const result = await runFleetTripJobPairing(f.env, {
    scheduledAt: "2026-07-15T08:00:00.000Z",
    days: 7,
    triggeredBy: "test",
    get fleetVehicles() {
      fleetReads += 1;
      return FLEET.filter((vehicle) => vehicle.id !== "synthetic-master-C");
    }
  });
  assert.ok(fleetReads > 0, "an incomplete alias set must still bootstrap");
  assert.equal(result.status, "ok");
  assert.equal(result.summary.aliasesReady, 1);
  assert.equal(result.summary.tripsSeen, 6);
  assert.equal(result.aliases.find((item) => item.routeVehicleCode === "B").reasonCode, "ambiguous_tcars_vehicle");
  assert.equal(result.aliases.find((item) => item.routeVehicleCode === "C").reasonCode, "fleet_master_missing");
  const allocations = f.sqlite.prepare("SELECT * FROM fleet_trip_job_allocations").all();
  assert.deepEqual(new Set(allocations.map((row) => row.trip_id)), new Set(["a-stable", "a-stable-plate-changed", "a-new-key", "b-key-one", "b-key-two", "c-no-master"]));
  for (const id of ["a-new-key", "b-key-one", "b-key-two", "c-no-master"]) {
    assert.equal(allocations.find((row) => row.trip_id === id).reason_code, "stable_vehicle_alias_missing");
  }
  assertClosedGates(result);
});

test("a failed allocation batch never publishes success, and the next bucket rebuilds the complete period", async (t) => {
  const f = fixture(t);
  for (const code of ["A", "B", "C"]) alias(f, code);
  for (let index = 0; index < 61; index += 1) {
    trip(f, { id: `recovery-${String(index).padStart(3, "0")}`, date: DATES[index % 7] });
  }
  f.db.failAllocationBatch = 2;
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args);
  try {
    await assert.rejects(runFleetTripJobPairing(f.env, stableOptions("2026-07-15T08:00:00.000Z")), /synthetic D1 allocation batch failure/);
  } finally {
    console.error = originalError;
  }
  const run = f.sqlite.prepare("SELECT * FROM fleet_trip_job_pairing_runs").get();
  assert.equal(run.status, "error");
  assert.equal(run.dashboard_activation_allowed, 0);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM fleet_trip_job_pairing_runs WHERE status = 'ok'").get().n, 0);
  assert.equal(f.sqlite.prepare("SELECT last_run_status FROM module_rules WHERE id = ?").get(RULE_ID).last_run_status, "error");
  assert.equal(f.sqlite.prepare("SELECT status FROM module_automation_runs WHERE dedupe_key = ?").get(run.dedupe_key).status, "error");
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM fleet_trip_job_allocations").get().n, 20, "only the successful first batch may persist");
  assert.ok(logs.some((args) => args.some((value) => value && typeof value === "object" && typeof value.stage === "string" && value.stage.length > 0)), "a stage-labelled failure must identify where processing stopped");
  const failedPreview = await loadFleetTripJobPairingPreview(f.env);
  assert.equal(failedPreview.apiStatus, "stale");
  assert.equal(failedPreview.dataRun, null);
  assert.equal(failedPreview.allocations.length, 0, "partial writes must not be published as a successful snapshot");
  assertClosedGates(failedPreview);

  f.db.failAllocationBatch = null;
  const recovered = await runFleetTripJobPairing(f.env, stableOptions("2026-07-15T08:15:00.000Z"));
  assert.equal(recovered.status, "ok");
  assert.equal(recovered.summary.tripsSeen, 61);
  const preview = await loadFleetTripJobPairingPreview(f.env, { limit: 500 });
  assert.equal(preview.dataRun.id, recovered.runId);
  assert.equal(preview.allocations.length, 61);
  assert.deepEqual(new Set(preview.allocations.map((row) => row.localDate)), new Set(DATES));
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM fleet_trip_job_allocations WHERE pairing_run_id = ?").get(recovered.runId).n, 61);
  assertClosedGates(recovered);
});

test("equal completion times preserve route order when selecting the next productive stop", async (t) => {
  const f = fixture(t);
  for (const code of ["A", "B", "C"]) alias(f, code);
  const date = DATES[6];
  const runId = route(f, date);
  f.sqlite.prepare("UPDATE collection_daily_route_runs SET completed_at = ? WHERE id = ?")
    .run(`${date}T08:00:00.000Z`, runId);
  stop(f, { id: "first", runId, date, order: 1, completedAt: `${date}T06:30:00.000Z` });
  stop(f, { id: "z-middle", runId, date, order: 2, completedAt: `${date}T07:00:00.000Z` });
  stop(f, { id: "a-middle", runId, date, order: 3, completedAt: `${date}T07:00:00.000Z` });
  stop(f, { id: "last", runId, date, order: 4, completedAt: `${date}T07:30:00.000Z` });
  trip(f, { id: "trip-equal-stop-times", date, start: "06:40", finish: "06:50" });

  const result = await runFleetTripJobPairing(f.env, stableOptions("2026-07-15T08:00:00.000Z"));
  assert.equal(result.status, "ok");
  const allocation = f.sqlite.prepare("SELECT * FROM fleet_trip_job_allocations WHERE trip_id = ?")
    .get("trip-equal-stop-times");
  assert.equal(allocation.classification, "productive_candidate");
  assert.equal(allocation.job_stop_id, "z-middle", "equal completion timestamps must use route_order, not the pagination id order");
  assertClosedGates(result);
});

test("pairing, preview and failure audits work with physically separate core, audit and archive databases", async (t) => {
  const sqliteByDomain = {};
  const dbByDomain = {};
  const migrationsByDomain = {
    core: ["0001_core_foundation.sql", "0003_remaining_core_schema.sql"],
    audit: ["0001_audit_foundation.sql", "0003_remaining_audit_schema.sql"],
    archive: ["0001_archive_foundation.sql", "0002_remaining_archive_schema.sql"]
  };
  for (const [domain, migrations] of Object.entries(migrationsByDomain)) {
    const sqlite = new DatabaseSync(":memory:");
    t.after(() => sqlite.close());
    sqliteByDomain[domain] = sqlite;
    dbByDomain[domain] = new Database(sqlite);
    for (const migration of migrations) {
      sqlite.exec(readFileSync(new URL(`../migrations/modular/${domain}/${migration}`, import.meta.url), "utf8"));
    }
  }
  const env = { DB_CORE: dbByDomain.core, DB_AUDIT: dbByDomain.audit, DB_ARCHIVE: dbByDomain.archive };
  assert.notEqual(env.DB_CORE, env.DB_AUDIT);
  assert.notEqual(env.DB_AUDIT, env.DB_ARCHIVE);
  assert.notEqual(env.DB_CORE.sqlite, env.DB_ARCHIVE.sqlite);

  // This helper routes only synthetic fixture inserts. Production calls receive
  // three unrelated D1 adapters and cannot accidentally use another DB's table.
  const tableDatabase = (table) => {
    const domain = DATABASE_TABLE_DOMAINS[table];
    assert.ok(Object.hasOwn(sqliteByDomain, domain), `unknown fixture domain for ${table}`);
    return sqliteByDomain[domain];
  };
  const seed = (table, row) => {
    const columns = Object.keys(row);
    tableDatabase(table).prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...Object.values(row));
  };
  const relevantTables = [
    "module_rules", "fleet_vehicle_external_aliases", "collection_daily_route_runs", "collection_daily_route_stops",
    "module_automation_runs", "fleet_trip_job_pairing_runs", "fleet_trip_job_allocations", "vehicle_tracking_trip_summaries"
  ];
  for (const table of relevantTables) {
    for (const [domain, sqlite] of Object.entries(sqliteByDomain)) {
      const exists = Boolean(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
      assert.equal(exists, domain === DATABASE_TABLE_DOMAINS[table], `${table} must exist only in its owning ${DATABASE_TABLE_DOMAINS[table]} database`);
    }
  }

  const at = "2026-07-15T08:00:00.000Z";
  seed("module_rules", {
    id: RULE_ID, module_key: "vehicle-tracking", title: "Synthetic pairing rule", type: "automation",
    status: "active", created_at: at, updated_at: at
  });
  seed("collection_import_batches", { id: "synthetic-batch", status: "ready", api_status: "ready" });
  for (const code of ["A", "B", "C"]) alias({ sqlite: tableDatabase("fleet_vehicle_external_aliases") }, code);
  const date = DATES[6];
  const runId = route({ sqlite: tableDatabase("collection_daily_route_runs") }, date);
  for (const [id, order, time] of [["separate-first", 1, "06:30"], ["separate-last", 2, "07:00"]]) {
    seed("collection_import_rows", { id: `source-${id}`, batch_id: "synthetic-batch", row_number: order });
    seed("collection_daily_route_stops", {
      id, run_id: runId, route_date: date, source_batch_id: "synthetic-batch", source_row_id: `source-${id}`,
      route_order: order, status: "done", completed_at: `${date}T${time}:00.000Z`
    });
  }
  for (let index = 0; index < 3; index += 1) {
    trip({ sqlite: tableDatabase("vehicle_tracking_trip_summaries") }, { id: `separate-trip-${index}`, date });
  }

  const result = await runFleetTripJobPairing(env, stableOptions(at));
  assert.equal(result.status, "ok");
  assert.equal(result.summary.tripsSeen, 3);
  assert.equal(result.summary.candidateTrips, 3);
  assert.equal(sqliteByDomain.core.prepare("SELECT last_run_status FROM module_rules WHERE id = ?").get(RULE_ID).last_run_status, "ok");
  assert.equal(sqliteByDomain.audit.prepare("SELECT status FROM fleet_trip_job_pairing_runs WHERE id = ?").get(result.runId).status, "ok");
  assert.equal(sqliteByDomain.audit.prepare("SELECT COUNT(*) AS n FROM module_automation_runs WHERE status = 'ok'").get().n, 1);
  assert.equal(sqliteByDomain.archive.prepare("SELECT COUNT(*) AS n FROM fleet_trip_job_allocations WHERE pairing_run_id = ?").get(result.runId).n, 3);
  const preview = await loadFleetTripJobPairingPreview(env);
  assert.equal(preview.dataRun.id, result.runId);
  assert.equal(preview.aliases.length, 9);
  assert.equal(preview.allocations.length, 3);
  assert.ok(preview.allocations.every((allocation) => allocation.jobStopId === "separate-last"));
  assertClosedGates(preview);

  // Fail the next ARCHIVE write before any new snapshot rows are changed.
  // CORE status and AUDIT failures must still be written to their own DBs.
  dbByDomain.archive.failAllocationBatch = dbByDomain.archive.allocationBatchCount + 1;
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await assert.rejects(runFleetTripJobPairing(env, stableOptions("2026-07-15T08:15:00.000Z")), /synthetic D1 allocation batch failure/);
  } finally {
    console.error = originalError;
  }
  assert.ok(errors.length > 0);
  assert.equal(sqliteByDomain.core.prepare("SELECT last_run_status FROM module_rules WHERE id = ?").get(RULE_ID).last_run_status, "error");
  const failedRun = sqliteByDomain.audit.prepare("SELECT * FROM fleet_trip_job_pairing_runs WHERE scheduled_at = ?").get("2026-07-15T08:15:00.000Z");
  assert.equal(failedRun.status, "error");
  assert.equal(failedRun.dashboard_activation_allowed, 0);
  assert.equal(sqliteByDomain.audit.prepare("SELECT status FROM module_automation_runs WHERE dedupe_key = ?").get(failedRun.dedupe_key).status, "error");
  assert.equal(sqliteByDomain.archive.prepare("SELECT COUNT(*) AS n FROM fleet_trip_job_allocations WHERE pairing_run_id = ?").get(result.runId).n, 3);
  const stalePreview = await loadFleetTripJobPairingPreview(env);
  assert.equal(stalePreview.apiStatus, "stale");
  assert.equal(stalePreview.dataRun.id, result.runId);
  assert.equal(stalePreview.allocations.length, 3);
  assertClosedGates(stalePreview);
});
