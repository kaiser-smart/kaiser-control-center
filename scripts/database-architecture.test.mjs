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

console.log("database architecture tests: ok");

{
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE audit_events(id TEXT PRIMARY KEY,event_type TEXT,module_key TEXT,severity TEXT,idempotency_key TEXT UNIQUE,detail TEXT,metadata_json TEXT,created_at TEXT)");
  const sink = { prepare: sql => ({ bind: (...args) => ({ run: () => db.prepare(sql).run(...args) }) }) };
  const emit = (sizeBytes, databaseId = "test", day = "01") =>
    capacityMonitorTest.recordCapacityWarning(sink, { databaseId, domain: "legacy", sizeBytes,
      maxBytes: 10000, recordedAt: "2026-01-" + day + "T12:00:00Z" });
  for (const n of [8499,8500,8999,9000,9999,9000]) await emit(n);
  await emit(9500, "other");
  await emit(9000, "test", "02");
  assert.deepEqual(db.prepare("SELECT severity FROM audit_events ORDER BY rowid").all().map(row => row.severity),
    ["warning","error","error","error"]);
  assert.deepEqual(db.prepare("SELECT json_extract(metadata_json,'$.sizeBytes') AS size FROM audit_events ORDER BY rowid").all().map(row => row.size),
    [8500,9000,9500,9000]);
  db.close();
}
