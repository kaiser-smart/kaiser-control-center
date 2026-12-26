import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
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

// S13 uses an independent in-memory database, never the archive fixture.
{
  const alerts = new DatabaseSync(":memory:");
  try {
    alerts.exec(readFileSync("migrations/modular/audit/0001_audit_foundation.sql", "utf8"));
    const adapter = {
      prepare(query) {
        const statement = alerts.prepare(query);
        return { bind: (...args) => ({ run: () => statement.run(...args) }) };
      },
      batch(items) {
        alerts.exec("BEGIN");
        try { for (const item of items) item.run(); alerts.exec("COMMIT"); }
        catch (error) { alerts.exec("ROLLBACK"); throw error; }
      }
    };
    let seq = 0;
    const save = (tick, sizeBytes, domain = "core", verified = true, dbId = domain, record = String(++seq)) =>
      capacityMonitorTest.persistSnapshot(adapter, {
        id: record, domain, databaseId: dbId, name: domain, sizeBytes, maxBytes: 10000,
        percent: sizeBytes / 100, level: "test", growthBytes24h: 0, estimatedDaysToFull: null,
        pageCount: 1, freePageCount: 0, recordedAt: new Date(Date.UTC(2026, 11, 26, 23, tick * 15)).toISOString()
      }, [], verified);
    const events = () => Array.from(alerts.prepare("SELECT metadata_json FROM audit_events WHERE event_type = 'database_capacity_crossing' ORDER BY rowid").all())
      .map(row => { const m = JSON.parse(row.metadata_json); return m.domain + ":" + m.threshold; });
    await save(0, 8499);
    await save(1, 8500);
    await save(1, 8500);
    await save(2, 8999);
    await save(3, 9000);
    await save(4, 9100);
    await save(2, 9900);
    assert.deepEqual(events(), ["core:85", "core:90"]);
    await save(5, 8800);
    await save(6, 9001);
    await save(7, 8400);
    await save(8, 9200);
    assert.deepEqual(events().slice(2), ["core:90", "core:85", "core:90"]);
    await save(8, 9700, "archive");
    await save(9, 8700, "core", true, "replacement");
    await save(9, 9600, "audit", false);
    assert.deepEqual(events().slice(5), ["archive:85", "archive:90", "core:85"]);
    await assert.rejects(save(10, 9300, "messages", true, "messages", "1"), /UNIQUE/);
    assert.equal(events().length, 8);
  } finally { alerts.close(); }
}

console.log("database architecture tests: ok");
