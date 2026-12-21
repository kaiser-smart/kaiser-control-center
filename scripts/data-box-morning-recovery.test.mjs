import assert from "node:assert/strict";
import { test } from "node:test";
import { withDataBoxSyncLease, recoverDataBoxSync } from "../workers/data-box-sync-recovery.js";
const NOW = Date.parse("2026-12-22T07:05:00Z");
function fixture() {
  const values = new Map(); let seq = 0;
  const bucket = {
    async get(key) { const row = values.get(key); return row ? { etag: row.etag, async json() { return JSON.parse(row.body); } } : null; },
    async put(key, body, { onlyIf = {} } = {}) {
      const row = values.get(key);
      if (onlyIf.etagDoesNotMatch === "*" && row) return null;
      if (onlyIf.etagMatches && onlyIf.etagMatches !== row?.etag) return null;
      const result = { etag: String(++seq), body }; values.set(key, result); return { etag: result.etag };
    }
  };
  const env = { SMART_ODPADY_DOCUMENTS: bucket };
  const report = { checkedAt: new Date(NOW).toISOString(), runDate: "2026-12-22", status: "waiting", active: false, issues: ["scheduler_stale"], latestAttemptAt: "2026-12-22T06:00:00Z", mailboxes: [{ id: "active" }] };
  return { env, values, bucket, report, async seed(changes = {}) { await bucket.put("monitoring/data-box-plus/latest.json", JSON.stringify({ ...report, ...changes })); } };
}
test("a stale verified morning report permits one supported sync, even when two checks race", async () => {
  const f = fixture(); await f.seed(); let calls = 0;
  const task = async () => { calls++; return { status: "partial", syncRunId: "real-summary" }; };
  const results = await Promise.all([recoverDataBoxSync(f.env, task, { now: NOW }), recoverDataBoxSync(f.env, task, { now: NOW })]);
  assert.equal(calls, 1); assert.ok(results.some(r => r.status === "partial"));
  await recoverDataBoxSync(f.env, task, { now: NOW + 300000 }); assert.equal(calls, 1);
});
test("no recovery for an active job, unavailable audit, stale evidence, fresh attempt, empty scope or outside 08:00", async () => {
  for (const changes of [{ active: true }, { status: "unverifiable" }, { checkedAt: "2026-12-22T06:00:00Z" }, { latestAttemptAt: "2026-12-22T07:00:00Z" }, { mailboxes: [] }, { runDate: "2026-12-21" }]) {
    const f = fixture(); await f.seed(changes);
    const r = await recoverDataBoxSync(f.env, () => { throw new Error("must not sync"); }, { now: NOW }); assert.equal(r.status, "not_needed");
  }
  const f = fixture(); await f.seed();
  assert.equal((await recoverDataBoxSync(f.env, () => { throw new Error("must not sync"); }, { now: NOW + 3600000 })).status, "not_due");
});
test("normal scheduled sync and recovery use the same lease and cannot overlap", async () => {
  const f = fixture(); await f.seed();
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const normal = withDataBoxSyncLease(f.env, async () => { started(); await held; return { status: "success" }; }, { now: NOW });
  await entered;
  const r = await recoverDataBoxSync(f.env, () => { throw new Error("duplicate"); }, { now: NOW }); assert.equal(r.status, "already_running");
  release(); await normal;
  assert.equal((await recoverDataBoxSync(f.env, () => { throw new Error("duplicate"); }, { now: NOW + 300000 })).status, "recent_attempt");
});
test("a crashed lease expires, but a recorded uncertain daily recovery never repeats", async () => {
  const f = fixture(); await f.seed();
  await f.bucket.put("monitoring/data-box-plus/sync-lease.json", JSON.stringify({ leaseUntil: NOW - 1, lastAttemptAt: "2026-12-22T06:00:00Z" }));
  let calls = 0;
  const task = async () => { calls++; throw new Error("uncertain"); };
  assert.equal((await recoverDataBoxSync(f.env, task, { now: NOW })).status, "uncertain");
  await f.seed({ checkedAt: new Date(NOW + 46 * 60000).toISOString() });
  assert.equal((await recoverDataBoxSync(f.env, task, { now: NOW + 46 * 60000 })).status, "duplicate_prevented");
  assert.equal(calls, 1);
});
test("recovery fails closed if private storage is not available", async () => {
  await assert.rejects(() => withDataBoxSyncLease({}, () => { throw new Error("duplicate"); }), /sync_lease_storage_missing/);
});
