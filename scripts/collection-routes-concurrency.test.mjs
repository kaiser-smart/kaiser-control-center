import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { createSessionCookie } from "../functions/_lib/auth.js";
import { onRequestGet as listDailyRoutesApi } from "../functions/api/collection-routes/daily-routes.js";
import { onRequestGet as myDailyRouteApi } from "../functions/api/collection-routes/daily-routes/my.js";
import { onRequestGet as driverRouteMapApi } from "../functions/api/collection-routes/daily-routes/[runId]/map.js";
import { onRequestGet as driverRouteNavigationApi } from "../functions/api/collection-routes/daily-routes/[runId]/navigation.js";
import { onRequestGet as testGpsListApi } from "../functions/api/collection-routes/test-gps-confirmations.js";
import { onRequestPost as stopEventApi } from "../functions/api/collection-routes/daily-routes/[runId]/stops/[stopId]/events.js";
import { onRequestPost as driverReportApi } from "../functions/api/collection-routes/daily-routes/[runId]/stops/[stopId]/report.js";
import { onRequestGet as driverReportPhotoApi } from "../functions/api/collection-routes/daily-routes/[runId]/reports/[reportId]/photo.js";
import { previewCollectionRoutesTestNotifications } from "../functions/_lib/collection-routes-test-notifications.js";
import {
  confirmCollectionRoutesTestGps,
  listCollectionRoutesTestGpsConfirmations
} from "../functions/_lib/collection-routes-test-gps-store.js";
import {
  __collectionDailyRouteEligibilityForTest,
  __collectionDailyRoutePickupScheduleForTest,
  COLLECTION_DAILY_ROUTE_FIELD_TEST_SOURCE_ID,
  COLLECTION_DAILY_ROUTE_TEST_MODE_STATIONARY_FIELD,
  assignCollectionDailyRouteDriver,
  collectionDailyRouteExternalEffectsDisabled,
  collectionDailyRouteDateInfo,
  createCollectionDailyRouteDraft,
  getCollectionDailyRoute,
  getMyCollectionDailyRoute,
  listCollectionDailyRouteDrivers,
  listCollectionDailyRoutes,
  previewCollectionDailyRoute,
  recordCollectionDailyRouteStopEvent,
  transitionCollectionDailyRoute
} from "../functions/_lib/collection-daily-routes-store.js";

class D1Statement {
  constructor(database, sql, values = []) {
    this.database = database;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new D1Statement(this.database, this.sql, values);
  }

  async all() {
    return { results: this.database.prepare(this.sql).all(...this.values) };
  }

  async first() {
    return this.database.prepare(this.sql).get(...this.values) || null;
  }

  async run() {
    return { success: true, meta: this.database.prepare(this.sql).run(...this.values) };
  }
}

class D1Database {
  constructor(database) {
    this.database = database;
  }

  prepare(sql) {
    return new D1Statement(this.database, sql);
  }

  async batch(statements) {
    this.database.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
      }
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

class FakeR2Bucket {
  constructor() {
    this.objects = new Map();
    this.deleted = [];
  }

  async put(key, body, options = {}) {
    this.objects.set(key, {
      body: body instanceof Uint8Array ? body : new Uint8Array(body || []),
      httpMetadata: options.httpMetadata || {},
      customMetadata: options.customMetadata || {}
    });
  }

  async get(key) {
    return this.objects.get(key) || null;
  }

  async delete(key) {
    this.deleted.push(key);
    this.objects.delete(key);
  }
}

function summary(overrides = {}) {
  return {
    sourceContractId: "contract-1",
    contractId: "contract-1",
    contractNumber: "KS-001",
    customerName: "Test zákazník",
    addressRaw: "Trnkova 117, Brno",
    addressPlaceRaw: "Trnkova 117, Brno",
    stationName: "Dvůr",
    siteName: "Dvůr",
    wasteType: "SKO",
    wasteCode: "20 03 01",
    frequency: "1x7",
    containerVolume: 1100,
    containerCount: 1,
    containerType: "nádoba",
    pickupDaysText: "pondělí lichá, pondělí sudá (dopočteno)",
    serviceMode: "regular",
    onDemand: false,
    svozKaiserIncluded: true,
    issueCount: 0,
    note: "Brána zezadu",
    ...overrides
  };
}

function insertImportRow(sqlite, { id, rowNumber, rowSummary, issues = [] }) {
  sqlite.prepare(`
    INSERT INTO collection_import_rows (
      id, batch_id, row_number, source_entity, source_id, status, summary_json, issues_json, created_at
    ) VALUES (?, 'batch-current', ?, 'ContractRow', ?, 'preview', ?, ?, '${new Date().toISOString()}')
  `).run(id, rowNumber, `source-${id}`, JSON.stringify(rowSummary), JSON.stringify(issues));
}

const dateInfo = collectionDailyRouteDateInfo("2026-07-13");
assert.deepEqual(dateInfo, {
  routeDate: "2026-07-13",
  dayCode: "PO",
  dayLabel: "pondělí",
  isoWeek: 29,
  parity: "odd",
  weekMode: "lichý týden"
});
assert.deepEqual(__collectionDailyRoutePickupScheduleForTest("18330, 18337"), [
  { dayCode: "PO", parity: "odd", text: "pondělí lichá" },
  { dayCode: "PO", parity: "even", text: "pondělí sudá" }
]);
assert.equal(__collectionDailyRouteEligibilityForTest({
  id: "eligible",
  rowNumber: 1,
  summary: summary(),
  issues: []
}, "2026-07-13").eligible, true);
assert.match(__collectionDailyRouteEligibilityForTest({
  id: "monthly",
  rowNumber: 2,
  summary: summary({ frequency: "1x30", pickupDaysText: "pondělí lichá" }),
  issues: []
}, "2026-07-13").reason, /Měsíční četnost/);
assert.equal(__collectionDailyRouteEligibilityForTest({
  id: "monthly-confirmed",
  rowNumber: 2,
  summary: summary({
    frequency: "1x30",
    pickupDaysText: "2. pondělí v měsíci",
    pickupSchedule: { mode: "monthly-weekday", dayCodes: ["PO"], parities: ["all"], weekOfMonth: 2 }
  }),
  issues: []
}, "2026-07-13").eligible, true);
assert.match(__collectionDailyRouteEligibilityForTest({
  id: "monthly-wrong-occurrence",
  rowNumber: 2,
  summary: summary({
    frequency: "1x30",
    pickupDaysText: "2. pondělí v měsíci",
    pickupSchedule: { mode: "monthly-weekday", dayCodes: ["PO"], parities: ["all"], weekOfMonth: 2 }
  }),
  issues: []
}, "2026-07-20").reason, /2\. pondělí v měsíci/);
assert.match(__collectionDailyRouteEligibilityForTest({
  id: "monthly-wrong-weekday",
  rowNumber: 2,
  summary: summary({
    frequency: "1x30",
    pickupDaysText: "2. pondělí v měsíci",
    pickupSchedule: { mode: "monthly-weekday", dayCodes: ["PO"], parities: ["all"], weekOfMonth: 2 }
  }),
  issues: []
}, "2026-07-14").reason, /není plánovaná na úterý/);
assert.match(__collectionDailyRouteEligibilityForTest({
  id: "missing-address-place",
  rowNumber: 3,
  summary: summary({ addressPlaceRaw: "", addressRaw: "Náhradní technická adresa" }),
  issues: []
}, "2026-07-13").reason, /Adresní místo/);

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(new URL("../migrations/modular/core/0009_collection_route_mutation_guards.sql", import.meta.url), "utf8"));
for (const migration of [
  "../migrations/0001_create_users.sql",
  "../migrations/0002_add_user_manager.sql",
  "../migrations/0017_create_collection_routes_phase1a.sql",
  "../migrations/0038_create_collection_daily_routes.sql"
]) {
  sqlite.exec(readFileSync(new URL(migration, import.meta.url), "utf8"));
}
sqlite.exec(readFileSync(new URL("../migrations/modular/core/0001_core_foundation.sql", import.meta.url), "utf8"));
sqlite.exec(readFileSync(new URL("../migrations/modular/audit/0001_audit_foundation.sql", import.meta.url), "utf8"));

sqlite.prepare(`
  INSERT INTO collection_import_batches (
    id, source, source_mode, status, api_status, message, row_count, issue_count,
    created_by_user_id, created_at, finished_at, metadata_json
  ) VALUES (
    'batch-current', 'vistos', 'vistos-komunal-preview', 'preview', 'ready', 'test', 4, 1,
    'dispatcher-1', '${new Date().toISOString()}', '${new Date().toISOString()}', '{}'
  )
`).run();
insertImportRow(sqlite, { id: "row-eligible", rowNumber: 1, rowSummary: summary() });
insertImportRow(sqlite, {
  id: "row-issue",
  rowNumber: 2,
  rowSummary: summary({ issueCount: 1, customerName: "Neověřený zákazník" }),
  issues: [{ type: "missing-address", severity: "error", message: "Chybí adresa." }]
});
insertImportRow(sqlite, {
  id: "row-monthly",
  rowNumber: 3,
  rowSummary: summary({ customerName: "Měsíční zákazník", frequency: "1x30", pickupDaysText: "pondělí lichá" })
});
insertImportRow(sqlite, {
  id: "row-tuesday",
  rowNumber: 4,
  rowSummary: summary({ customerName: "Úterní zákazník", pickupDaysText: "úterý lichá, úterý sudá" })
});

const dispatcher = { id: "dispatcher-1", name: "Dispečer Test", role: "dispecer", status: "active", active: true };
const driver = { id: "driver-1", name: "Miroslav Vašek", role: "ridic", status: "active", active: true };
const otherDriver = { id: "driver-2", name: "Jiný řidič", role: "ridic", status: "active", active: true };
const readonly = { id: "readonly-1", name: "Readonly Test", role: "readonly", status: "active", active: true };
const env = {
  SMART_ODPADY_DB: new D1Database(sqlite),
  DB_CORE: new D1Database(sqlite),
  DB_AUDIT: new D1Database(sqlite),
  DB_ARCHIVE: new D1Database(sqlite),
  AUTH_USERS_JSON: JSON.stringify([dispatcher, driver, otherDriver, readonly]),
  AUTH_SESSION_SECRET: "collection-daily-routes-test-session-secret"
};

const availableDrivers = await listCollectionDailyRouteDrivers(env);
assert.equal(availableDrivers.find((item) => item.id === driver.id)?.addressingName, "Miroslave");

async function authenticatedRequest(url, user) {
  const cookie = (await createSessionCookie(env, user)).split(";")[0];
  return new Request(url, { headers: { Cookie: cookie } });
}

// Reproduce a cached July snapshot offered for a new production route. No writes may occur.
const freshSourceTime = new Date().toISOString();
sqlite.prepare("UPDATE collection_import_batches SET created_at = ? WHERE id = 'batch-current'").run("2026-01-01T00:00:00.000Z");
const stalePreview = await previewCollectionDailyRoute(env, {routeDate: "2026-07-13", vehicleCode: "A", sourceRowIds: ["row-eligible"]});
assert.equal(stalePreview.canCreateDraft, false);
assert.equal(stalePreview.sourceFreshness.status, "stale");
const runsBeforeStaleSave = sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs").get().count;
const stopsBeforeStaleSave = sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_stops").get().count;
await assert.rejects(createCollectionDailyRouteDraft(env, dispatcher, {routeDate: "2026-07-13", vehicleCode: "A", sourceRowIds: ["row-eligible"]}), error => error.status === 409 && error.code === "collection_daily_route_snapshot_stale");
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_runs").get().count, runsBeforeStaleSave);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM collection_daily_route_stops").get().count, stopsBeforeStaleSave);
sqlite.prepare("UPDATE collection_import_batches SET created_at = ? WHERE id = 'batch-current'").run(freshSourceTime);

const preview = await previewCollectionDailyRoute(env, {
  routeDate: "2026-07-13",
  vehicleCode: "A",
  sourceBatchId: "batch-current",
  sourceRowIds: ["row-eligible", "row-issue", "row-monthly", "row-tuesday"]
});
assert.equal(preview.canCreateDraft, true);
assert.equal(preview.eligibleCount, 1);
assert.equal(preview.excludedCount, 3);
assert.equal(preview.createsOperationalRoute, false);
assert.match(preview.excludedRows.find((row) => row.sourceRowId === "row-issue").reason, /datových kontrol/);
assert.match(preview.excludedRows.find((row) => row.sourceRowId === "row-tuesday").reason, /není plánovaná na pondělí/);

const created = await createCollectionDailyRouteDraft(env, dispatcher, {
  routeDate: "2026-07-13",
  vehicleCode: "A",
  sourceBatchId: "batch-current",
  sourceRowIds: ["row-eligible", "row-issue", "row-monthly", "row-tuesday"]
});
assert.equal(created.run.status, "draft");
assert.equal(created.run.stopCount, 1);
assert.equal(created.run.excludedCount, 3);
assert.equal(created.stops[0].customerName, "Test zákazník");
assert.equal(created.stops[0].frequency, "1x7");
assert.equal(created.stops[0].pickupDaysText, "pondělí lichá, pondělí sudá (dopočteno)");
assert.equal(created.stops[0].contractNumber, "KS-001");
await assert.rejects(
  createCollectionDailyRouteDraft(env, readonly, { routeDate: "2026-07-14", vehicleCode: "A", sourceRowIds: ["row-tuesday"] }),
  (error) => error.status === 403
);
await assert.rejects(
  createCollectionDailyRouteDraft(env, dispatcher, { routeDate: "2026-07-13", vehicleCode: "A", sourceRowIds: ["row-eligible"] }),
  (error) => error.code === "collection_daily_route_already_exists"
);

sqlite.prepare("UPDATE collection_import_rows SET summary_json = ? WHERE id = 'row-eligible'")
  .run(JSON.stringify(summary({ customerName: "Později změněný zákazník" })));
const immutable = await getCollectionDailyRoute(env, dispatcher, created.run.id);
assert.equal(immutable.stops[0].customerName, "Test zákazník");
assert.equal(immutable.stops[0].sourceSummary.customerName, "Test zákazník");

const assigned = await assignCollectionDailyRouteDriver(env, dispatcher, created.run.id, {
  driverUserId: driver.id,
  idempotencyKey: "assign-driver-1"
});
assert.equal(assigned.run.driverUserId, driver.id);
assert.equal(assigned.run.driverName, driver.name);
assert.equal(assigned.run.metadata.driverAddressingName, "Miroslave");

const confirmed = await transitionCollectionDailyRoute(env, dispatcher, created.run.id, {
  action: "confirm",
  idempotencyKey: "confirm-route-1"
});
assert.equal(confirmed.run.status, "confirmed");
assert.equal((await getMyCollectionDailyRoute(env, driver)).run.id, created.run.id);

// Serialize batches, as D1 does, while allowing both requests to read a prior state.
let batchTail = Promise.resolve();
const originalBatch = D1Database.prototype.batch;
D1Database.prototype.batch = function(statements) {
  const task = batchTail.then(() => originalBatch.call(this, statements));
  batchTail = task.catch(() => {}); return task;
};
for (const reverse of [false, true]) {
  sqlite.prepare("UPDATE collection_daily_route_runs SET status='confirmed', driver_user_id=?, metadata_json='{}' WHERE id=?").run(driver.id, created.run.id);
  const calls = [
    () => transitionCollectionDailyRoute(env, driver, created.run.id, {action:'start', idempotencyKey:'race-start-'+reverse}),
    () => assignCollectionDailyRouteDriver(env, dispatcher, created.run.id, {driverUserId:otherDriver.id, idempotencyKey:'race-assign-'+reverse})
  ];
  if (reverse) calls.reverse();
  const results = await Promise.allSettled(calls.map(call=>call()));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.filter(r=>r.status==='rejected'&&r.reason.status===409).length,1);
  const raced = await getCollectionDailyRoute(env, dispatcher, created.run.id);
  if(raced.run.status==='active') assert.equal(raced.run.driverUserId, raced.run.startedByUserId);
  else assert.equal(raced.run.driverUserId,otherDriver.id);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM collection_route_mutation_guards').get().n,0);
}
console.log('Concurrent start/assignment conflicts rejected atomically in both request orders.');

sqlite.prepare("UPDATE collection_daily_route_runs SET status='active', driver_user_id=?, metadata_json='{}' WHERE id=?").run(driver.id, created.run.id);
sqlite.prepare("UPDATE collection_daily_route_stops SET status='planned' WHERE run_id=?").run(created.run.id);
const stopResults = await Promise.allSettled([
  recordCollectionDailyRouteStopEvent(env, driver, created.run.id, created.stops[0].id, {action:'done',idempotencyKey:'race-done'}),
  recordCollectionDailyRouteStopEvent(env, driver, created.run.id, created.stops[0].id, {action:'problem',reason:'closed',idempotencyKey:'race-problem'})
]);
assert.equal(stopResults.filter(r=>r.status==='fulfilled').length,1);
assert.equal(stopResults.filter(r=>r.status==='rejected'&&r.reason.status===409).length,1);

sqlite.prepare("UPDATE collection_daily_route_runs SET status='active', driver_user_id=?, metadata_json='{}' WHERE id=?").run(driver.id, created.run.id);
sqlite.prepare("UPDATE collection_daily_route_stops SET status='done' WHERE run_id=?").run(created.run.id);
const completeResults = await Promise.allSettled([
  transitionCollectionDailyRoute(env,driver,created.run.id,{action:'complete',idempotencyKey:'race-complete'}),
  recordCollectionDailyRouteStopEvent(env,dispatcher,created.run.id,created.stops[0].id,{action:'reset',idempotencyKey:'race-reset'})
]);
assert.equal(completeResults.filter(r=>r.status==='fulfilled').length,1);
assert.equal(completeResults.filter(r=>r.status==='rejected'&&r.reason.status===409).length,1);
const finalState = await getCollectionDailyRoute(env,dispatcher,created.run.id);
assert.ok(finalState.run.status!=='completed' || finalState.stops.every(stop=>stop.status!=='planned'));
console.log('Concurrent stop results and completion/reset retain consistent route state.');
