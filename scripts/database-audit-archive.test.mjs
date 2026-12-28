import { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { archivePage, archiveAudit } from "../functions/_lib/database-audit-archive.js";
import { runDatabaseCapacityMonitor, auditPressure } from "../functions/_lib/database-capacity-monitor.js";

const sql = new DatabaseSync(":memory:");
for (const path of ["0001_audit_foundation","0005_vistos_jobs_payments_audit"]) {
  sql.exec(readFileSync("migrations/modular/audit/" + path + ".sql", "utf8"));
}
sql.exec("CREATE TABLE vistos_integration_contracts (installation TEXT PRIMARY KEY, contract_json TEXT)");
sql.prepare("INSERT INTO vistos_integration_contracts VALUES (?,?)").run("kaiserservis.myvistos.com",
  JSON.stringify({capacityEvidence:{ approvedAt: "test", estimateEvidenceId: "test", domains: {audit: {maxSizeBytes: 5000000000}} }}));
const queries = [];
let measured = 4000000000;
const db = {
  prepare(query) {
    queries.push(query);
    const statement = sql.prepare(query);
    let params = [];
    return {
      bind(...args) { params = args; return this; },
      async first() { return statement.get(...params) || null; },
      async all() { return {results:statement.all(...params), meta:{size_after: measured}}; },
      async run() { return {meta:statement.run(...params)}; }
    };
  },
  async batch(statements) { return Promise.all(statements.map(s => s.run())); }
};
const objects = new Map();
let corrupt = false;
const bucket = {
  async put(key, bytes, options) {
    assert.equal(options.onlyIf.etagDoesNotMatch, "*");
    if (objects.has(key)) return null;
    objects.set(key, bytes.slice());
    return {size:bytes.length};
  },
  async get(key) {
    const bytes = objects.get(key).slice();
    if (corrupt) bytes[0] ^= 1;
    return {size:bytes.length, async arrayBuffer(){return bytes.buffer;}};
  }
};
const env = { DB_CORE:db, DB_MESSAGES:db, DB_AUDIT:db, DB_ARCHIVE:db, SMART_ODPADY_DB:db, R2_ARCHIVE:bucket };
const now = Date.parse("2026-07-25T10:00:00Z");
// The audited legacy read stamps new Date(), independently of the archive clock.
mock.timers.enable({ apis: ["Date"], now });
const originalNow = Date.now;
Date.now = () => now + 101*86400000;
for (const [size,band] of [[3999999999,null],[4000000000,"80"],[4500000000,"90"],
  [4750000000,"95"],[4999000000,"blocked"]]) assert.equal(auditPressure(size,5000000000).band,band);
assert.equal(auditPressure(1,null).level,"warning");
const tick = async scheduledTime => runDatabaseCapacityMonitor(env, {scheduledTime});
const result = await tick(now);
assert.equal(result.status, "completed");
assert.equal(result.results.filter(x=>!x.skipped).length,5);
assert.ok(result.results.some(x=>x.domain==="legacy" && x.ok && !x.skipped && x.indexInventoryDeferred));
assert.ok(result.results.filter(x=>!x.skipped).every(x=>x.payloadProbeDeferred && x.indexInventoryDeferred));
assert.equal(result.results.find(x=>x.domain==="audit").jobsCapacityBand, "80");
assert.ok(!queries.some(q=>/SUM\s*\(|COUNT\s*\(|sqlite_schema/i.test(q)));
await tick(now+900000);
assert.equal(sql.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='vistos_audit_capacity'").get().n,1);
measured = 4500000000;
await tick(now+1800000);
assert.equal(sql.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='vistos_audit_capacity'").get().n,2);
queries.length=0;
const day = await tick(Date.parse("2026-07-26T03:15:00Z"));
assert.equal(day.status, "completed");
assert.ok(queries.some(q=>/sqlite_schema/i.test(q)));
assert.ok(!queries.some(q=>/SUM\s*\(|COUNT\s*\(/i.test(q)));
assert.ok(sql.prepare("SELECT COUNT(*) n FROM database_capacity_objects").get().n>0);
assert.equal(await archivePage(db,bucket,"audit_events",now+90*86400000),0);
await assert.rejects(archivePage(db,bucket,"unrelated",now),/unknown_archive_source/);
const later = now+100*86400000;
corrupt=true;
await assert.rejects(archivePage(db,bucket,"audit_events",later),/archive_readback_mismatch/);
assert.equal(sql.prepare("SELECT COUNT(*) n FROM archive_runs").get().n,0);
corrupt=false;
const same = await Promise.all([archivePage(db,bucket,"audit_events",later),archivePage(db,bucket,"audit_events",later)]);
assert.equal(same.filter(x=>x>0).length,1);
assert.equal(objects.size,1);
const sync = sql.prepare("INSERT INTO vistos_sync_runs(id,installation,entity,mode,status,started_at) VALUES (?,'test','ServiceList','test','compared',?)");
for(let i=0;i<501;i++) sync.run(String(i),"2026-01-02 01:00:00");
sync.run("new",new Date(later).toISOString());
sql.exec("INSERT INTO vistos_integration_events(id,kind,actor,created_at) VALUES ('event','test','test','2026-01-01T00:00:00Z')");
const a = await archiveAudit(env,later);
assert.ok(a.every(x=>x.ok),JSON.stringify(a));
assert.ok(a.find(x=>x.table==="database_capacity_objects").count>0);
assert.equal(a.find(x=>x.table==="vistos_sync_runs").count,500);
assert.equal(await archivePage(db,bucket,"vistos_sync_runs",later),1);
assert.equal(await archivePage(db,bucket,"vistos_sync_runs",later),0);
assert.equal(sql.prepare("SELECT COUNT(*) n FROM vistos_sync_runs").get().n,502);
assert.ok((await archiveAudit(env,later)).every(x=>x.ok && !x.count));
for(const receipt of sql.prepare("SELECT * FROM archive_runs").all()) {
  assert.equal(receipt.deleted_rows,0);
  assert.equal(receipt.checksum_source,receipt.checksum_target);
  assert.equal(JSON.parse(new TextDecoder().decode(objects.get(receipt.id))).rows.length,receipt.transferred_rows);
}
assert.ok(!queries.some(q=>/\b(DELETE|UPDATE|DROP)\b/i.test(q)));
Date.now = originalNow;
mock.timers.reset();
console.log("Capacity bands, inventory cadence, R2 integrity, retention, race and retry passed.");
