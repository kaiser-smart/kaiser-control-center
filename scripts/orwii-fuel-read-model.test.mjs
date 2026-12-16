import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fuelDayStartUtc, fuelLocalDay, fuelPeriodRange } from "../functions/_lib/fuel-calendar.js";
import { readOrwiiFuelReport, readOrwiiFuelTransactions, exportOrwiiFuelCsv } from "../functions/_lib/orwii-fuel-read-model.js";
import { onRequestGet as exportApi } from "../functions/api/fleet/orwii-fuel/export.js";
import { onRequestGet as transactionsApi } from "../functions/api/fleet/orwii-fuel/transactions.js";
import { bindSmartConnectorActor } from "../functions/_lib/smart-connector-actor.js";

class D1 {
  constructor() { this.db = new DatabaseSync(":memory:"); this.sessions = []; }
  withSession(mode) { this.sessions.push(mode); return this; }
  prepare(sql) {
    const statement = args => ({ bind: (...values) => statement(values), all: async () => ({ success: true, results: this.db.prepare(sql).all(...args) }), first: async () => this.db.prepare(sql).get(...args) || null, run: async () => ({ success: true, meta: this.db.prepare(sql).run(...args) }) });
    return statement([]);
  }
  async batch(statements) {
    this.db.exec("BEGIN");
    try { const values = []; for (const statement of statements) values.push(await statement.all()); this.db.exec("COMMIT"); return values; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
}
const now = new Date("2026-12-15T12:00:00Z");
function fixture() {
  const archive = new D1(), audit = new D1();
  const migration = readFileSync(new URL("../migrations/0033_create_orwii_fuel_sync.sql", import.meta.url), "utf8");
  const split = migration.indexOf("CREATE TABLE IF NOT EXISTS fleet_orwii_fuel_sync_runs");
  archive.db.exec(migration.slice(0, split)); audit.db.exec(migration.slice(split));
  archive.db.exec(readFileSync(new URL("../migrations/modular/archive/20261215_orwii_read_revision.sql", import.meta.url), "utf8"));
  audit.db.prepare("INSERT INTO fleet_orwii_fuel_sync_runs(id,status,started_at,finished_at,requested_from,requested_to) VALUES(?,?,?,?,?,?)").run("run-1", "completed", "2026-12-15T11:17:00.000Z", "2026-12-15T11:18:00.000Z", "2026-12-12", "2026-12-15");
  return { DB_ARCHIVE: archive, DB_AUDIT: audit };
}
function insert(env, id, fields = {}) {
  const row = { external_id: id, occurred_at: "2026-12-15T10:00:00.000Z", fuel_type: "Nafta", liters: 1.25, unit_price: 10, total_price: null, match_status: "unmatched", source_payload_json: JSON.stringify({ vehicle: { name: "ŽLUTÝ vůz" }, driver: { id: "private-id", name: "Soukromá osoba" }, driverIdentifierValue: "private-chip" }), updated_at: "2026-12-15T11:17:30.000Z", ...fields };
  env.DB_ARCHIVE.db.prepare(`INSERT INTO fleet_orwii_fuel_transactions(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
}

function assign(env, id, fields = {}) {
  if (!env.DB_CORE) {
    env.DB_CORE = new D1(); env.ORWII_IDENTITY_ACCOUNT_ID = "synthetic-account";
    env.DB_CORE.db.exec(readFileSync(new URL("../migrations/modular/core/0012_fleet_fuel_identity_assignments.sql", import.meta.url), "utf8"));
    env.DB_CORE.db.exec("INSERT INTO fleet_fuel_identity_scopes(source,account_id,version) VALUES('orwii','synthetic-account',0)");
  }
  const row = { id, source: "orwii", account_id: "synthetic-account", external_system: "orwii_vehicle_id", external_key: "synthetic-vehicle", target_type: "vehicle", target_id: "vistos-1", valid_from: "2026-01-01T00:00:00.000Z", valid_to: null,
    evidence_id: "PRIVATE evidence must not appear", confirmed_by_user_id: "PRIVATE actor", confirmed_at: "2026-12-15T11:00:00.000Z", updated_by_user_id: "PRIVATE actor", updated_at: "2026-12-15T11:00:00.000Z", ...fields };
  env.DB_CORE.db.prepare(`INSERT INTO fleet_fuel_identity_assignments(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
  env.DB_CORE.db.exec("UPDATE fleet_fuel_identity_scopes SET version=version+1 WHERE source='orwii' AND account_id='synthetic-account'");
}

test("Prague days include midnight boundaries and 23/25-hour DST days", () => {
  assert.equal(fuelLocalDay("2026-12-14T23:00:00.000Z"), "2026-12-15");
  assert.equal(fuelLocalDay("2026-07-14T22:00:00.000Z"), "2026-07-15");
  assert.equal(fuelDayStartUtc("2026-03-29"), "2026-03-28T23:00:00.000Z");
  assert.equal(Date.parse(fuelDayStartUtc("2026-03-30")) - Date.parse(fuelDayStartUtc("2026-03-29")), 23 * 3600000);
  assert.equal(Date.parse(fuelDayStartUtc("2026-10-26")) - Date.parse(fuelDayStartUtc("2026-10-25")), 25 * 3600000);
  assert.equal(fuelPeriodRange("7d", new Date("2026-12-31T23:30:00Z")).from, "2026-12-26");
  assert.throws(() => fuelDayStartUtc("2026-02-30"));
});

test("server summaries and complete export agree across more than 500 rows in separate databases", async () => {
  const env = fixture();
  for (let i = 0; i < 1203; i++) insert(env, `fuel-${String(i).padStart(4, "0")}`);
  const first = await readOrwiiFuelReport(env, { period: "today", now, limit: 500 });
  assert.equal(first.recentTransactions.length, 500); assert.equal(first.pagination.total, 1203);
  assert.equal(first.summary.liters, 1503.75); assert.equal(first.summary.totalCost, 15037.5);
  assert.equal(first.freshness.stale, false); assert.equal(first.byDay[0].key, "2026-12-15");
  assert.equal(first.fuelTypes[0], "Nafta"); assert.ok(env.DB_ARCHIVE.sessions.includes("first-primary")); assert.ok(env.DB_AUDIT.sessions.includes("first-primary"));
  assert.ok(!JSON.stringify(first).includes("Soukromá osoba")); assert.ok(!JSON.stringify(first).includes("private-chip")); assert.ok(!JSON.stringify(first).includes("source_payload_json"));
  const second = await readOrwiiFuelReport(env, { period: "today", now, limit: 500, cursor: first.pagination.nextCursor });
  const third = await readOrwiiFuelReport(env, { period: "today", now, limit: 500, cursor: second.pagination.nextCursor });
  assert.equal(third.recentTransactions.length, 203); assert.equal(third.pagination.nextCursor, null);
  assert.equal(new Set([...first.recentTransactions, ...second.recentTransactions, ...third.recentTransactions].map(row => row.externalId)).size, 1203);
  const result = await exportOrwiiFuelCsv(env, { period: "today", now });
  assert.equal(result.count, 1203); assert.equal(result.csv.trimEnd().split("\r\n").length, 1204); assert.deepEqual(result.summary, first.summary);
});

test("Prague period and hourly grouping use the same local day at DST and midnight", async () => {
  const env = fixture();
  insert(env, "before", { occurred_at: "2026-03-28T22:59:59.999Z" });
  insert(env, "start", { occurred_at: "2026-03-28T23:00:00.000Z" });
  insert(env, "last", { occurred_at: "2026-03-29T21:59:59.999Z" });
  insert(env, "after", { occurred_at: "2026-03-29T22:00:00.000Z" });
  const report = await readOrwiiFuelReport(env, { period: "today", now: new Date("2026-03-29T12:00:00Z") });
  assert.equal(report.summary.transactionCount, 2); assert.equal(report.byDay.length, 1); assert.equal(report.byDay[0].key, "2026-03-29");
  assert.deepEqual(report.recentTransactions.map(row => row.externalId), ["last", "start"]);
});

test("filters apply to total, rows and export; Czech and wildcard text is literal", async () => {
  const env = fixture();
  insert(env, "one", { match_status: "unmatched", orwii_vehicle_id: "synthetic-vehicle", license_plate: "50%_AB" });
  assign(env, "private-assignment-id");
  insert(env, "two", { fuel_type: "AdBlue" });
  const report = await readOrwiiFuelReport(env, { now, search: "žlutý", status: "matched", fuelType: "Nafta" });
  assert.equal(report.summary.transactionCount, 1); assert.equal(report.byVehicle[0].key, "vistos-1");
  assert.equal((await readOrwiiFuelReport(env, { now, search: "%_" })).summary.transactionCount, 1);
  assert.equal((await readOrwiiFuelReport(env, { now, search: "ž".repeat(80) })).summary.transactionCount, 0);
  const exported = await exportOrwiiFuelCsv(env, { now, search: "žlutý", status: "matched", fuelType: "Nafta" });
  assert.equal(exported.count, 1); assert.equal(exported.summary.liters, report.summary.liters);
});

test("documented projection drives matching, vehicle totals, paging and export without rewriting legacy rows", async () => {
  const env = fixture();
  assign(env, "private-assignment-id");
  for (let i = 0; i < 503; i++) insert(env, `confirmed-${String(i).padStart(4, "0")}`, { orwii_vehicle_id: "synthetic-vehicle", match_status: "unmatched", liters: 10 });
  insert(env, "legacy-only", { orwii_vehicle_id: "other-source", match_status: "matched", matched_vehicle_id: "legacy-tcars", liters: 99 });
  const report = await readOrwiiFuelReport(env, { now, status: "matched", limit: 500, includePerson: true });
  assert.equal(report.summary.transactionCount, 503); assert.equal(report.summary.matchedCount, 503); assert.equal(report.summary.liters, 5030);
  assert.equal(report.byVehicle[0].key, "vistos-1"); assert.equal(report.byVehicle[0].liters, 5030);
  assert.equal(report.recentTransactions[0].matchStatus, "matched"); assert.equal(report.recentTransactions[0].legacyMatch.status, "unmatched");
  assert.equal(report.recentTransactions[0].historicalIdentityVerified, true);
  const next = await readOrwiiFuelReport(env, { now, status: "matched", limit: 500, includePerson: true, cursor: report.pagination.nextCursor });
  assert.equal(next.recentTransactions.length, 3); assert.equal(next.pagination.hasMore, false);
  const unconfirmed = await readOrwiiFuelReport(env, { now, status: "unmatched" });
  assert.deepEqual(unconfirmed.recentTransactions.map(row => row.externalId), ["legacy-only"]);
  assert.equal(unconfirmed.byVehicle.length, 0);
  const exported = await exportOrwiiFuelCsv(env, { now, status: "matched", snapshot: report.pagination.snapshot });
  assert.equal(exported.count, 503); assert.deepEqual(exported.summary, report.summary);
  assert.ok(exported.csv.includes('"unmatched";"";"matched";"vistos-1"'));
  assert.ok(!exported.csv.includes("legacy-only"));
  const publicReport = await readOrwiiFuelReport(env, { now });
  assert.ok(!JSON.stringify(publicReport).includes("PRIVATE")); assert.ok(!JSON.stringify(publicReport).includes("private-assignment-id"));
  assert.ok(!JSON.stringify(publicReport).includes("Soukromá osoba"));
  assert.equal(env.DB_ARCHIVE.db.prepare("SELECT COUNT(*) AS n FROM fleet_orwii_fuel_transactions WHERE match_status='unmatched'").get().n, 503);
});

test("chip transfer and conflicting signals change vehicle projection while person confirmation is independent", async () => {
  const env = fixture();
  assign(env, "vehicle-before", { external_system: "orwii_fuel_chip", external_key: "chip1", target_id: "vistos-old", valid_to: "2026-12-15T10:00:00.000Z" });
  assign(env, "vehicle-after", { external_system: "orwii_fuel_chip", external_key: "chip1", target_id: "vistos-new", valid_from: "2026-12-15T10:00:00.000Z" });
  assign(env, "person", { external_system: "orwii_driver_id", external_key: "private-id", target_type: "person", target_id: "synthetic-person" });
  insert(env, "before", { occurred_at: "2026-12-15T09:59:59.999Z", fuel_chip_id: "CHIP-1" });
  insert(env, "after", { occurred_at: "2026-12-15T10:00:00.000Z", fuel_chip_id: "CHIP-1" });
  insert(env, "conflict", { fuel_chip_id: "CHIP-1", orwii_vehicle_id: "synthetic-vehicle" });
  assign(env, "contradiction", { target_id: "vistos-other" });
  const report = await readOrwiiFuelReport(env, { now, includePerson: true });
  const byId = Object.fromEntries(report.recentTransactions.map(row => [row.externalId, row]));
  assert.equal(byId.before.matchedVehicleId, "vistos-old"); assert.equal(byId.after.matchedVehicleId, "vistos-new");
  assert.equal(byId.conflict.matchStatus, "ambiguous"); assert.equal(byId.conflict.matchedVehicleId, "");
  assert.equal(byId.conflict.personIdentity.status, "matched"); assert.equal(byId.conflict.personIdentity.targetId, "synthetic-person");
  assert.equal(report.summary.matchedCount, 2); assert.equal(report.summary.ambiguousCount, 1);
  assert.deepEqual(new Set(report.byVehicle.map(row => row.key)), new Set(["vistos-old", "vistos-new"]));
});

test("source, identity and filter changes reject the displayed export snapshot", async () => {
  const env = fixture(); assign(env, "confirmed"); insert(env, "one", { orwii_vehicle_id: "synthetic-vehicle" });
  const report = await readOrwiiFuelReport(env, { now, includePerson: true });
  await exportOrwiiFuelCsv(env, { now, snapshot: report.pagination.snapshot });
  await assert.rejects(exportOrwiiFuelCsv(env, { now, fuelType: "Nafta", snapshot: report.pagination.snapshot }), { code: "orwii_snapshot_changed" });
  env.DB_CORE.db.exec("UPDATE fleet_fuel_identity_scopes SET version=version+1");
  await assert.rejects(exportOrwiiFuelCsv(env, { now, snapshot: report.pagination.snapshot }), { code: "orwii_snapshot_changed" });
  const updated = await readOrwiiFuelReport(env, { now });
  env.DB_ARCHIVE.db.exec("UPDATE fleet_orwii_fuel_transactions SET liters=12");
  await assert.rejects(exportOrwiiFuelCsv(env, { now, snapshot: updated.pagination.snapshot }), { code: "orwii_snapshot_changed" });
});

test("unsafe numeric source person IDs are not converted into apparently exact identities", async () => {
  const env = fixture();
  assign(env, "person", { external_system: "orwii_driver_id", external_key: "9007199254740992", target_type: "person", target_id: "synthetic-person" });
  insert(env, "unsafe-number", { source_payload_json: '{"driver":{"id":9007199254740993,"name":"Syntetická osoba"}}' });
  insert(env, "exact-string", { source_payload_json: '{"driver":{"id":"9007199254740992","name":"Syntetická osoba"}}' });
  const report = await readOrwiiFuelReport(env, { now, includePerson: true });
  const rows = Object.fromEntries(report.recentTransactions.map(row => [row.externalId, row]));
  assert.equal(rows["unsafe-number"].sourcePerson.externalId, "");
  assert.equal(rows["unsafe-number"].personIdentity.status, "unmatched");
  assert.equal(rows["exact-string"].personIdentity.status, "matched");
});

test("a source mutation between bounded scan pages aborts all totals and export", async () => {
  const env = fixture();
  for (let i = 0; i < 501; i++) insert(env, `row-${i}`);
  const batch = env.DB_ARCHIVE.batch.bind(env.DB_ARCHIVE); let calls = 0;
  env.DB_ARCHIVE.batch = async statements => {
    const result = await batch(statements);
    if (++calls === 1) env.DB_ARCHIVE.db.exec("UPDATE fleet_orwii_fuel_transactions SET liters=50 WHERE external_id='row-1'");
    return result;
  };
  await assert.rejects(readOrwiiFuelReport(env, { now }), { code: "orwii_snapshot_changed" });
  calls = 0;
  await assert.rejects(exportOrwiiFuelCsv(env, { now }), { code: "orwii_snapshot_changed" });
});

test("changed filters, source data and sync state invalidate a cursor without a partial success", async () => {
  const env = fixture(); insert(env, "one"); insert(env, "two");
  const page = await readOrwiiFuelReport(env, { now, limit: 1 });
  await assert.rejects(readOrwiiFuelReport(env, { now, limit: 1, cursor: page.pagination.nextCursor, status: "matched" }), { code: "orwii_cursor_filter_changed" });
  env.DB_ARCHIVE.db.prepare("UPDATE fleet_orwii_fuel_transactions SET liters=999 WHERE external_id='one'").run();
  await assert.rejects(readOrwiiFuelReport(env, { now, limit: 1, cursor: page.pagination.nextCursor }), { code: "orwii_snapshot_changed" });
  insert(env, "three");
  await assert.rejects(readOrwiiFuelReport(env, { now, limit: 1, cursor: page.pagination.nextCursor }), { code: "orwii_snapshot_changed" });
  env.DB_AUDIT.db.prepare("UPDATE fleet_orwii_fuel_sync_runs SET status='running'").run();
  await assert.rejects(exportOrwiiFuelCsv(env, { now }), { code: "orwii_sync_in_progress" });
  await assert.rejects(readOrwiiFuelReport(env, { now, limit: 501 }), { code: "orwii_query_invalid" });
  await assert.rejects(readOrwiiFuelReport(env, { now, cursor: "bad" }), { code: "orwii_query_invalid" });
});

test("unpriced, missing identity and no completed import remain explicit", async () => {
  const env = fixture(); insert(env, "unknown", { unit_price: null, liters: 5 }); env.DB_AUDIT.db.exec("DELETE FROM fleet_orwii_fuel_sync_runs");
  const report = await readOrwiiFuelReport(env, { now });
  assert.equal(report.summary.totalCost, null); assert.equal(report.recentTransactions[0].totalPrice, null);
  assert.equal(report.freshness.lastSuccessAt, null); assert.equal(report.freshness.stale, true);
  assert.equal(report.recentTransactions[0].historicalIdentityVerified, false);
});

test("public read ignores person query injection and export checks server permission", async () => {
  const env = fixture(); insert(env, "one");
  env.DB_CORE = { prepare(sql) {
    const scopeQuery = sql.replace(/\s+/g, " ").trim() === "SELECT id, user_id, manager_id FROM employee_cards ORDER BY id";
    if (!/\busers\b/i.test(sql) && !scopeQuery) throw new Error("must not inspect personal fuel data");
    return { all: async () => ({ results: [] }) };
  } };
  const user = { id: "read-only-test", name: "Test", role: "readonly", active: true, status: "active" };
  env.AUTH_USERS_JSON = JSON.stringify([user]);
  const request = new Request("https://smart-odpady.ai/api/fleet/orwii-fuel/transactions?period=all&includePerson=true");
  bindSmartConnectorActor(request, { userId: user.id, scopes: ["smart:read"] });
  const response = await transactionsApi({ request, env });
  assert.equal(response.status, 200); assert.ok(!(await response.text()).includes("Soukromá osoba"));
  const exportRequest = new Request("https://smart-odpady.ai/api/fleet/orwii-fuel/export");
  bindSmartConnectorActor(exportRequest, { userId: user.id, scopes: ["smart:read"] });
  assert.equal((await exportApi({ request: exportRequest, env })).status, 403);
});
