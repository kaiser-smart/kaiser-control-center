import assert from "node:assert/strict";
import test from "node:test";
import { classifyVistosLeadHubSyncHealth as health } from "../functions/_lib/vistos-leadhub-sync-health.js";
import { readVistosLeadHubProfileSyncStatus } from "../functions/_lib/vistos-leadhub-profile-sync.js";

const now = Date.parse("2026-01-02T12:00:00.000Z");
const iso = offset => new Date(now + offset).toISOString();
const fixture = patch => ({
  syncStatus: "ACTIVE", lastSuccessfulAt: iso(-60_000),
  capturedCheckpoint: iso(-60_000), appliedCheckpoint: iso(-60_000),
  pending: 0, identityChecksPending: 0, quarantinedProfiles: 0, profileReadRejectedRecords: 0,
  recordRetries: { pending: 0, quarantined: 0 }, csvBatch: null,
  writerLock: { active: false }, subscriptionsWriteEnabled: false, messagesEnabled: false,
  lastFailureCurrent: false, ...patch
});
test("fresh idle run with applied checkpoint is healthy", () => {
  const result = health(fixture(), now);
  assert.equal(result.state, "HEALTHY");
  assert.equal(result.deliveryComplete, true);
  assert.equal(result.alertRecommended, false);
});
test("active queue is work, not an outage or delivery confirmation", () => {
  const result = health(fixture({ pending: 68, appliedCheckpoint: iso(-86_400_000),
    writerLock: { active: true, phase: "PROCESSING", startedAt: iso(-10_000), expiresAt: iso(90_000) } }), now);
  assert.equal(result.state, "WORKING");
  assert.equal(result.alertRecommended, false);
  assert.equal(result.deliveryComplete, false);
});
for (const [field, patch] of [
  ["identity queue", { identityChecksPending: 1 }],
  ["record retry", { recordRetries: { pending: 1, quarantined: 0 } }],
  ["CSV reservations", { csvBatch: { counts: { RESERVED: 1, CHECKED: 0, QUARANTINED: 0 } } }],
  ["CSV checked but not adopted", { csvBatch: { counts: { RESERVED: 0, CHECKED: 1, QUARANTINED: 0 } } }]
]) test(field + " prevents delivery completion", () => {
  assert.equal(health(fixture(patch), now).state, "WORKING");
  assert.equal(health(fixture(patch), now).deliveryComplete, false);
});
for (const [patch, code] of [
  [{ quarantinedProfiles: 10 }, "IDENTITIES_QUARANTINED"],
  [{ recordRetries: { pending: 0, quarantined: 1 } }, "RETRIES_QUARANTINED"],
  [{ profileReadRejectedRecords: 1 }, "PROFILE_READ_REJECTIONS"],
  [{ csvBatch: { counts: { RESERVED: 0, CHECKED: 0, QUARANTINED: 1 } } }, "CSV_QUARANTINED"],
  [{ appliedCheckpoint: null }, "CHECKPOINT_NOT_APPLIED"]
]) test(code + " requires review despite a fresh successful run", () => {
  const result = health(fixture(patch), now);
  assert.equal(result.state, "REVIEW");
  assert.equal(result.alertRecommended, true);
  assert.ok(result.reasonCodes.includes(code));
  assert.equal(result.deliveryComplete, false);
});
for (const [patch, code] of [
  [{ lastSuccessfulAt: iso(-900_000) }, "LAST_SUCCESS_STALE"],
  [{ capturedCheckpoint: iso(-900_000) }, "SOURCE_CAPTURE_STALE"],
  [{ lastSuccessfulAt: null }, "LAST_SUCCESS_UNVERIFIED"],
  [{ lastSuccessfulAt: iso(31_000) }, "LAST_SUCCESS_UNVERIFIED"],
  [{ capturedCheckpoint: "nonsense" }, "SOURCE_CAPTURE_UNVERIFIED"],
  [{ lastFailureCurrent: true }, "LATEST_ATTEMPT_FAILED"],
  [{ syncStatus: "BLOCKED" }, "RUN_STATUS_UNVERIFIED"],
  [{ safetyIncident: { code: "private-message@example.test" } }, "SAFETY_INCIDENT"],
  [{ subscriptionsWriteEnabled: true }, "SAFETY_FLAGS_UNVERIFIED"],
  [{ messagesEnabled: undefined }, "SAFETY_FLAGS_UNVERIFIED"],
  [{ totals: { messagesSent: 1 } }, "SAFETY_COUNTER_NONZERO"],
  [{ lastRunSummary: { restoredSubscriptions: 1 } }, "SAFETY_COUNTER_NONZERO"],
  [{ pending: -1 }, "COUNTS_UNVERIFIED"],
  [{ pending: "1" }, "COUNTS_UNVERIFIED"],
  [{ recordRetries: {} }, "COUNTS_UNVERIFIED"]
]) test(code + " blocks false healthy state", () => {
  const result = health(fixture(patch), now);
  assert.equal(result.state, "BLOCKED");
  assert.equal(result.alertRecommended, true);
  assert.ok(result.reasonCodes.includes(code));
  assert.equal(result.deliveryComplete, false);
});
test("writer expiry permits quiet recovery before alert, not a replay", () => {
  const status = fixture({ writerLock: { active: true, phase: "PROCESSING",
    startedAt: iso(-300_000), expiresAt: iso(-120_000) } });
  assert.equal(health(status, now).state, "WORKING");
  assert.ok(health(status, now + 60_000).reasonCodes.includes("WRITER_RECOVERY_OVERDUE"));
});
test("explicit recovery backoff and alarm grace are respected", () => {
  const status = fixture({ writerLock: { active: true, phase: "RECOVERY_RETRY",
    expiresAt: iso(-500_000), nextAttemptAt: iso(60_000) } });
  assert.equal(health(status, now).state, "WORKING");
  assert.equal(health(status, now + 119_999).state, "WORKING");
  assert.ok(health(status, now + 120_000).reasonCodes.includes("WRITER_RECOVERY_OVERDUE"));
});
test("legacy lock uses ten minute quiet period and alarm grace", () => {
  const status = fixture({ writerLock: { active: true, startedAt: iso(-600_000) } });
  assert.equal(health(status, now).state, "WORKING");
  assert.ok(health(status, now + 60_000).reasonCodes.includes("WRITER_RECOVERY_OVERDUE"));
});
test("a refreshed legacy recovery claim is not mistaken for an overdue old writer", () => {
  const status = fixture({ writerLock: { active: true, phase: "RECONCILING",
    startedAt: iso(-3_600_000), recoveryDue: false } });
  assert.equal(health(status, now).state, "WORKING");
  assert.equal(health(status, now).alertRecommended, false);
});
test("unknown writer timing is not healthy", () => {
  assert.ok(health(fixture({ writerLock: { active: true } }), now).reasonCodes.includes("WRITER_TIMING_UNVERIFIED"));
});
test("missing initialization is explicit", () => {
  assert.deepEqual(health({ reason: "not_initialized" }, now).reasonCodes, ["NOT_INITIALIZED"]);
});
test("evaluation omits identifiers, arbitrary errors and customer data and does not mutate", () => {
  const input = fixture({ pending: 2, safetyIncident: { code: "SECRET_SENTINEL" },
    lastConfirmedContact: { contactId: "SECRET_CONTACT" }, csvBatch: null,
    profiles: { hidden: { email: "private@example.test" } } });
  const before = structuredClone(input);
  const freeze = value => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
  const result = health(freeze(input), now);
  assert.deepEqual(input, before);
  for (const secret of ["SECRET", "private@example.test", "contactId", '"profiles":']) assert.ok(!JSON.stringify(result).includes(secret));
});
test("status adds health from the same read-only R2 snapshot without provider requests", async () => {
  const current = new Date(Date.now() - 60_000).toISOString();
  const state = { status: "ACTIVE", checkpoint: current, appliedCheckpoint: current,
    pending: [], lastRun: { status: "completed", finishedAt: current } };
  const reads = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("No provider request allowed"); };
  try {
    const status = await readVistosLeadHubProfileSyncStatus({ R2_ARCHIVE: {
      async get(key) {
        reads.push(key);
        return key.endsWith("/state.json") ? { json: async () => structuredClone(state) } : null;
      },
      put() { throw new Error("No R2 mutation allowed"); },
      delete() { throw new Error("No R2 mutation allowed"); }
    } });
    assert.equal(status.monitoring.state, "HEALTHY");
    assert.equal(status.monitoring.deliveryComplete, true);
    assert.equal(reads.length, 4);
    assert.deepEqual(state.pending, []);
    const empty = await readVistosLeadHubProfileSyncStatus({ R2_ARCHIVE: { get: async () => null } });
    assert.equal(empty.monitoring.state, "BLOCKED");
    assert.deepEqual(empty.monitoring.reasonCodes, ["NOT_INITIALIZED"]);
  } finally { globalThis.fetch = originalFetch; }
});
