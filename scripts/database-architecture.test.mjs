import assert from "node:assert/strict";
import {
  databaseAvailability,
  getAuditDatabase,
  getCoreDatabase,
  getMessagesDatabase
} from "../functions/_lib/databases.js";
import {
  capacityState,
  estimateDaysToFull,
  migrationCapacityPreflight
} from "../functions/_lib/database-capacity.js";
import { __test as capacityMonitorTest } from "../functions/_lib/database-capacity-monitor.js";
import { runCollectionRoutesSnapshotAutomation } from "../functions/_lib/collection-routes-automation-runner.js";
import { runReceivablesInvoiceSyncAutomation } from "../functions/_lib/receivables-invoice-sync-runner.js";

const env = {
  DB_CORE: { name: "core" },
  DB_MESSAGES: { name: "messages" },
  DB_AUDIT: { name: "audit" },
  DB_ARCHIVE: { name: "archive" },
  SMART_ODPADY_DB: { name: "legacy" }
};

assert.equal(getCoreDatabase(env).name, "core");
assert.equal(getMessagesDatabase(env).name, "messages");
assert.equal(getAuditDatabase(env).name, "audit");
assert.equal(databaseAvailability(env).messages.binding, "DB_MESSAGES");
assert.throws(() => getMessagesDatabase({ SMART_ODPADY_DB: env.SMART_ODPADY_DB }), /DB_MESSAGES/);

assert.equal(capacityState(6_000_000_000).level, "information");
assert.equal(capacityState(7_000_000_000).level, "warning");
assert.equal(capacityState(8_000_000_000).reduceNonEssentialLogging, true);
assert.equal(capacityState(8_500_000_000).accelerateArchive, true);
assert.equal(capacityState(9_000_000_000).criticalIncident, true);
assert.equal(capacityState(9_500_000_000).blockBulkMigrations, true);

const days = estimateDaysToFull([
  { recordedAt: "2026-07-20T00:00:00.000Z", sizeBytes: 8_000_000_000 },
  { recordedAt: "2026-07-21T00:00:00.000Z", sizeBytes: 8_500_000_000 }
]);
assert.equal(days, 3);

assert.equal(migrationCapacityPreflight({
  currentSizeBytes: 8_000_000_000,
  estimatedTableBytes: 600_000_000,
  bookmark: "bookmark",
  rollbackCommand: "restore"
}).allowed, false);

assert.equal(capacityMonitorTest.legacyDailyProbeDue(Date.parse("2026-07-25T03:15:00.000Z")), true);
assert.equal(capacityMonitorTest.legacyDailyProbeDue(Date.parse("2026-07-25T03:00:00.000Z")), false);
assert.equal(capacityMonitorTest.legacyDailyProbeDue(Date.parse("2026-07-25T15:15:00.000Z")), false);
assert.equal(migrationCapacityPreflight({
  currentSizeBytes: 5_000_000_000,
  estimatedTableBytes: 100_000_000,
  estimatedIndexBytes: 100_000_000,
  bookmark: "bookmark",
  rollbackCommand: "restore"
}).allowed, true);
assert.equal(migrationCapacityPreflight({
  currentSizeBytes: 1_000_000,
  estimatedIndexBytes: 10_000,
  indexedRowCount: 1_000_000,
  bookmark: "bookmark",
  rollbackCommand: "restore"
}).allowed, false);

let legacyCalls = 0;
const blocked = await runCollectionRoutesSnapshotAutomation({
  SMART_ODPADY_DB: {
    prepare() {
      legacyCalls += 1;
      throw new Error("Kapacitní pojistka nesmí zapisovat.");
    }
  },
  D1_CAPACITY_BLOCK_BULK_WRITES: "true"
}, { scheduledTime: Date.parse("2026-07-25T10:00:00.000Z") });
assert.equal(blocked.status, "blocked");
assert.equal(blocked.capacityGuard, true);
assert.equal(legacyCalls, 0);

const blockedReceivables = await runReceivablesInvoiceSyncAutomation({
  SMART_ODPADY_DB: {
    prepare() {
      legacyCalls += 1;
      throw new Error("Kapacitní pojistka nesmí zapisovat.");
    }
  },
  D1_CAPACITY_BLOCK_BULK_WRITES: "true"
}, { scheduledTime: Date.parse("2026-07-25T10:30:00.000Z") });
assert.equal(blockedReceivables.status, "blocked");
assert.equal(blockedReceivables.capacityGuard, true);
assert.equal(legacyCalls, 0);

// Scheduled capacity monitoring must not execute unbounded payload probes.
const { runDatabaseCapacityMonitor } = await import("../functions/_lib/database-capacity-monitor.js");
const queries = [];
const fakeDb = {
  prepare(sql) {
    queries.push(sql);
    return {
      bind() { return this; },
      async all() { return { results: [], meta: { size_after: 1000000 } }; },
      async run() { return {}; }
    };
  },
  async batch() { return []; }
};
const monitorEnv = { DB_CORE: fakeDb, DB_MESSAGES: fakeDb, DB_AUDIT: fakeDb, DB_ARCHIVE: fakeDb, SMART_ODPADY_DB: fakeDb };
const monitored = await runDatabaseCapacityMonitor(monitorEnv, { scheduledTime: Date.parse("2026-07-25T10:00:00.000Z") });
assert.equal(monitored.status, "completed");
assert.equal(monitored.results.filter(x => !x.skipped).length, 4);
assert.ok(monitored.results.filter(x => !x.skipped).every(x => x.payloadProbeDeferred && x.indexInventoryDeferred));
assert.ok(!queries.some(sql => /SUM\s*\(|COUNT\s*\(|sqlite_schema/i.test(sql)));
queries.length = 0;
const daily = await runDatabaseCapacityMonitor(monitorEnv, { scheduledTime: Date.parse("2026-07-25T03:15:00.000Z") });
assert.equal(daily.status, "completed");
assert.ok(queries.some(sql => /sqlite_schema/i.test(sql)));
assert.ok(!queries.some(sql => /SUM\s*\(|COUNT\s*\(/i.test(sql)));
console.log("database architecture tests: ok");
