import { attemptSummary } from "../functions/_lib/vistos-leadhub-writer.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import worker, { runScheduledSync, VistosContinuationController } from "../workers/vistos-leadhub-profile-sync-runner.js";
import { __test, buildLeadHubImportManifest, runVistosLeadHubProfileSync, withVistosLeadHubWriter, prepareVistosLeadHubHistoricalImport, executeVistosLeadHubHistoricalImport as executeImport, verifyCompleteContactCapture, refreshVistosBusinessRelations } from "../functions/_lib/vistos-leadhub-profile-sync.js";
import { onRequestGet, onRequestPost } from "../functions/api/receivables/vistos/leadhub-sync-internal.js";

// The recovery matrix tests journal semantics; pacing has independent fake-clock tests below.
const recoveryLimiter = Object.assign(async () => {}, { persist: async () => {} });
const executeVistosLeadHubHistoricalImport = (env, options) => executeImport({ ...env, syncApiLimiter: recoveryLimiter }, options);

class MemoryR2 {
  constructor(seed = {}) { this.values = new Map(Object.entries(seed)); }
  async get(key) {
    const value = this.values.get(key);
    return value === undefined ? null : { json: async () => JSON.parse(value), httpEtag: `"${__test.fingerprint(value)}"` };
  }
  async head(key) { return this.values.has(key) ? { key } : null; }
  async put(key, value, options = {}) {
    if (options.onlyIf?.get("If-None-Match") === "*" && this.values.has(key)) return null;
    if (options.onlyIf?.get("If-Match") && options.onlyIf.get("If-Match") !== `"${__test.fingerprint(this.values.get(key))}"`) return null;
    this.values.set(key, String(value));
    return { key, httpEtag: `"${__test.fingerprint(String(value))}"` };
  }
  async delete(key) { this.values.delete(key); }
  async list({ prefix, limit }) {
    const matches = [...this.values.keys()].filter(key => key.startsWith(prefix));
    return { objects: matches.slice(0, limit).map(key => ({ key })), truncated: matches.length > limit };
  }
}

const lockR2 = new MemoryR2();
let unlockFirst;
let firstAcquired;
const acquiredSignal = new Promise(resolve => { firstAcquired = resolve; });
const held = new Promise(resolve => { unlockFirst = resolve; });
const writerOne = withVistosLeadHubWriter({ R2_ARCHIVE: lockR2 }, async () => { firstAcquired(); await held; return "first"; });
await acquiredSignal;
await assert.rejects(() => withVistosLeadHubWriter({ R2_ARCHIVE: lockR2 }, async () => assert.fail("second writer entered")), error => error.code === "vistos_leadhub_writer_locked");
unlockFirst();
assert.equal(await writerOne, "first");
assert.equal(await withVistosLeadHubWriter({ R2_ARCHIVE: lockR2 }, async () => "next"), "next");
await withVistosLeadHubWriter({ R2_ARCHIVE: lockR2 }, async context => {
  const lock = JSON.parse(lockR2.values.get("protected-sync/vistos-leadhub-profiles/writer-lock.json"));
  assert.equal(context.startedAt, lock.startedAt, "HTTP budget starts at lock acquisition, not after outer ledger reads");
});
await assert.rejects(() => withVistosLeadHubWriter({ R2_ARCHIVE: lockR2 }, async () => { throw new Error("read failed"); }), /read failed/);
assert.equal(JSON.parse(lockR2.values.get("protected-sync/vistos-leadhub-profiles/writer-lock.json")).phase, "RELEASED", "read-only failures release the writer");
const claimedCleanupR2 = new MemoryR2();
await withVistosLeadHubWriter({ R2_ARCHIVE: claimedCleanupR2 }, async context => {
  const key = "protected-sync/vistos-leadhub-profiles/writer-lock.json";
  claimedCleanupR2.values.set(key, JSON.stringify({ owner: context.owner, phase: "COMMITTED_RELEASING", claimId: "recovery" }));
});
assert.equal(claimedCleanupR2.values.size, 1, "late original finalizer cannot remove a recovery claim");
await assert.rejects(() => withVistosLeadHubWriter({ R2_ARCHIVE: lockR2 }, async context => { context.sideEffectsStarted = true; throw new Error("provider result unknown"); }), /provider result unknown/);
await assert.rejects(() => withVistosLeadHubWriter({ R2_ARCHIVE: lockR2 }, async () => assert.fail("uncertain write was retried")), error => error.code === "vistos_leadhub_writer_locked");

const baselineRunId = "baseline-contact-run";
const baselineSnapshot = {
  runId: baselineRunId,
  rows: [{ Id: "1", Email1: "old@example.com", FirstName: "Old", LastName: "Contact", Modified: "2026-09-10T09:00:00Z" }],
  schemaMetadata: []
};
const baselineDns = { runId: baselineRunId, domains: ["example.com"], results: { "example.com": { status: "VALID_DOMAIN", checkedAt: "2026-09-10T09:00:00Z" } } };
const r2 = new MemoryR2({
  "protected-audits/vistos-contact-cleanup-v4/latest.json": JSON.stringify({ runId: baselineRunId }),
  [`protected-audits/vistos-contact-cleanup-v4/${baselineRunId}/contact-snapshot.json`]: JSON.stringify(baselineSnapshot),
  [`protected-audits/vistos-contact-cleanup-v4/${baselineRunId}/dns-state.json`]: JSON.stringify(baselineDns)
});
const originalFetch = globalThis.fetch;
const safeRead = (states = [], suppressed = false) => __test.parseSubscriptionSafety(
  { status: 200, payload: { subscriptions: states } },
  { status: 200, payload: { is_suppressed: suppressed } }
);
assert.deepEqual(safeRead(), { subscriptions: [], suppressed: false });
for (const invalid of [
  [{ status: 404, payload: null }, { status: 200, payload: { is_suppressed: false } }],
  [{ status: 200, payload: { subscriptions: [] } }, { status: 404, payload: null }],
  [{ status: 200, payload: {} }, { status: 200, payload: { is_suppressed: false } }],
  [{ status: 200, payload: { subscriptions: [] } }, { status: 200, payload: { is_suppressed: null } }],
  [{ status: 200, payload: { subscriptions: [{ code: "news", state: "unknown" }] } }, { status: 200, payload: { is_suppressed: false } }],
  [{ status: 200, payload: { subscriptions: [{ code: "news", state: "subscribed" }, { code: "news", state: "unsubscribed" }] } }, { status: 200, payload: { is_suppressed: false } }]
]) assert.throws(() => __test.parseSubscriptionSafety(...invalid), error => error.code === "leadhub_safety_read_unverified");
const twoStates = [{ code: "news", state: "unsubscribed" }, { code: "other", state: "subscribed" }];
assert.doesNotThrow(() => __test.assertSafetyUnchanged(safeRead(twoStates), safeRead([...twoStates].reverse())));
assert.throws(() => __test.assertSafetyUnchanged(safeRead(twoStates), safeRead(twoStates, true)), error => error.code === "leadhub_subscription_or_suppression_changed");
assert.throws(() => __test.assertSafetyUnchanged(safeRead(twoStates), safeRead()), error => error.code === "leadhub_subscription_or_suppression_changed");
assert.throws(() => __test.profileUserId("9".repeat(60)), error => error.code === "leadhub_invalid_source_identity");
assert.throws(() => __test.profileUserId(""), error => error.code === "leadhub_invalid_source_identity");
const selected = { contactId: "42", normalizedEmail: "person@example.test", firstName: "Radim", lastName: "", communicationStatus: "UNKNOWN" };
const rejectedRead = { code: "leadhub_api_request_failed", endpointFamily: "profileRead", upstreamStatus: 422, preWriteProfileReadRejected: true };
const rejectedItem = { ...selected, desired: "active", rowHash: "source-version" };
assert.equal(__test.canIsolateProfileReadRejection(rejectedRead, rejectedItem, false, false), true);
for (const [error, item, synced, writeStarted] of [
  [{ ...rejectedRead, upstreamStatus: 429 }, rejectedItem, false, false],
  [{ ...rejectedRead, upstreamStatus: 403 }, rejectedItem, false, false],
  [{ ...rejectedRead, upstreamStatus: 500 }, rejectedItem, false, false],
  [{ ...rejectedRead, endpointFamily: "subscriptionsRead" }, rejectedItem, false, false],
  [{ ...rejectedRead, endpointFamily: "suppressionRead" }, rejectedItem, false, false],
  [{ ...rejectedRead, preWriteProfileReadRejected: false }, rejectedItem, false, false],
  [rejectedRead, rejectedItem, true, false],
  [rejectedRead, rejectedItem, false, true],
  [rejectedRead, { ...rejectedItem, profileAlreadyCreated: true }, false, false],
  [rejectedRead, { ...rejectedItem, desired: "inactive" }, false, false]
]) assert.equal(__test.canIsolateProfileReadRejection(error, item, synced, writeStarted), false);
const rejectionState = { profiles: {}, profileReadRejections: { "42": { email: selected.normalizedEmail, rowHash: "source-version" } } };
const rejectionQueue = new Map([["42", rejectedItem], ["43", { ...rejectedItem, contactId: "43" }]]);
__test.applyProfileReadRejections(rejectionQueue, rejectionState);
assert.deepEqual([...rejectionQueue.keys()], ["43"], "one rejected identity never removes its safe neighbour");
for (const item of [{ ...rejectedItem, normalizedEmail: "changed@example.test" }, { ...rejectedItem, rowHash: "new-source" },
  { ...rejectedItem, desired: "inactive" }, { ...rejectedItem, profileAlreadyCreated: true }]) {
  const queue = new Map([["42", item]]);
  __test.applyProfileReadRejections(queue, rejectionState);
  assert.equal(queue.size, 1, "source changes and prior writes retain normal identity/safety checks");
}
for (const preflight of [false, true]) {
  globalThis.fetch = async () => Response.json({ detail: [] }, { status: 422 });
  try {
    await assert.rejects(() => __test.leadHubRequest({ LEADHUB_API_TOKEN: "synthetic" },
      "/profiles/email-address/person%40example.test", { profilePreflight: preflight }),
    error => error.preWriteProfileReadRejected === preflight);
  } finally { globalThis.fetch = originalFetch; }
}
assert.equal(__test.tagDataMatches({ data_only: "1", targeting_enabled: "1", suppression_checked: "0", contract_direct: "YES" },
  { data_only: 1, targeting_enabled: 1, suppression_checked: 0, contract_direct: "YES" }), true);
for (const value of [null, undefined, "", "01", true, "true", " 1 ", 2]) {
  assert.equal(__test.tagDataMatches({ data_only: value }, { data_only: 1 }), false);
}
assert.equal(__test.tagDataMatches({ contract_direct: "NO" }, { contract_direct: "YES" }), false);
assert.equal(__test.tagDataMatches({}, { data_only: 0 }), false, "missing is not false");
const owned = {
  credentials: { user_id: "vistos-contact-42", email_address: "person@example.test", first_name: "Radim", last_name: "Existing surname" },
  tags: [__test.tagPayload(selected, true, "", { suppressed: false }).tag]
};
function plan(items = [selected], profiles = [], overrides = {}) {
  return buildLeadHubImportManifest(items, profiles, {
    workspaceId: "8d8bf07372ad4244877308cbd94c8e78", sourceRunId: "synthetic-source",
    sourceCount: items.length, exportCount: profiles.length, exportState: "done",
    exportJobId: "synthetic-export", allProfiles: true, ...overrides
  });
}
globalThis.fetch = async () => { throw new Error("manifest must never call an API"); };
try {
  assert.equal(plan().items[0].action, "CREATE");
  assert.equal(plan([selected], [owned]).items[0].action, "NO_CHANGE", "missing source surname does not clear existing surname");
  const wireOwned = structuredClone(owned);
  wireOwned.tags[0].data = Object.fromEntries(Object.entries(wireOwned.tags[0].data).map(([key, value]) => [key, String(value)]));
  assert.equal(plan([selected], [wireOwned]).items[0].action, "NO_CHANGE", "wire-format flags must not cause unnecessary updates");
  assert.equal(plan([{ ...selected, firstName: "Martin" }], [owned]).items[0].action, "UPDATE");
  assert.equal(plan().readyForImport, false);
  assert.equal(plan().sendAllowed, false);
  assert.equal(plan().items[0].requiresPreflight, true);
  assert.equal(plan([{ ...selected, normalizedEmail: "bad address@example.test" }]).items[0].reason, "INVALID_SOURCE_IDENTITY");
  assert.equal(plan([selected], [{ ...owned, credentials: { ...owned.credentials, user_id: " vistos-contact-42 " } }]).items[0].reason, "NON_CANONICAL_TARGET_USER_ID");
  for (const overrides of [{ sourceCount: 2 }, { exportCount: 1 }, { exportState: "waiting" }, { allProfiles: false }, { workspaceId: "other" }, { sourceRunId: "" }]) {
    assert.equal(plan([selected], [], overrides).status, "BLOCKED");
  }
  for (const malformed of [{}, { credentials: [] }, { credentials: {} }, { credentials: { email_address: null, user_id: 42 } }]) {
    assert.equal(plan([selected], [malformed]).reason, "MALFORMED_PROFILE_EXPORT");
  }
  assert.equal(plan([selected], [{ credentials: null, tags: null }]).items[0].action, "CREATE");
  const emailOnly = { ...owned, credentials: { ...owned.credentials, user_id: null } };
  assert.equal(plan([selected], [emailOnly]).items[0].reason, "UNOWNED_PROFILE_NAME_EVIDENCE_INSUFFICIENT");
  const otherEmail = { ...owned, credentials: { ...owned.credentials, email_address: "other@example.test" } };
  assert.equal(plan([selected], [otherEmail]).items[0].reason, "EMAIL_CHANGE_REQUIRES_IDENTITY_RESOLUTION");
  assert.equal(plan([selected], [emailOnly, otherEmail]).items[0].reason, "EMAIL_AND_USER_ID_MATCH_DIFFERENT_PROFILES");
  assert.equal(plan([selected], [owned, owned]).items[0].reason, "DUPLICATE_TARGET_IDENTITY");
  assert.equal(plan([selected, selected]).counts.SKIP, 2);
  assert.equal(plan([selected, { ...selected, contactId: "43", normalizedEmail: " PERSON@EXAMPLE.TEST " }]).counts.SKIP, 2);
  assert.equal(plan([{ ...selected, contactId: "9".repeat(60) }]).items[0].reason, "INVALID_SOURCE_IDENTITY", "never truncate user IDs into a collision");
  assert.equal(plan([selected], [{ ...owned, tags: null }]).items[0].reason, "TARGET_TAGS_UNKNOWN");
  assert.equal(plan([selected], [{ ...owned, tags: [...owned.tags, ...owned.tags] }]).items[0].reason, "DUPLICATE_INTEGRATION_TAG");
  const conflictingTag = structuredClone(owned);
  conflictingTag.tags[0].data.vistos_contact_id = "43";
  assert.equal(plan([selected], [conflictingTag]).items[0].reason, "INTEGRATION_TAG_IDENTITY_CONFLICT");
  const unrelated = { ...owned, credentials: { ...owned.credentials, phone: "+420123456789" }, tags: [...owned.tags, { name: "unrelated" }] };
  const beforePlanning = JSON.stringify(unrelated);
  assert.equal(plan([selected], [unrelated]).items[0].action, "NO_CHANGE");
  assert.equal(JSON.stringify(unrelated), beforePlanning, "planning must preserve all input data");
  const mixed = plan([selected, { ...selected, contactId: "43", normalizedEmail: "new@example.test" }], [emailOnly]);
  assert.deepEqual(mixed.counts, { CREATE: 1, UPDATE: 0, NO_CHANGE: 0, SKIP: 1 }, "one collision does not block independent rows");
} finally {
  globalThis.fetch = originalFetch;
}
let initializationFetches = 0;
globalThis.fetch = async () => { initializationFetches += 1; throw new Error("initialization must not call LeadHub"); };
const initialized = await runVistosLeadHubProfileSync({ R2_ARCHIVE: r2, LEADHUB_API_TOKEN: "test-api-token" }, { scheduledAt: "2026-09-10T10:00:00Z" });
globalThis.fetch = originalFetch;
assert.equal(initialized.syncStatus, "ACTIVE");
assert.equal(initialized.checkpoint, "2026-09-10T10:00:00.000Z");
assert.equal(initialized.historicalProfilesImported, 0, "initial checkpoint must not bulk-import the baseline");
assert.equal(initializationFetches, 0);
assert.equal(initialized.apiReadValidation.status, "deferred_until_first_profile_delta");
globalThis.fetch = async () => assert.fail("a late runner must not perform external reads or writes");
const priorState = r2.values.get("protected-sync/vistos-leadhub-profiles/state.json");
try {
  const stale = await runVistosLeadHubProfileSync({ R2_ARCHIVE: r2 }, { scheduledAt: "2026-09-10T09:55:00Z" });
  assert.equal(stale.status, "stale_schedule_skipped");
  assert.equal(r2.values.get("protected-sync/vistos-leadhub-profiles/state.json"), priorState, "checkpoint cannot rewind");
} finally { globalThis.fetch = originalFetch; }
// Detail hydration is READ-only, bounded to four concurrent requests, and
// preserves the page's ID order despite different response completion times.
let concurrentDetails = 0, maxConcurrentDetails = 0;
const hydrationR2 = new MemoryR2();
globalThis.fetch = async (_, options) => {
  const body = JSON.parse(options.body);
  if (body.LoginParam) return Response.json({ status: "OK" }, { headers: { "Set-Cookie": "VistosAccessToken=synthetic; Secure" } });
  if (body.GetSchemaEntity) return Response.json({ status: "OK", fields: ["Id", "Directory_FK", "DirectoryManager_FK", "Koncovkakontakt_FK", "Status_FK"].map(ColumnName => ({ ColumnName })) });
  if (body.GetPageParam) return Response.json({ status: "OK", data: { recordsTotal: 12, recordsFiltered: 12,
    data: Array.from({ length: 12 }, (_, i) => ({ Id: i + 1, Directory_FK: 10, Koncovkakontakt_FK: null, Status_FK: 74 })) } });
  assert.ok(body.GetByIdParam);
  concurrentDetails++; maxConcurrentDetails = Math.max(maxConcurrentDetails, concurrentDetails);
  await new Promise(resolve => setTimeout(resolve, 2 + (body.GetByIdParam.EntityId % 4)));
  concurrentDetails--;
  return Response.json({ status: "OK", data: { Id: body.GetByIdParam.EntityId, Directory_FK: 10, DirectoryManager_FK: 42, Koncovkakontakt_FK: null, Status_FK: 74 } });
};
try {
  await refreshVistosBusinessRelations({ R2_ARCHIVE: hydrationR2, VISTOS_API_BASE_URL: "https://vistos.example.test",
    VISTOS_API_USERNAME: "synthetic", VISTOS_API_PASSWORD: "synthetic" });
  assert.equal(maxConcurrentDetails, 4); assert.equal(concurrentDetails, 0);
  const savedPass = [...hydrationR2.values].find(([key]) => key.endsWith("/Contract-0.json"));
  assert.deepEqual(JSON.parse(savedPass[1]).rows.map(row => row[0]), Array.from({ length: 12 }, (_, i) => String(i + 1)));
} finally { globalThis.fetch = originalFetch; }

// A matching address alone is never permission to attach/replace user_id.
const identityCalls = [];
globalThis.fetch = async (url, options) => {
  identityCalls.push({ url, method: options.method });
  assert.equal(options.method, "GET");
  if (url.includes("/subscriptions/")) return Response.json(url.endsWith("/suppressed") ? { is_suppressed: false } : { subscriptions: [] });
  return Response.json({ credentials: { email_address: selected.normalizedEmail, user_id: "foreign-id" } });
};
try {
  await assert.rejects(() => __test.upsertActiveProfile({ LEADHUB_API_TOKEN: "test" }, selected), error => error.code === "leadhub_profile_identity_conflict");
  assert.equal(identityCalls.length, 3, "parallel pre-write reads settle without any write");
} finally { globalThis.fetch = originalFetch; }

const safetyCalls = [];
globalThis.fetch = async (url, options) => {
  safetyCalls.push(options.method);
  assert.equal(options.method, "GET");
  return new Response(null, { status: 404 });
};
try {
  await assert.rejects(() => __test.upsertActiveProfile({ LEADHUB_API_TOKEN: "test" }, selected), error => error.code === "leadhub_safety_read_unverified");
  assert.equal(safetyCalls.length, 3, "unknown pre-write safety stops before profile creation");
} finally { globalThis.fetch = originalFetch; }

const preparedR2 = new MemoryR2({
  "protected-audits/vistos-contact-cleanup-v4/latest.json": JSON.stringify({ runId: baselineRunId }),
  "protected-sync/vistos-leadhub-profiles/contact-snapshot.json": JSON.stringify(baselineSnapshot),
  "protected-sync/vistos-leadhub-profiles/dns-state.json": JSON.stringify(baselineDns)
});
globalThis.fetch = async () => { throw new Error("prepared initialization must not call LeadHub"); };
const preparedInitialization = await runVistosLeadHubProfileSync({ R2_ARCHIVE: preparedR2, LEADHUB_API_TOKEN: "test-api-token" }, { scheduledAt: "2026-09-10T10:01:00Z" });
globalThis.fetch = originalFetch;
assert.equal(preparedInitialization.historicalProfilesImported, 0);
assert.ok(preparedR2.values.has("protected-sync/vistos-leadhub-profiles/state.json"));

{
  const start = new Date("2026-11-26T12:30:50.144Z");
  const end = new Date("2026-11-26T12:45:00.000Z");
  const contact = { Id: "private-example-id", Modified: "2026-11-26T12:30:50.000Z" };
  assert.doesNotThrow(() => __test.assertModifiedWindow([contact], start, end));
  assert.equal(start.toISOString(), "2026-11-26T12:30:50.144Z");
  assert.throws(() => __test.assertModifiedWindow([contact,
    { ...contact, Modified: "2026-11-26T12:30:49.999Z" },
    { ...contact, Modified: "2026-11-26T12:46:00.001Z" },
    { Id: contact.Id }, { Modified: "invalid" }
  ], start, end, "control"), error => {
    assert.equal(error.code, "vistos_contact_modified_filter_unreliable");
    const diagnostic = attemptSummary({ owner: "fixture" }, {}, error);
    assert.deepEqual(diagnostic.modifiedWindow,
      { phase: "control", invalidWindow: false, checked: 5, missing: 2, before: 1, after: 1 });
    assert.ok(!JSON.stringify(diagnostic).includes(contact.Id));
    return true;
  });
  assert.throws(() => __test.assertModifiedWindow([], end, start), error => error.modifiedWindow.invalidWindow);
  assert.throws(() => __test.assertModifiedWindow([contact], null, end), error => error.modifiedWindow.invalidWindow);
  assert.throws(() => __test.assertModifiedWindow([{ Modified: "2025-01-01" }], start, end),
    error => error.modifiedWindow.phase === "delta" && error.modifiedWindow.before === 1);
  assert.ok(!("modifiedWindow" in attemptSummary({ owner: "fixture" }, {})));
}
assert.doesNotThrow(() => __test.assertModifiedWindow(
  [{ Id: "2", Modified: "2026-09-10T10:01:00Z" }],
  new Date("2026-09-10T09:50:00Z"),
  new Date("2026-09-10T10:05:00Z")
));
assert.throws(
  () => __test.assertModifiedWindow([{ Id: "2", Modified: "2026-09-09T10:01:00Z" }], new Date("2026-09-10T09:50:00Z"), new Date("2026-09-10T10:05:00Z")),
  (error) => error?.code === "vistos_contact_modified_filter_unreliable"
);

const activeTag = __test.tagPayload({ contactId: "117428", communicationStatus: "UNKNOWN" }, true, "", { suppressed: false });
assert.equal(activeTag.tag.name, "eSMART Vistos DATA_ONLY");
assert.equal(activeTag.tag.data.data_only, 1);
assert.equal(activeTag.tag.data.targeting_enabled, 1);
assert.equal(activeTag.tag.data.newsletter_permission, "UNKNOWN");
const inactiveTag = __test.tagPayload({ contactId: "117428", communicationStatus: "UNKNOWN" }, false, "LEFT_COMPANY_TRUE", { suppressed: true });
assert.equal(inactiveTag.tag.data.data_only, 0);
assert.equal(inactiveTag.tag.data.targeting_enabled, 0);
assert.equal(inactiveTag.tag.data.exclusion_reason, "LEFT_COMPANY_TRUE");

const source = readFileSync(new URL("../functions/_lib/vistos-leadhub-profile-sync.js", import.meta.url), "utf8");
const config = readFileSync(new URL("../wrangler.vistos-leadhub-profile-sync-runner.toml", import.meta.url), "utf8");
assert.match(source, /method: "PUT"/);
assert.match(source, /\/subscriptions\/email-address\//);
assert.doesNotMatch(source, /subscriptions[^\n]+method: "POST"/);
assert.match(config, /crons = \["\* \* \* \* \*"\]/);
assert.match(config, /RUN_MODE = "execute-import"/);
assert.match(config, /CSV_SUBMITTED_BATCH_ID = "csv-20260918-whole"/);
assert.match(config, /CSV_IMPORT_RECEIPT = "LEADHUB_UI_CONFIRMED_9374_IMPORTED_20260920"/);
assert.doesNotMatch(config, /RECOVERY_OWNER\s*=/, "automatic recovery cannot depend on an incident UUID");

const unauthorized = await onRequestPost({
  request: new Request("https://example.test/api/receivables/vistos/leadhub-sync-internal", {
    method: "POST",
    headers: { Authorization: "Bearer wrong" },
    body: "{}"
  }),
  env: { VISTOS_LEADHUB_SYNC_TOKEN: "expected" }
});
assert.equal(unauthorized.status, 401);
assert.equal((await unauthorized.json()).code, "vistos_leadhub_sync_unauthorized");
const method = await onRequestGet();
assert.equal(method.status, 405);

const preflightCalls = [];
const preflightR2 = new MemoryR2({ "protected-sync/vistos-leadhub-profiles/state.json": priorState });
preflightR2.put = async () => assert.fail("read preflight cannot change a checkpoint or lock");
globalThis.fetch = async (url, options) => {
  preflightCalls.push({ url, method: options.method });
  if (new URL(url).hostname.toLowerCase() === "kaiserservis.myvistos.com") {
    if (options.method === "HEAD") return new Response(null, { status: 200 });
    const payload = JSON.parse(options.body);
    if (payload.LoginParam) return Response.json({ status: "OK" }, { headers: { "Set-Cookie": "VistosAccessToken=synthetic; Secure; HttpOnly" } });
    assert.equal(payload.GetPageParam.EntityName, "Contact");
    assert.equal(payload.GetPageParam.Length, 1);
    return Response.json({ status: "OK", data: { recordsTotal: 1, recordsFiltered: 1, data: [{ Id: "synthetic" }] } });
  }
  assert.equal(options.method, "GET");
  if (url.includes("/email-address/")) return new Response(null, { status: 404 });
  return Response.json([]);
};
try {
  const preflight = await onRequestPost({ request: new Request("https://example.test/internal", {
    method: "POST", headers: { Authorization: "Bearer expected" }, body: JSON.stringify({ mode: "read-preflight" })
  }), env: { VISTOS_LEADHUB_SYNC_TOKEN: "expected", LEADHUB_API_TOKEN: "synthetic", R2_ARCHIVE: preflightR2,
    VISTOS_API_BASE_URL: "https://KaiserServis.myvistos.com/API/VistosAPI", VISTOS_API_USERNAME: "synthetic", VISTOS_API_PASSWORD: "synthetic" } });
  const payload = await preflight.json();
  assert.equal(payload.status, "BLOCKED");
  assert.equal(payload.checks.vistosContactRead.status, "PASS");
  assert.equal(payload.checks.leadHubAbsentSafetyRead.subscriptionsHttpStatus, 404);
  assert.equal(payload.checks.leadHubAbsentSafetyRead.suppressionHttpStatus, 404);
  assert.equal(payload.readyForImport, false);
  assert.equal(payload.sendAllowed, false);
  assert.equal(payload.writes, 0);
  assert.ok(!JSON.stringify(payload).includes("synthetic"), "no credentials or contact values in readback");
  assert.equal(preflightCalls.length, 9);
  assert.equal(payload.checks.vistosConfiguration.documentedEndpointMatches, true);
  assert.equal(payload.checks.vistosOriginReachable.httpStatus, 200);
} finally { globalThis.fetch = originalFetch; }

for (const campaign of [
  { campaign_type: "incremental-emailing", state: "active" },
  { campaign_type: "targeted-emailing", state: "scheduled" },
  { campaign_type: "incremental-sms", state: "unknown" },
  { campaign_type: "unrecognized", state: "draft" }
]) {
  globalThis.fetch = async (_url, options) => { assert.equal(options.method, "GET"); return Response.json([campaign]); };
  try { await assert.rejects(() => __test.readCampaignSafety({ LEADHUB_API_TOKEN: "synthetic" }), error => error.code === "leadhub_message_campaign_blocks_write"); }
  finally { globalThis.fetch = originalFetch; }
}
globalThis.fetch = async () => Response.json([{ campaign_type: "popup", state: "active" }, { campaign_type: "incremental-emailing", state: "archived" }]);
try { assert.equal((await __test.readCampaignSafety({ LEADHUB_API_TOKEN: "synthetic" })).activeMessageCampaigns, 0); }
finally { globalThis.fetch = originalFetch; }
globalThis.fetch = async () => Response.json({ error: "missing scope" }, { status: 403 });
try { await assert.rejects(() => __test.readCampaignSafety({ LEADHUB_API_TOKEN: "synthetic" }), error => error.upstreamStatus === 403); }
finally { globalThis.fetch = originalFetch; }
const guardedWrites = [];
// A confirmed no-op is READ-only even when campaigns would block a write.
// A changed tag/name must still hit that gate, with no mutation or intent.
for (const scenario of ["no-change", "tag-change", "name-change", "identity-conflict", "safety-unknown"]) {
  const reads = [];
  const profile = structuredClone(owned);
  if (scenario === "tag-change") profile.tags[0].data.data_only = 0;
  if (scenario === "name-change") profile.credentials.first_name = "Martin";
  if (scenario === "identity-conflict") profile.credentials.user_id = "foreign";
  globalThis.fetch = async (url, options) => {
    assert.equal(options.method, "GET", "no mutation may bypass the campaign gate");
    reads.push(url);
    if (url.includes("/campaigns?")) return Response.json([{ campaign_type: "incremental-emailing", state: "active" }]);
    if (url.endsWith("/suppressed")) return Response.json({ is_suppressed: scenario === "safety-unknown" ? null : false });
    if (url.includes("/subscriptions/")) return Response.json({ subscriptions: twoStates });
    return Response.json(profile);
  };
  try {
    const invoke = () => __test.upsertActiveProfile({ LEADHUB_API_TOKEN: "synthetic" }, selected,
      async () => assert.fail("no write intent is authorized"));
    if (scenario === "no-change") {
      const result = await invoke();
      assert.equal(result.action, "no_change");
      assert.equal(result.readback, true);
      assert.deepEqual(result.subscriptions, safeRead(twoStates).subscriptions);
      assert.equal(result.suppressed, false);
      assert.equal(reads.length, 3, "only profile, subscriptions and suppression reads");
    } else {
      const code = scenario === "identity-conflict" ? "leadhub_profile_identity_conflict"
        : scenario === "safety-unknown" ? "leadhub_safety_read_unverified" : "leadhub_message_campaign_blocks_write";
      await assert.rejects(invoke, error => error.code === code);
    }
    assert.equal(reads.filter(url => url.includes("/campaigns?")).length,
      ["tag-change", "name-change"].includes(scenario) ? 1 : 0);
  } finally { globalThis.fetch = originalFetch; }
}
globalThis.fetch = async (url, options) => {
  guardedWrites.push(options.method);
  assert.equal(options.method, "GET");
  if (url.includes("/campaigns?")) return Response.json({ error: "missing scope" }, { status: 403 });
  if (url.includes("/suppressed")) return Response.json({ is_suppressed: false });
  if (url.includes("/subscriptions/")) return Response.json({ subscriptions: [] });
  return new Response(null, { status: 404 });
};
try {
  await assert.rejects(() => __test.upsertActiveProfile({ LEADHUB_API_TOKEN: "synthetic" }, selected,
    async () => assert.fail("write intent cannot start without campaign safety")), error => error.upstreamStatus === 403);
  assert.equal(guardedWrites.length, 4);
} finally { globalThis.fetch = originalFetch; }

const calls = [];
globalThis.fetch = async (url, options) => {
  calls.push({ url, options });
  return Response.json({ syncStatus: "ACTIVE", checkpoint: "2026-09-10T10:05:00Z", created: 0, updated: 0, deactivated: 0 });
};
try {
  const summary = await runScheduledSync({ APP_BASE_URL: "https://smart-odpady.ai", VISTOS_LEADHUB_SYNC_TOKEN: "runner-secret" }, Date.parse("2026-09-10T10:05:00Z"));
  assert.equal(summary.syncStatus, "ACTIVE");
  assert.equal(calls[0].options.headers.Authorization, "Bearer runner-secret");
  assert.ok(calls[0].options.signal instanceof AbortSignal, "internal runner request must have a timeout signal");
  const pending = [];
  await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.parse("2026-09-10T10:10:00Z") }, { APP_BASE_URL: "https://smart-odpady.ai", VISTOS_LEADHUB_SYNC_TOKEN: "runner-secret" }, { waitUntil(promise) { pending.push(promise); } });
  assert.equal(pending.length, 1);
  await Promise.all(pending);
} finally {
  globalThis.fetch = originalFetch;
}

globalThis.fetch = async () => new Response("upstream unavailable", {
  status: 502,
  headers: { "content-type": "text/plain", "cf-ray": "test-ray" }
});
try {
  await assert.rejects(
    () => runScheduledSync({ APP_BASE_URL: "https://smart-odpady.ai", VISTOS_LEADHUB_SYNC_TOKEN: "runner-secret" }, Date.parse("2026-09-10T10:15:00Z")),
    (error) => error?.status === 502 && error?.responseType === "text/plain" && error?.responseSnippet === undefined
  );
} finally {
  globalThis.fetch = originalFetch;
}

console.log("Vistos → LeadHub profile sync tests passed");

assert.equal(verifyCompleteContactCapture([[{ Id: "1" }], [{ Id: "2" }]], 2).length, 2);
for (const pages of [[[{ Id: "1" }], [{ Id: "1" }]], [[{ Id: "1" }]], [[{ Id: "1" }], [{}]]]) {
  assert.throws(() => verifyCompleteContactCapture(pages, 2), error => error.code === "contact_capture_incomplete");
}
const preparationRow = { Id: "101", Email1: "synthetic-person@example.test", FirstName: "Radim", LastName: "", DoNotWorkCompany: false, Parent_FK: null, Modified: "2026-09-11T00:00:00Z" };
const preparationSchema = Object.keys(preparationRow).map(field => ({ field, caption: field === "DoNotWorkCompany" ? "Už nepracuje ve firmě" : field, datatype: field === "DoNotWorkCompany" ? "Boolean" : "String" }));
const preparationR2 = new MemoryR2({
  "protected-sync/vistos-leadhub-profiles/state.json": priorState,
  "protected-sync/vistos-leadhub-profiles/contact-snapshot.json": JSON.stringify({ rows: [preparationRow], schemaMetadata: preparationSchema }),
  "protected-sync/vistos-leadhub-profiles/dns-state.json": JSON.stringify({ results: { "example.test": { status: "VALID_DOMAIN", checkedAt: "2026-09-10T00:00:00Z" } } })
});
let exportJobsCreated = 0;
const preparationEnv = { R2_ARCHIVE: preparationR2, LEADHUB_API_TOKEN: "synthetic", VISTOS_API_BASE_URL: "https://vistos.example.test", VISTOS_API_USERNAME: "synthetic", VISTOS_API_PASSWORD: "synthetic" };
assert.ok(!__test.contactReadColumns({ rows: [{ ...preparationRow, id: "101", Parent_FK_RecordId: 1 }], schemaMetadata: preparationSchema }).includes("id"));
assert.ok(!__test.contactReadColumns({ rows: [{ ...preparationRow, id: "101", Parent_FK_RecordId: 1 }], schemaMetadata: preparationSchema }).includes("Parent_FK_RecordId"));
globalThis.fetch = async (url, options) => {
  if (url.startsWith("https://vistos.example.test")) {
    const payload = JSON.parse(options.body);
    if (payload.LoginParam) return Response.json({ status: "OK" }, { headers: { "Set-Cookie": "VistosAccessToken=synthetic; Secure" } });
    assert.ok(payload.GetPageParam);
    if (payload.GetPageParam.Filter) return Response.json({ status: "OK", data: { recordsTotal: 1, recordsFiltered: 0, data: [] } });
    return Response.json({ status: "OK", data: { recordsTotal: 1, recordsFiltered: 1, data: [preparationRow] } });
  }
  if (url.endsWith("/segments/query/profiles")) {
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { segments: [{ targetingBlocks: [] }] });
    exportJobsCreated += 1; return Response.json({ job_id: "synthetic-export-job" }, { status: 202 });
  }
  assert.ok(!options.method || options.method === "GET", "preparation cannot mutate LeadHub profiles or subscriptions");
  if (url.endsWith("/segments")) return Response.json([{ id: "b17444f7663241a0adb31b9a47dcf1a0" }]);
  if (url.endsWith("/result")) return new Response(gzipSync(""));
  return Response.json({ job_id: "synthetic-export-job", state: "done", errors: null, created_date: "2026-09-11T00:00:00Z" });
};
try {
  let prepared;
  for (let step = 0; step < 5; step += 1) prepared = await prepareVistosLeadHubHistoricalImport(preparationEnv);
  assert.equal(prepared.phase, "MANIFEST_READY");
  assert.deepEqual(prepared.counts, { CREATE: 1, UPDATE: 0, NO_CHANGE: 0, SKIP: 0 });
  assert.equal(prepared.profileWrites, 0);
  assert.equal(prepared.readyForImport, false);
  assert.equal(preparationR2.values.get("protected-sync/vistos-leadhub-profiles/state.json"), priorState);
  await prepareVistosLeadHubHistoricalImport(preparationEnv);
  assert.equal(exportJobsCreated, 1, "completed preparation is repeatable without another export job");
} finally { globalThis.fetch = originalFetch; }
console.log("Vistos → LeadHub historical preparation tests passed");

const syncStateKey = "protected-sync/vistos-leadhub-profiles/state.json";
assert.equal(__test.sourceValues({ Parent_FK: "Synthetic company", Parent_FK_RecordId: 20 }, ["Parent_FK"]),
  __test.sourceValues({ Parent_FK: 20, Parent_FK_Caption: "Synthetic company" }, ["Parent_FK"]));
assert.notEqual(__test.sourceValues({ Parent_FK: "Synthetic company", Parent_FK_RecordId: 20 }, ["Parent_FK"]),
  __test.sourceValues({ Parent_FK: 21, Parent_FK_Caption: "Synthetic company" }, ["Parent_FK"]), "equal captions do not hide a changed company ID");
assert.notEqual(__test.sourceValues({ Parent_FK: "Synthetic company" }, ["Parent_FK"]),
  __test.sourceValues({ Parent_FK: 20 }, ["Parent_FK"]), "missing FK identity is not inferred from its caption");
assert.notEqual(__test.sourceValues({ DoNotWorkCompany: false }, ["DoNotWorkCompany"]),
  __test.sourceValues({}, ["DoNotWorkCompany"]), "FK normalization must not change UNKNOWN to false");
const importedProfiles = new Map();
let providerWrites = 0, currentSourceRow = preparationRow;
let deltaSourceRows = [];
let existingStates = [{ code: "newsletters", state: "unsubscribed" }];
let changeSafetyAfterWrite = false;
let standaloneSafetyTest = false, safetyChangeThreshold = Infinity;
globalThis.fetch = async (url, options) => {
  if (url.startsWith("https://vistos.example.test")) {
    const payload = JSON.parse(options.body);
    if (payload.LoginParam) return Response.json({ status: "OK" }, { headers: { "Set-Cookie": "VistosAccessToken=synthetic; Secure" } });
    if (payload.GetByIdParam) return Response.json({ status: "OK", data: currentSourceRow });
    assert.ok(payload.GetPageParam.Filter);
    if (payload.GetPageParam.Columns.length === 2) return Response.json({ status: "OK", data: {
      recordsTotal: 1, recordsFiltered: 1, data: [{ Id: preparationRow.Id, Modified: preparationRow.Modified }]
    } });
    return Response.json({ status: "OK", data: { recordsTotal: 1, recordsFiltered: deltaSourceRows.length, data: deltaSourceRows } });
  }
  if (url.endsWith("/segments")) return Response.json([{ id: "b17444f7663241a0adb31b9a47dcf1a0" }]);
  if (url.includes("/campaigns?")) return Response.json([{ campaign_type: "popup", state: "active" }]);
  if (url.includes("/subscriptions/")) {
    assert.equal(options.method, "GET", "subscriptions and suppression are never written");
    if (url.endsWith("/suppressed")) return Response.json({ is_suppressed: changeSafetyAfterWrite && providerWrites > safetyChangeThreshold });
    return Response.json({ subscriptions: existingStates });
  }
  if (url.includes("/jobs/")) return Response.json({ job_id: url.split("/").at(-1), state: "done", errors: null });
  if (url.endsWith("/profiles") && options.method === "PUT") {
    if (!standaloneSafetyTest) {
      assert.ok(preparationR2.values.has("protected-sync/vistos-leadhub-profiles/writer-lock.json"));
      assert.ok([...preparationR2.values.entries()].some(([key, value]) => key.includes("/operations/") && JSON.parse(value).status === "WRITE_INTENT"));
    }
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(), ["email_address", "first_name", "user_id"]);
    assert.equal(body.first_name, "Radim");
    importedProfiles.set(body.email_address, { credentials: body, tags: [] });
    providerWrites += 1; return new Response(null, { status: 202 });
  }
  if (url.endsWith("/profiles/tags") && options.method === "POST") {
    const body = JSON.parse(options.body);
    const profile = [...importedProfiles.values()].find(item => item.credentials.user_id === body.profile_identification.user_id);
    assert.ok(profile, "tag writes must not create profiles implicitly");
    profile.tags = [{ ...body.tag, data: Object.fromEntries(Object.entries(body.tag.data).map(([key, value]) => [key, String(value)])) }];
    providerWrites += 1; return new Response(null, { status: 202 });
  }
  assert.equal(options.method, "GET");
  const profile = importedProfiles.get(decodeURIComponent(url.split("/").at(-1)));
  return profile ? Response.json(profile) : new Response(null, { status: 404 });
};
try {
  const adoption = await executeVistosLeadHubHistoricalImport(preparationEnv);
  assert.equal(adoption.status, "IMPORT_CANARY_PENDING");
  assert.equal(providerWrites, 0, "adoption is not a profile write");
  const adopted = JSON.parse(preparationR2.values.get(syncStateKey));
  assert.equal(adopted.historicalImport.planned.CREATE, 1);
  assert.equal(adopted.historicalImport.remaining, 1);
  assert.ok(new Date(adopted.checkpoint) > new Date(JSON.parse(priorState).checkpoint));
  assert.ok(adopted.snapshotKey.includes("/imports/"));
  const runAt = new Date(Date.parse(adopted.checkpoint) + 60000).toISOString();
  currentSourceRow = { ...preparationRow, FirstName: "Changed" };
  const changed = await executeVistosLeadHubHistoricalImport(preparationEnv, { scheduledAt: runAt });
  assert.equal(changed.status, "partial"); assert.equal(changed.failed, 1);
  const deferred = JSON.parse(preparationR2.values.get(syncStateKey));
  assert.equal(deferred.recordRetries[preparationRow.Id].reason, "contact_changed_before_write");
  assert.equal(deferred.appliedCheckpoint, undefined);
  deferred.recordRetries[preparationRow.Id].nextAttemptAt = "2026-01-01T00:00:00Z";
  preparationR2.values.set(syncStateKey, JSON.stringify(deferred));
  assert.equal(providerWrites, 0, "current source change cannot be overwritten by the old manifest");
  assert.equal(JSON.parse(preparationR2.values.get(syncStateKey)).pending.length, 1, "rejected source read retains the queue");
  assert.equal(JSON.parse(preparationR2.values.get("protected-sync/vistos-leadhub-profiles/writer-lock.json")).phase, "RELEASED");
  currentSourceRow = preparationRow;
  // A real coordinator pass durably isolates only a rejected pre-write GET.
  // Re-instantiation keeps the rejection; it must not be retried every tick.
  const rejectionStorage = new MemoryR2(Object.fromEntries(preparationR2.values));
  const fixtureFetch = globalThis.fetch;
  let rejectedGets = 0;
  globalThis.fetch = async (url, options) => {
    if (url.includes("/profiles/email-address/")) {
      rejectedGets++;
      return Response.json({ detail: [{ loc: ["path", "email_address"], type: "value_error", msg: "synthetic rejection" }] }, { status: 422 });
    }
    return fixtureFetch(url, options);
  };
  try {
    const rejected = await executeVistosLeadHubHistoricalImport({ ...preparationEnv, R2_ARCHIVE: rejectionStorage },
      { scheduledAt: new Date(Date.parse(runAt) + 60000).toISOString() });
    assert.equal(rejected.skipped, 1);
    assert.equal(providerWrites, 0);
    assert.equal(rejectedGets, 1);
    const saved = JSON.parse(rejectionStorage.values.get(syncStateKey));
    assert.equal(saved.pending.length, 0);
    assert.equal(saved.profileReadRejections[preparationRow.Id].reason, "PROFILE_READ_REJECTED_422");
    assert.equal(saved.profiles[preparationRow.Id], undefined, "SKIP is not a completed profile");
    assert.equal(JSON.parse(rejectionStorage.values.get("protected-sync/vistos-leadhub-profiles/writer-lock.json")).phase, "RELEASED");
    assert.ok([...rejectionStorage.values].some(([key, value]) => key.includes("/operations/")
      && JSON.parse(value).status === "SKIP" && JSON.parse(value).profileWrites === 0));
    await executeVistosLeadHubHistoricalImport({ ...preparationEnv, R2_ARCHIVE: rejectionStorage },
      { scheduledAt: new Date(Date.parse(runAt) + 120000).toISOString() });
    assert.equal(rejectedGets, 1, "unchanged rejected source is not retried after restart");
    assert.equal(providerWrites, 0);
  } finally { globalThis.fetch = fixtureFetch; }
  const canaryGet = preparationR2.get.bind(preparationR2);
  let canaryLedgerReads = 0, canary;
  preparationR2.get = async key => { if (key === syncStateKey) canaryLedgerReads++; return canaryGet(key); };
  try {
    canary = await executeVistosLeadHubHistoricalImport(preparationEnv, { scheduledAt: new Date(Date.parse(runAt) + 60000).toISOString() });
  } finally { preparationR2.get = canaryGet; }
  assert.equal(canaryLedgerReads, 1, "one owned ledger read, not duplicate preflight and post-commit downloads");
  assert.equal(canary.created, 1);
  assert.equal(canary.historicalImport.readbackConfirmed, 1);
  assert.equal(canary.historicalImport.remaining, 0);
  assert.equal(providerWrites, 2, "one profile and one integration tag, no subscription write");
  const confirmed = JSON.parse(preparationR2.values.get(syncStateKey));
  assert.deepEqual(canary.historicalImport, confirmed.historicalImport, "returned counts match the exact committed shared ledger");
  assert.equal(confirmed.profiles[preparationRow.Id].synced, true, "imported identities enter the same delta registry");
  assert.deepEqual(confirmed.profiles[preparationRow.Id].subscriptions, existingStates);
  assert.equal(confirmed.totals.created, 1);
  await executeVistosLeadHubHistoricalImport(preparationEnv, { scheduledAt: new Date(Date.parse(runAt) + 120000).toISOString() });
  assert.equal(providerWrites, 2, "repeat with no source changes performs no writes and creates no duplicates");
  assert.equal(JSON.parse(preparationR2.values.get(syncStateKey)).totals.created, 1);

  const departureAt = new Date(Date.parse(runAt) + 180000).toISOString();
  deltaSourceRows = [{ ...preparationRow, DoNotWorkCompany: true, Modified: departureAt }];
  const departure = await executeVistosLeadHubHistoricalImport(preparationEnv, { scheduledAt: departureAt });
  assert.equal(departure.deactivated, 1, "delta excludes an already imported departed employee");
  assert.equal(importedProfiles.get(preparationRow.Email1).tags[0].data.targeting_enabled, "0", "provider serializes numeric flags as text");
  assert.equal(importedProfiles.size, 1, "deactivation preserves the profile and its history");
  assert.deepEqual(JSON.parse(preparationR2.values.get(syncStateKey)).profiles[preparationRow.Id].subscriptions, existingStates);

  const emailChangeAt = new Date(Date.parse(runAt) + 240000).toISOString();
  deltaSourceRows = [{ ...preparationRow, Email1: "changed@example.test", Modified: emailChangeAt }];
  await executeVistosLeadHubHistoricalImport(preparationEnv, { scheduledAt: emailChangeAt });
  assert.equal(importedProfiles.size, 1, "email changes do not merge a new identity into an old profile");
  assert.equal(importedProfiles.has("changed@example.test"), false);
  assert.equal(JSON.parse(preparationR2.values.get(syncStateKey)).profiles[preparationRow.Id].email, preparationRow.Email1);

  const pointerBefore = preparationR2.values.get(syncStateKey);
  const originalPut = preparationR2.put.bind(preparationR2);
  preparationR2.put = async (key, value, options) => {
    if (key.endsWith("/dns.json")) throw new Error("synthetic object write failed");
    return originalPut(key, value, options);
  };
  await assert.rejects(() => __test.commitSourceVersion(preparationR2, confirmed, {}, {}, "failed-commit"), /synthetic object write failed/);
  assert.equal(preparationR2.values.get(syncStateKey), pointerBefore, "a partially written version never becomes the live pointer");
  preparationR2.put = originalPut;
  changeSafetyAfterWrite = true;
  standaloneSafetyTest = true; safetyChangeThreshold = providerWrites;
  const writesBeforeSafetyChange = providerWrites;
  await assert.rejects(() => __test.upsertActiveProfile(preparationEnv, { ...selected, contactId: "102", normalizedEmail: "new-person@example.test" }), error => error.code === "leadhub_subscription_or_suppression_changed");
  assert.equal(providerWrites, writesBeforeSafetyChange + 1, "unexpected safety change stops before tag writes");
} finally { globalThis.fetch = originalFetch; }
console.log("Vistos → LeadHub coordinated import and adoption tests passed");

const retainedLockKey = "protected-sync/vistos-leadhub-profiles/writer-lock.json";
const retainedLock = { owner: "synthetic-retained", startedAt: "2026-01-01T00:00:00Z" };
const retainedState = { checkpoint: "2026-01-01T00:00:00Z", pending: [{ ...selected, manifestAction: "CREATE" }] };
const retainedR2 = new MemoryR2({
  [retainedLockKey]: JSON.stringify(retainedLock), [syncStateKey]: JSON.stringify(retainedState),
  "protected-sync/vistos-leadhub-profiles/operations/synthetic-retained/42.json": JSON.stringify({
    contactId: "42", normalizedEmail: selected.normalizedEmail, desired: "active", status: "PROFILE_ACCEPTED",
    beforeSafety: { subscriptions: [], suppressed: false }
  })
});
globalThis.fetch = async (url, options) => {
  assert.equal(options.method, "GET", "accepted writes cannot be retried by read reconciliation");
  if (url.includes("/subscriptions/")) return Response.json(url.endsWith("/suppressed") ? { is_suppressed: false } : { subscriptions: [] });
  return Response.json({ ...owned, tags: [] });
};
try {
  const settled = await executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: retainedR2, LEADHUB_API_TOKEN: "synthetic" });
  assert.equal(settled.status, "READBACK_ADOPTED");
  assert.equal(settled.profileWrites, 0);
  assert.equal(settled.lockReleased, true);
  const adoptedProfile = JSON.parse(retainedR2.values.get(syncStateKey));
  assert.equal(adoptedProfile.totals.created, 1);
  assert.equal(adoptedProfile.profiles["42"].active, false, "a profile without a verified tag is not enabled for targeting");
  assert.equal(adoptedProfile.pending.length, 1, "the missing tag remains queued for fresh source checks");
  assert.equal(adoptedProfile.pending[0].manifestAction, "UPDATE");
  assert.equal(adoptedProfile.checkpoint, retainedState.checkpoint);
  // Simulate failure after the state commit but before conditional lock release.
  retainedR2.values.set(retainedLockKey, JSON.stringify(retainedLock));
  await executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: retainedR2, LEADHUB_API_TOKEN: "synthetic" }, { recoveryOwner: retainedLock.owner });
  assert.equal(JSON.parse(retainedR2.values.get(syncStateKey)).totals.created, 1, "retrying settlement cannot count or create a second profile");
} finally { globalThis.fetch = originalFetch; }
console.log("Vistos → LeadHub retained-writer READ reconciliation tests passed");

// A provider tag can be fully visible even when the interrupted writer only
// persisted WRITE_INTENT. Exact live readback may settle it, but a live writer
// must never be taken over and no provider mutation may be replayed.
const intentOwner = "synthetic-confirmed-intent";
const intentLock = { owner: intentOwner, startedAt: "2026-01-01T00:00:00Z" };
const intentState = { checkpoint: "2026-01-01T00:00:00Z", pending: [{ ...selected, manifestAction: "UPDATE" }],
  profiles: {}, totals: { updated: 0, subscriptionChanges: 0, messagesSent: 0 } };
const intentJournalKey = `protected-sync/vistos-leadhub-profiles/operations/${intentOwner}/42.json`;
const intentStorage = new MemoryR2({
  [retainedLockKey]: JSON.stringify(intentLock), [syncStateKey]: JSON.stringify(intentState),
  [intentJournalKey]: JSON.stringify({ contactId: "42", normalizedEmail: selected.normalizedEmail,
    desired: "active", action: "updated", rowHash: selected.rowHash, sourceModified: selected.sourceModified,
    status: "WRITE_INTENT", beforeSafety: { subscriptions: [], suppressed: false } })
});
let intentSafetyChanged = false;
let intentIdentityChanged = false;
globalThis.fetch = async (url, options) => {
  assert.equal(options.method, "GET", "confirmed intent reconciliation never replays the provider write");
  if (url.endsWith("/suppressed")) return Response.json({ is_suppressed: intentSafetyChanged });
  if (url.includes("/subscriptions/")) return Response.json({ subscriptions: [] });
  return Response.json({ ...owned, credentials: { ...owned.credentials,
    user_id: intentIdentityChanged ? "foreign" : owned.credentials.user_id },
    tags: [__test.tagPayload(selected, true, "", { subscriptions: [], suppressed: false }).tag] });
};
try {
  // Live leases are never stolen; an expired intent is verified automatically.
  intentStorage.values.set(retainedLockKey, JSON.stringify({ ...intentLock, startedAt: new Date().toISOString() }));
  await assert.rejects(() => executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: intentStorage }),
    error => error.code === "vistos_leadhub_writer_locked");
  intentStorage.values.set(retainedLockKey, JSON.stringify(intentLock));
  const settled = await executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: intentStorage, LEADHUB_API_TOKEN: "synthetic" });
  assert.equal(settled.status, "READBACK_ADOPTED");
  assert.equal(settled.profileWrites, 0);
  assert.equal(settled.lockReleased, true);
  assert.equal(settled.checks[0].unacknowledgedTagConfirmed, true);
  const saved = JSON.parse(intentStorage.values.get(syncStateKey));
  assert.equal(saved.totals.updated, 1);
  assert.equal(saved.totals.subscriptionChanges, 0);
  assert.equal(saved.totals.messagesSent, 0);
  assert.equal(saved.pending.length, 0);
  assert.equal(saved.checkpoint, intentState.checkpoint);
} finally { globalThis.fetch = originalFetch; }

// Empty journal recovery accepts either an explicitly observed owner or a
// stale request proven to have started after the last committed run. Age alone,
// an uncertain mutation, incomplete listing or a race still fails.
for (const scenario of ["empty", "proven-empty", "no-approval", "wrong-owner", "young", "journal", "truncated", "cas-race", "late-journal", "resume-claim"]) {
  const lock = { owner: "empty-read-owner", startedAt: "2026-01-01T00:00:00Z" };
  if (scenario === "young") lock.startedAt = new Date(Date.now() - 180000).toISOString();
  if (scenario === "resume-claim") Object.assign(lock, { phase: "READ_ONLY_RELEASING", claimId: "interrupted-claim", claimedAt: "2026-01-01T00:00:01Z" });
  const state = { checkpoint: "2026-01-01T00:00:00Z", pending: [], csvBatch: { phase: "VERIFY", items: [{ status: "CHECKED" }] },
    ...(scenario === "proven-empty" ? { lastRun: { status: "completed", finishedAt: "2025-12-31T23:59:59Z" } } : {}) };
  const seed = { [retainedLockKey]: JSON.stringify(lock), [syncStateKey]: JSON.stringify(state) };
  const journalKey = "protected-sync/vistos-leadhub-profiles/operations/empty-read-owner/42.json";
  if (scenario === "journal") seed[journalKey] = JSON.stringify({ status: "WRITE_INTENT" });
  const storage = new MemoryR2(seed);
  let lists = 0;
  const list = storage.list.bind(storage), put = storage.put.bind(storage);
  storage.list = async opts => {
    lists++;
    if (scenario === "truncated") return { objects: [], truncated: true };
    if (scenario === "late-journal" && lists === 2) storage.values.set(journalKey, JSON.stringify({ status: "WRITE_INTENT" }));
    return list(opts);
  };
  storage.put = async (key, value, options) => {
    if (key === retainedLockKey && scenario === "cas-race") return null;
    return put(key, value, options);
  };
  globalThis.fetch = async () => assert.fail("empty-lock recovery cannot call the provider");
  try {
    const run = executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: storage }, {
      recoveryOwner: ["no-approval", "proven-empty"].includes(scenario) ? undefined : scenario === "wrong-owner" ? "other" : lock.owner
    });
    if (["truncated", "cas-race", "late-journal", "journal", "young"].includes(scenario)) {
      await assert.rejects(run, error => ["writer_journal_incomplete", "writer_reconciliation_changed", "writer_journal_invalid", "vistos_leadhub_writer_locked"].includes(error.code));
      assert.ok(storage.values.has(retainedLockKey));
    } else {
      const result = await run;
      const recovered = ["empty", "proven-empty", "resume-claim", "no-approval", "wrong-owner"].includes(scenario);
      assert.equal(result.status, recovered ? "READ_ONLY_INTERRUPTION_RECOVERED" : "RECONCILIATION_REQUIRED");
      assert.equal(JSON.parse(storage.values.get(retainedLockKey)).phase === "RELEASED", recovered);
      assert.equal(result.profileWrites, 0);
    }
    assert.equal(storage.values.get(syncStateKey), JSON.stringify(state), "checkpoint, CSV reservations and ledger must remain identical");
  } finally { globalThis.fetch = originalFetch; }
}

// An interrupted batch can contain fully committed operations followed by an
// accepted write. Every operation needs a live readback; only the latter is
// newly adopted/counted. No writes to LeadHub are allowed during settlement.
const mixedOwner = "synthetic-mixed-batch";
const mixedSafety = { subscriptions: [{ code: "news", state: "unsubscribed" }], suppressed: true };
const committedItem = { ...selected, contactId: "41", normalizedEmail: "committed@example.test" };
const mixedProfiles = [committedItem, selected].map(item => ({ credentials: {
  user_id: __test.profileUserId(item.contactId), email_address: item.normalizedEmail, first_name: item.firstName
}, tags: [__test.tagPayload(item, true, "", mixedSafety).tag] }));
const mixedState = { checkpoint: "2026-01-01T00:00:00Z", totals: { created: 1 },
  pending: [{ ...selected, historical: true, manifestAction: "CREATE" }],
  historicalImport: { created: 1, readbackConfirmed: 1 }, profiles: { "41": {
    synced: true, active: true, email: committedItem.normalizedEmail, rowHash: "hash-41",
    sourceModified: "2026-01-01T00:00:00Z", ...mixedSafety
  } } };
const mixedLock = { owner: mixedOwner, startedAt: "2026-01-01T00:00:00Z", terminal: true };
const mixedSeed = { [retainedLockKey]: JSON.stringify(mixedLock), [syncStateKey]: JSON.stringify(mixedState) };
for (const item of [committedItem, selected]) mixedSeed[`protected-sync/vistos-leadhub-profiles/operations/${mixedOwner}/${item.contactId}.json`] = JSON.stringify({
  contactId: item.contactId, normalizedEmail: item.normalizedEmail, desired: "active", action: "created",
  rowHash: `hash-${item.contactId}`, sourceModified: "2026-01-01T00:00:00Z",
  status: item.contactId === "41" ? "READBACK_CONFIRMED" : "TAG_ACCEPTED",
  beforeSafety: mixedSafety, afterSafety: mixedSafety
});
const mixedR2 = new MemoryR2(mixedSeed);
let changedCommittedSafety = false;
globalThis.fetch = async (url, options) => {
  assert.equal(options.method, "GET", "settlement is provider READ-only");
  if (url.includes("/subscriptions/")) return Response.json(url.endsWith("/suppressed")
    ? { is_suppressed: !(changedCommittedSafety && url.includes("committed")) }
    : { subscriptions: mixedSafety.subscriptions });
  return Response.json(mixedProfiles.find(profile => url.endsWith(encodeURIComponent(profile.credentials.email_address))));
};
try {
  changedCommittedSafety = true;
  const rejected = await executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: mixedR2, LEADHUB_API_TOKEN: "synthetic" });
  assert.equal(rejected.lockReleased, true, "one changed contact cannot trap independently confirmed work");
  assert.equal(JSON.parse(mixedR2.values.get(syncStateKey)).quarantinedIdentities["41"].reason, "RECOVERY_CONSENT_CHANGED");
  mixedR2.values = new Map(Object.entries(mixedSeed));
  changedCommittedSafety = false;
  const settled = await executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: mixedR2, LEADHUB_API_TOKEN: "synthetic" });
  assert.equal(settled.status, "READBACK_ADOPTED");
  assert.equal(settled.profileWrites, 0);
  assert.equal(settled.checks.filter(check => check.alreadyCommitted).length, 1);
  const state = JSON.parse(mixedR2.values.get(syncStateKey));
  assert.equal(state.totals.created, 2, "committed profiles must not be counted twice");
  assert.equal(state.historicalImport.created, 2);
  assert.equal(state.historicalImport.readbackConfirmed, 2);
  assert.equal(state.pending.length, 0);
  assert.deepEqual(state.profiles["41"], mixedState.profiles["41"], "do not rewrite committed profile evidence");
  assert.equal(state.checkpoint, mixedState.checkpoint, "settlement never moves the checkpoint");
} finally { globalThis.fetch = originalFetch; }
console.log("Vistos → LeadHub partially committed batch recovery tests passed");

const ordered = __test.prioritizePending([
  { contactId: "history", historical: true, desired: "active" },
  { contactId: "new", desired: "active" },
  { contactId: "owned", desired: "active" },
  { contactId: "left", desired: "inactive" }
], { owned: { synced: true } });
assert.deepEqual(ordered.map(item => item.contactId), ["left", "new", "history", "owned"],
  "urgent removal remains first but routine business refresh cannot starve history");
let fairCursor = 0;
const fairCounts = { delta: 0, historical: 0, business: 0 };
for (let turn = 0; turn < 40; turn++) {
  // Refill every class continuously and emulate restart with only stored cursor.
  const first = __test.prioritizePending(ordered.filter(x => x.desired !== "inactive"),
    { owned: { synced: true } }, JSON.parse(JSON.stringify(fairCursor)))[0];
  fairCounts[first.queueClass]++;
  fairCursor = first.queueCursorAfter;
}
assert.deepEqual(fairCounts, { delta: 10, historical: 20, business: 10 });
assert.equal(__test.pendingClass({ contactId: "owned", rowHash: "changed" }, { owned: { synced: true, rowHash: "old" } }), "delta");
const ageStats = __test.queueStats([{ contactId: "h", historical: true, enqueuedAt: "2026-01-01T00:00:00Z", enqueuedAtEvidence: "ENQUEUED" }], {}, Date.parse("2026-01-01T01:00:00Z"));
assert.equal(ageStats.historical.oldestObservedAgeSeconds, 3600);
assert.equal(ageStats.historical.exactEnqueueTimeUnknown, 0);

const identityState = { baselineRunId: "synthetic-source", checkpoint: "2026-01-01T00:00:00Z",
  identityPending: { "42": true }, profiles: {}, pending: [] };
const identityStorage = new MemoryR2();
const identitySelection = new Map([["42", selected]]);
let identityJobStatus = "processing", identityProfiles = [];
let exportStarts = 0;
globalThis.fetch = async (url, options) => {
  if (url.endsWith("/segments/query/profiles")) {
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { segments: [{ targetingBlocks: [] }] }, "all profiles, not just subscribers");
    exportStarts++;
    return Response.json({ job_id: "synthetic-identities" }, { status: 202 });
  }
  assert.equal(options.method || "GET", "GET", "identity resolution never writes profiles or subscriptions");
  if (url.endsWith("/segments")) return Response.json([{ id: "b17444f7663241a0adb31b9a47dcf1a0" }]);
  if (url.endsWith("/result")) return new Response(gzipSync(identityProfiles.map(profile => JSON.stringify(profile)).join("\n")));
  return Response.json({ job_id: "synthetic-identities", state: identityJobStatus, errors: null });
};
try {
  const env = { R2_ARCHIVE: identityStorage, LEADHUB_API_TOKEN: "synthetic" };
  assert.deepEqual(await __test.refreshDeltaIdentities(env, identityState, identitySelection), []);
  assert.equal(identityState.manifestIdentityChecks, undefined, "acceptance is not a completed collision check");
  assert.deepEqual(await __test.refreshDeltaIdentities(env, identityState, identitySelection), []);
  assert.equal(exportStarts, 1, "waiting jobs are resumed, not repeatedly created");
  identityJobStatus = "done";
  assert.deepEqual(await __test.refreshDeltaIdentities(env, identityState, identitySelection), ["42"]);
  assert.equal(identityState.manifestIdentityChecks["42"].action, "CREATE");
  assert.deepEqual(identityState.identityPending, {});
  assert.equal(identityState.checkpoint, "2026-01-01T00:00:00Z");
  assert.ok(identityStorage.values.has("protected-sync/vistos-leadhub-profiles/identity-exports/synthetic-identities/manifest.json"));
  identityState.identityPending["42"] = true;
  identityProfiles = [{ ...owned, credentials: { ...owned.credentials, user_id: "foreign-id" } }];
  await __test.refreshDeltaIdentities(env, identityState, identitySelection);
  await __test.refreshDeltaIdentities(env, identityState, identitySelection);
  assert.equal(identityState.manifestIdentityChecks["42"].action, "SKIP", "email match alone never authorizes UPDATE");
  identityState.identityPending["42"] = true;
  identityProfiles = [{}];
  await __test.refreshDeltaIdentities(env, identityState, identitySelection);
  await assert.rejects(() => __test.refreshDeltaIdentities(env, identityState, identitySelection),
    error => error.code === "delta_identity_manifest_blocked");
  assert.equal(identityState.identityPending["42"], true, "failed export cannot lose pending identity checks");
} finally { globalThis.fetch = originalFetch; }
console.log("Vistos → LeadHub delta identity export and queue priority tests passed");

const contractDefinition = __test.BUSINESS_DEFINITIONS[0];
const contractRows = [
  { Id: 1, Directory_FK: "Company caption", Directory_FK_RecordId: 10, DirectoryManager_FK: 42, Koncovkakontakt_FK: null, Status_FK: 74 },
  { Id: 2, Directory_FK: 20, DirectoryManager_FK: 43, Koncovkakontakt_FK: null, Status_FK: 75 }
];
const compact = contractRows.map(row => __test.compactBusinessRow(row, contractDefinition));
const verifiedContracts = __test.verifyBusinessPasses({ total: 2, rows: compact }, { total: 2, rows: [...compact].reverse() }, contractDefinition);
assert.deepEqual(verifiedContracts.directIds, ["42"]);
assert.deepEqual(verifiedContracts.companyIds, ["10"]);
assert.equal(verifiedContracts.activeDocuments, 1);
assert.throws(() => __test.verifyBusinessPasses({ total: 2, rows: compact }, { total: 2, rows: [compact[0], compact[0]] }, contractDefinition));
assert.throws(() => __test.verifyBusinessPasses({ total: 3, rows: compact }, { total: 2, rows: compact }, contractDefinition));
const changedRelation = structuredClone(compact); changedRelation[0][1] = "99";
assert.throws(() => __test.verifyBusinessPasses({ total: 2, rows: compact }, { total: 2, rows: changedRelation }, contractDefinition),
  error => error.code === "business_passes_changed");
assert.throws(() => __test.compactBusinessRow({ ...contractRows[0], Directory_FK_RecordId: undefined }, contractDefinition));
const businessEvidence = { completedAt: new Date().toISOString(), results: { Contract: verifiedContracts } };
const companyOnly = __test.businessFlagsFor({ Id: "99", Parent_FK: "Caption", Parent_FK_RecordId: 10 }, businessEvidence);
assert.equal(companyOnly.contract_direct, "NO");
assert.equal(companyOnly.contract_company, "YES");
assert.equal(companyOnly.quote_company, "UNVERIFIED");
const directOnly = __test.businessFlagsFor({ Id: "42", Parent_FK: 20 }, businessEvidence);
assert.equal(directOnly.contract_direct, "YES");
assert.equal(directOnly.contract_company, "NO");
assert.equal(__test.businessFlagsFor({ Id: "42", Parent_FK: 10 }, businessEvidence, Date.now() + 5 * 3600000).contract_direct, "UNVERIFIED");
const businessRow = { Id: "42", Parent_FK: 10, Modified: "2026-09-24T00:00:00Z" };
const trackedBusiness = { synced: true, active: true, email: "owned@example.test",
  rowHash: __test.fingerprint(businessRow), businessFlags: {
    contract_direct: "YES", contract_company: "YES", quote_direct: "NO", quote_company: "NO",
    order_direct: "NO", order_company: "NO"
  } };
const expiredBusiness = __test.businessFlagsForProfile(businessRow, businessEvidence,
  trackedBusiness, trackedBusiness.email, Date.now() + 5 * 3600000);
assert.equal(expiredBusiness.deferred, false);
assert.deepEqual(expiredBusiness.flags, trackedBusiness.businessFlags,
  "expired evidence must not erase readback-confirmed flags on an unchanged source row");
assert.equal(__test.refreshPendingIntent({ contactId: "42", normalizedEmail: trackedBusiness.email,
  desired: "active", businessFlags: { contract_direct: "UNVERIFIED" } },
  { contactId: "42", normalizedEmail: trackedBusiness.email, businessFlags: expiredBusiness.flags },
  businessRow, trackedBusiness), null,
"an expired capture must coalesce an obsolete business UPDATE instead of re-enqueuing it");
const changedBusinessRow = { ...businessRow, Parent_FK: 20 };
assert.equal(__test.businessFlagsForProfile(changedBusinessRow, businessEvidence,
  trackedBusiness, trackedBusiness.email, Date.now() + 5 * 3600000).deferred, true,
"a changed source relation must wait for fresh evidence before rewriting a confirmed tag");
assert.equal(__test.businessFlagsForProfile(businessRow, businessEvidence,
  trackedBusiness, "different@example.test", Date.now() + 5 * 3600000).flags.contract_direct, "UNVERIFIED",
"confirmed flags must never be borrowed across identities");
assert.equal(__test.businessFlagsForProfile(businessRow, businessEvidence,
  null, trackedBusiness.email, Date.now() + 5 * 3600000).flags.contract_direct, "UNVERIFIED",
"a new profile cannot inherit a prior profile's business evidence");
const newerBusinessEvidence = { completedAt: new Date().toISOString(), results: {
  Contract: { status: "VERIFIED", directIds: [], companyIds: [], verifiedAt: new Date().toISOString() }
} };
assert.equal(__test.businessFlagsForProfile(businessRow, newerBusinessEvidence,
  trackedBusiness, trackedBusiness.email).flags.contract_direct, "NO",
"fresh verified evidence must replace a stale confirmed relation");
assert.equal(__test.tagPayload({ ...selected, businessFlags: directOnly }, false, "LEFT_COMPANY", mixedSafety).tag.data.contract_direct, "NO",
  "historical business relations cannot reactivate an excluded profile");
const businessR2 = new MemoryR2();
const businessEnv = { ...preparationEnv, R2_ARCHIVE: businessR2 };
let businessRequests = 0;
globalThis.fetch = async (url, options) => {
  assert.ok(url.startsWith("https://vistos.example.test"), "relation capture never calls LeadHub");
  const body = JSON.parse(options.body);
  if (body.LoginParam) return Response.json({ status: "OK" }, { headers: { "Set-Cookie": "VistosAccessToken=synthetic; Secure" } });
  assert.ok(body.GetPageParam || body.GetSchemaEntity, "only documented read operations");
  const request = body.GetPageParam || body.GetSchemaEntity;
  const definition = __test.BUSINESS_DEFINITIONS.find(item => item.entity === request.EntityName);
  assert.ok(definition, "InvoiceIssued and ServiceList are never read");
  if (body.GetSchemaEntity) return Response.json({ status: "OK", fields: ["Id", definition.company, ...definition.contacts,
    ...(definition.status ? [definition.status] : [])].map(ColumnName => ({ ColumnName })) });
  businessRequests++;
  const rows = definition.entity === "Contract" ? contractRows : [{ Id: 3, Customer_FK: 10, CustomerManager_FK: null }];
  return Response.json({ status: "OK", data: { recordsTotal: rows.length, recordsFiltered: rows.length, data: rows } });
};
try {
  for (let step = 0; step < 6; step++) await refreshVistosBusinessRelations(businessEnv);
  const saved = JSON.parse(businessR2.values.get("protected-sync/vistos-leadhub-profiles/business-current.json"));
  assert.equal(businessRequests, 6, "two independent full passes per entity");
  assert.equal(saved.results.Contract.status, "VERIFIED");
  assert.equal(saved.results.OrderReceived.directIds.length, 0, "never infer an absent direct contact");
  assert.equal(businessR2.values.has(syncStateKey), false, "business capture cannot change the delta checkpoint");
  await refreshVistosBusinessRelations(businessEnv);
  assert.equal(businessRequests, 6, "fresh business evidence is not needlessly re-read");
  const normalBusinessFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => JSON.parse(options.body).GetPageParam
    ? Response.json({ status: "OK", data: { data: [] } }) : normalBusinessFetch(url, options);
  const noCountStorage = new MemoryR2();
  const noCount = await refreshVistosBusinessRelations({ ...businessEnv, R2_ARCHIVE: noCountStorage });
  assert.equal(noCount.results.Contract.code, "business_total_changed", "absent counts must never masquerade as verified zero documents");
  const starts = [];
  globalThis.fetch = async (url, options) => {
    const request = JSON.parse(options.body).GetPageParam;
    if (!request) return normalBusinessFetch(url, options);
    starts.push(request.Start);
    const rows = Array.from({ length: 1000 }, (_, i) => ({ Id: request.Start + i + 1, Customer_FK: 10, CustomerManager_FK: null }));
    return Response.json({ status: "OK", data: { recordsTotal: 4000, recordsFiltered: 4000, data: rows } });
  };
  const blocksStorage = new MemoryR2({
    "protected-sync/vistos-leadhub-profiles/business-state.json": JSON.stringify({ id: "blocks", cursorVersion: 2,
      entityIndex: 1, pass: 0, offset: 0, blocks: 0, cursors: {},
      results: { Contract: verifiedContracts, OrderReceived: { status: "VERIFIED", documents: 0, directIds: [], companyIds: [] } } })
  });
  const firstBlock = await refreshVistosBusinessRelations({ ...businessEnv, R2_ARCHIVE: blocksStorage });
  assert.deepEqual(starts, [0, 1000, 2000], "one invocation must not read the whole large entity");
  assert.equal(firstBlock.offset, 3000);
  assert.equal(blocksStorage.values.has("protected-sync/vistos-leadhub-profiles/business-current.json"), false);
  const secondBlock = await refreshVistosBusinessRelations({ ...businessEnv, R2_ARCHIVE: blocksStorage });
  assert.equal(secondBlock.pass, 1);
  assert.equal(secondBlock.offset, 0);
  assert.equal(starts.at(-1), 3000, "the next stateless block resumes exactly at the stored offset");
  const fieldStorage = new MemoryR2({
    "protected-sync/vistos-leadhub-profiles/business-state.json": JSON.stringify({ id: "field-probe", entityIndex: 1, cursorVersion: 2, cursors: {},
      pass: 0, offset: 3000, results: { Contract: { status: "UNVERIFIED", code: "business_fields_missing" } } })
  });
  const probeRequests = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.LoginParam) return normalBusinessFetch(url, options);
    assert.ok(url.startsWith("https://vistos.example.test"));
    probeRequests.push(body);
    if (body.GetPageParam) {
      assert.equal(body.GetPageParam.Length, 25);
      return Response.json({ status: "OK", data: { recordsTotal: 1, recordsFiltered: 1, data: [{ Id: 1, Directory_FK: 10 }] } });
    }
    assert.equal(body.GetByIdParam.EntityId, 1);
    return Response.json({ status: "OK", data: { Id: 1, Directory_FK: 10, DirectoryManager_FK: null } });
  };
  const fieldResult = await refreshVistosBusinessRelations({ ...businessEnv, R2_ARCHIVE: fieldStorage });
  assert.equal(fieldResult.status, "UNVERIFIED", "one detail must not turn missing projected fields into empty relations");
  assert.equal(probeRequests.length, 2, "one bounded page and one detail only");
  assert.equal(fieldResult.fieldEvidence.fields.find(item => item.field === "DirectoryManager_FK").pageMissing, 1);
  assert.equal(fieldResult.fieldEvidence.fields.find(item => item.field === "DirectoryManager_FK").detailExplicitNull, true);
  assert.equal(fieldResult.fieldEvidence.fields.find(item => item.field === "Koncovkakontakt_FK").detailPresent, false);
  assert.equal(JSON.parse(fieldStorage.values.get("protected-sync/vistos-leadhub-profiles/business-state.json")).offset, 3000,
    "diagnostic read must not rewind or skip the next entity");
  assert.equal(fieldStorage.values.has(syncStateKey), false);
  assert.equal(fieldStorage.values.has("protected-sync/vistos-leadhub-profiles/business-current.json"), false);
} finally { globalThis.fetch = originalFetch; }
console.log("Vistos → LeadHub separate verified business relationship tests passed");

// A complete export + unique email + full name can authorize only a tag-only
// ledger link. Foreign IDs, different names and changed credentials stay blocked.
const linkSource = { ...selected, lastName: "Novák" };
const unownedProfile = { credentials: { ...owned.credentials, user_id: null, last_name: "Novák" }, tags: [] };
const linkPlan = plan([linkSource], [unownedProfile]).items[0];
assert.equal(linkPlan.action, "UPDATE");
const linkedItem = { ...linkSource, identityBinding: linkPlan.identityBinding };
assert.deepEqual(__test.tagPayload(linkedItem, true, "", mixedSafety).profile_identification, { email_address: linkSource.normalizedEmail });
assert.equal(__test.profileIdentityMatches(unownedProfile, linkedItem), true);
assert.equal(__test.profileIdentityMatches({ ...unownedProfile, credentials: { ...unownedProfile.credentials, user_id: "foreign" } }, linkedItem), false);
assert.equal(plan([linkSource], [{ ...unownedProfile, credentials: { ...unownedProfile.credentials, user_id: "foreign" } }]).items[0].reason, "FOREIGN_USER_ID_PRESERVED");
assert.equal(plan([linkSource], [{ ...unownedProfile, credentials: { ...unownedProfile.credentials, first_name: "Different" } }]).items[0].action, "SKIP");
const linkWrites = [];
let linkReadback = structuredClone(unownedProfile);
globalThis.fetch = async (url, options) => {
  if (options.method !== "GET") {
    assert.equal(options.method, "POST"); assert.ok(url.endsWith("/profiles/tags"), "existing link must never PUT profile/user_id");
    const body = JSON.parse(options.body); linkWrites.push(body);
    linkReadback.tags = [body.tag];
    return new Response(null, { status: 202 });
  }
  if (url.endsWith("/suppressed")) return Response.json({ is_suppressed: true });
  if (url.includes("/subscriptions/")) return Response.json({ subscriptions: twoStates });
  if (url.includes("/campaigns")) return Response.json([]);
  return Response.json(linkReadback);
};
try {
  const linked = await __test.upsertActiveProfile({ LEADHUB_API_TOKEN: "synthetic" }, linkedItem);
  assert.equal(linked.readback, true); assert.equal(linked.suppressed, true);
  assert.equal(linkWrites.length, 1);
  assert.deepEqual(linkWrites[0].profile_identification, { email_address: selected.normalizedEmail });
  assert.equal(linkReadback.credentials.user_id, null);
  const again = await __test.upsertActiveProfile({ LEADHUB_API_TOKEN: "synthetic" }, { ...linkedItem, rowHash: "source-modified-but-same-final-data" });
  assert.equal(again.action, "no_change");
  assert.equal(linkWrites.length, 1, "same resulting tag and profile cause no repeated provider write");
} finally { globalThis.fetch = originalFetch; }

// An unacknowledged legacy tag intent is never replayed. Only a terminated
// writer with the exact unchanged unowned identity/safety may isolate it.
for (const scenario of ["unchanged", "safety-changed", "foreign-id", "live-writer", "accepted-tag", "tag-present", "explicit-owner-tag-present"]) {
  const owner = `quarantine-${scenario}`;
  const lock = { owner, startedAt: "2026-01-01T00:00:00Z",
    terminal: !["live-writer", "explicit-owner-tag-present"].includes(scenario) };
  if (scenario === "live-writer") lock.startedAt = new Date().toISOString();
  const item = { ...linkedItem, historical: true, desired: "active", manifestAction: "UPDATE" };
  const seedState = { checkpoint: "2026-01-01T00:00:00Z", profiles: {}, pending: [item],
    historicalImport: { skipped: 55 }, manifestIdentityChecks: { "42": { action: "UPDATE" } } };
  const storage = new MemoryR2({ [retainedLockKey]: JSON.stringify(lock), [syncStateKey]: JSON.stringify(seedState),
    [`protected-sync/vistos-leadhub-profiles/operations/${owner}/42.json`]: JSON.stringify({
      contactId: "42", normalizedEmail: item.normalizedEmail, desired: "active", action: "updated",
      status: scenario === "accepted-tag" ? "TAG_ACCEPTED" : "WRITE_INTENT", beforeSafety: mixedSafety }),
    [`protected-sync/vistos-leadhub-profiles/operations/${owner}/43.json`]: JSON.stringify({ status: "INTENT" }) });
  globalThis.fetch = async (url, options) => {
    assert.equal(options.method, "GET", "ambiguous intent recovery may not replay any mutation");
    if (url.endsWith("/suppressed")) return Response.json({ is_suppressed: scenario !== "safety-changed" });
    if (url.includes("/subscriptions/")) return Response.json({ subscriptions: mixedSafety.subscriptions });
    return Response.json({ ...unownedProfile,
      credentials: { ...unownedProfile.credentials, user_id: scenario === "foreign-id" ? "foreign" : null },
      tags: ["tag-present", "explicit-owner-tag-present"].includes(scenario)
        ? [{ name: __test.TAG_NAME, data: { unknown: true } }] : [] });
  };
  try {
    if (scenario === "live-writer") {
      await assert.rejects(() => executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: storage }),
        error => error.code === "vistos_leadhub_writer_locked");
      continue;
    }
    const result = await executeVistosLeadHubHistoricalImport({ R2_ARCHIVE: storage, LEADHUB_API_TOKEN: "synthetic" });
    assert.equal(result.profileWrites, 0);
    if (["unchanged", "accepted-tag", "tag-present", "explicit-owner-tag-present", "foreign-id", "safety-changed"].includes(scenario)) {
      assert.equal(result.status, "AMBIGUOUS_INTENT_SKIPPED");
      assert.equal(result.profilesConfirmed, 0); assert.equal(result.profilesQuarantined, 1);
      assert.equal(result.lockReleased, true);
      const saved = JSON.parse(storage.values.get(syncStateKey));
      assert.equal(saved.pending.length, 0); assert.deepEqual(saved.profiles, {});
      assert.equal(saved.manifestIdentityChecks["42"].reason,
        scenario === "accepted-tag" ? "ACCEPTED_TAG_OUTCOME_UNVERIFIED" : scenario === "foreign-id" ? "RECOVERY_IDENTITY_MISMATCH"
          : scenario === "safety-changed" ? "RECOVERY_CONSENT_CHANGED" : "UNACKNOWLEDGED_TAG_INTENT");
      assert.equal(saved.quarantinedIdentities["42"].operationOutcome, "UNVERIFIED");
      assert.equal(saved.historicalImport.skipped, 56);
      assert.equal(saved.checkpoint, seedState.checkpoint);
    } else {
      assert.equal(result.lockReleased, false, scenario);
      assert.equal(storage.values.get(syncStateKey), JSON.stringify(seedState), scenario);
    }
  } finally { globalThis.fetch = originalFetch; }
}
console.log("Vistos legacy ambiguous tag intent isolation tests passed");

// Persisted continuation survives re-instantiation; cron never resets a live
// wakeup. Business and import alternate fairly, and API backoff is honored.
const continuationData = new Map(); let nextAlarm = null;
const continuationStorage = { get: async key => continuationData.get(key), put: async (key, value) => continuationData.set(key, structuredClone(value)),
  getAlarm: async () => nextAlarm, setAlarm: async at => { nextAlarm = at; } };
const continuationEnv = { VISTOS_LEADHUB_SYNC_TOKEN: "synthetic", BUSINESS_READ_ENABLED: "true" };
const modes = [];
globalThis.fetch = async (_, options) => { modes.push(JSON.parse(options.body).mode); return Response.json({ pending: 10, created: 1 }); };
try {
  const c = new VistosContinuationController(continuationStorage, continuationEnv);
  await c.ensureScheduled(); const firstAlarm = nextAlarm;
  await c.ensureScheduled(); assert.equal(nextAlarm, firstAlarm);
  continuationEnv.CSV_IMPORT_RECEIPT = "new-confirmed-receipt";
  await c.ensureScheduled();
  assert.match(continuationData.get("continuation").scheduledConfig, /new-confirmed-receipt/);
  const changedConfigAlarm = nextAlarm;
  await c.ensureScheduled(); assert.equal(nextAlarm, changedConfigAlarm);
  nextAlarm = Date.now() - 61000;
  await c.ensureScheduled();
  assert.ok(nextAlarm > Date.now(), "cron watchdog must replace a past-due durable alarm");
  const recoveredAlarm = nextAlarm;
  await c.ensureScheduled(); assert.equal(nextAlarm, recoveredAlarm,
    "cron watchdog must not keep moving a healthy future alarm");
  await c.alarm();
  await new VistosContinuationController(continuationStorage, continuationEnv).alarm();
  assert.deepEqual(modes, ["business-read", "execute-import"]);
  assert.equal(continuationData.get("continuation").steps, 2);
  globalThis.fetch = async () => Response.json({ code: "rate_limit" }, { status: 429, headers: { "retry-after": "120" } });
  const beforeFailure = Date.now(); await c.alarm();
  assert.ok(nextAlarm >= beforeFailure + 120000);
  assert.equal(continuationData.get("continuation").lastError.status, 429);
} finally { globalThis.fetch = originalFetch; }
console.log("Vistos tag-only identity linking and durable continuation tests passed");

// A shared dispatcher, not independent import writers: different identities
// overlap, the same identity never does, and failures drain started work.
const dispatchItems = Array.from({ length: 6 }, (_, index) => ({ contactId: String(index + 1), normalizedEmail: `synthetic-${index}@example.test` }));
let running = 0, maxRunning = 0;
const completions = [], dispatches = [];
await __test.processBoundedProfiles(dispatchItems, { concurrency: 2, budgetMs: 1000,
  onDispatch: item => dispatches.push(item.contactId) }, async item => {
  running++; maxRunning = Math.max(maxRunning, running);
  await new Promise(resolve => setTimeout(resolve, item.contactId === "1" ? 15 : 2));
  completions.push(item.contactId); running--;
});
assert.equal(maxRunning, 2); assert.equal(running, 0);
assert.equal(new Set(completions).size, 6);
assert.deepEqual(dispatches, dispatchItems.map(item => item.contactId));
let collisionCalls = 0;
await assert.rejects(() => __test.processBoundedProfiles([dispatchItems[0], { ...dispatchItems[1], normalizedEmail: " SYNTHETIC-0@example.test " }],
  { concurrency: 2, budgetMs: 1000 }, async () => { collisionCalls++; }), error => error.code === "batch_identity_collision");
assert.equal(collisionCalls, 0, "collision must fail before dispatch, not after a provider write");
const limited = [];
await __test.processBoundedProfiles(dispatchItems, { concurrency: 2, budgetMs: 0 }, async item => limited.push(item.contactId));
assert.equal(limited.length, 1, "elapsed budget retains undispatched work for the next invocation");
let drained = false, halted = false; const failedDispatches = [];
await assert.rejects(() => __test.processBoundedProfiles(dispatchItems, { concurrency: 2, budgetMs: 1000,
  onDispatch: item => failedDispatches.push(item.contactId), onFailure: () => { halted = true; } }, async item => {
  if (item.contactId === "1") { await new Promise(resolve => setTimeout(resolve, 2)); throw new Error("safety incident"); }
  await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(halted, true); drained = true;
}), /safety incident/);
assert.equal(drained, true); assert.deepEqual(failedDispatches, ["1", "2"]);
const serialized = __test.serialExecutor(); let shared = 0;
await Promise.all(Array.from({ length: 8 }, () => serialized(async () => {
  const previous = shared; await new Promise(resolve => setTimeout(resolve, 1)); shared = previous + 1;
})));
assert.equal(shared, 8, "serialized ledger commits do not lose concurrent completions");
const rateStorage = new MemoryR2(); let rateClock = 100000;
const rateSleep = async ms => { rateClock += ms; };
const limiter = __test.createApiLimiter(rateStorage, {}, () => rateClock, rateSleep);
const dispatchTimes = [];
for (let index = 0; index < 35; index++) { await limiter("profileRead", {}); dispatchTimes.push(rateClock); }
assert.ok(dispatchTimes.every((time, index) => !index || time - dispatchTimes[index - 1] >= 2100));
assert.ok(dispatchTimes.filter(time => time < dispatchTimes[0] + 60000).length <= 30);
assert.equal(rateStorage.values.size, 0, "do not serialize every API read through remote storage while the durable writer lock is held");
await limiter.persist();
const savedRates = JSON.parse([...rateStorage.values.values()][0]);
await __test.createApiLimiter(rateStorage, savedRates, () => rateClock, rateSleep)("profileRead", {});
assert.ok(rateClock - dispatchTimes.at(-1) >= 2100, "restart honors the already reserved API capacity");
let delayedUseClock = 100000;
const delayedUse = __test.createApiLimiter(new MemoryR2(), { tagWrite: 109000 }, () => delayedUseClock, async ms => { delayedUseClock += ms; });
delayedUseClock += 5000; // protected source/ledger reads, under the writer lock
await delayedUse("profileWrite", {});
assert.equal(delayedUseClock, 105000, "restart cooldown already elapsed during preparation; do not repeat it at first use");
await delayedUse("tagWrite", {});
assert.equal(delayedUseClock, 109000, "saved future reservation still wins over elapsed startup cooldown");
// Slow reservation persistence cannot bunch subsequent network dispatches.
const jitterR2 = new MemoryR2(); const jitterPut = jitterR2.put.bind(jitterR2); let jitterClock = 100000, jitterIndex = 0;
jitterR2.put = async (...args) => { jitterClock += [5000, 1, 3000, 2][jitterIndex++ % 4]; return jitterPut(...args); };
const jitterLimiter = __test.createApiLimiter(jitterR2, {}, () => jitterClock, async ms => { jitterClock += ms; });
const campaignDispatches = [];
for (let index = 0; index < 8; index++) { await jitterLimiter("campaignRead", {}); campaignDispatches.push(jitterClock); if (index % 2) await jitterLimiter.persist(); }
assert.ok(campaignDispatches.every((at, index) => !index || at - campaignDispatches[index - 1] >= 1200),
  "official 1/sec applies to actual dispatch, not planned reservation times");
const crashedAt = jitterClock;
await __test.createApiLimiter(jitterR2, {}, () => jitterClock, async ms => { jitterClock += ms; })("campaignRead", {});
assert.ok(jitterClock - crashedAt >= 1200, "even a crash without saved handoff gets a full cooldown after the previous writer has ended");
const campaignEvents = [];
await Promise.all([5000, 1, 3000, 2].map(latency => jitterLimiter.runCampaign(async () => {
  await jitterLimiter("campaignRead", {});
  campaignEvents.push({ type: "start", at: jitterClock });
  jitterClock += latency; await Promise.resolve();
  campaignEvents.push({ type: "end", at: jitterClock });
}, {})));
for (let index = 2; index < campaignEvents.length; index += 2) {
  assert.equal(campaignEvents[index].type, "start");
  assert.ok(campaignEvents[index].at - campaignEvents[index - 1].at >= 1200,
    "campaign reads are spaced after prior response, not just local dispatch, even with variable provider latency");
}
assert.equal(jitterClock, campaignEvents.at(-1).at, "last campaign response returns without a trailing sleep");
await jitterLimiter.persist();
const campaignHandoff = JSON.parse([...jitterR2.values.values()][0]);
const lastCampaignAt = jitterClock;
await __test.createApiLimiter(jitterR2, campaignHandoff, () => jitterClock, async ms => { jitterClock += ms; })("campaignRead", {});
assert.ok(jitterClock - lastCampaignAt >= 1200, "deferred cooldown survives the next writer");
for (const family of ["profileRead", "profileWrite", "tagWrite", "subscriptionsRead", "suppressionRead"]) {
  let time = 0; const times = [];
  const l = __test.createApiLimiter(new MemoryR2(), {}, () => time, async ms => { time += ms; });
  await Promise.all(Array.from({ length: 90 }, async () => { await l(family, {}); times.push(time); }));
  // Every sliding window, not just the first minute; queued lanes share quota.
  for (const at of times) {
    assert.ok(times.filter(t => t >= at && t < at + 60000).length <= 30);
    assert.ok(times.filter(t => t >= at && t < at + 1000).length <= 10);
  }
}
assert.equal(__test.API_SPACING_MS.segmentsRead, 60200);
assert.equal(__test.API_SPACING_MS.jobRead, 1200);
assert.throws(() => limiter("undocumentedEndpoint", {}), error => error.code === "leadhub_rate_policy_missing");
assert.equal(__test.retryAfterSeconds("17"), 17);
assert.equal(__test.retryAfterSeconds("Sun, 13 Sep 2026 01:00:30 GMT", Date.parse("2026-09-13T01:00:00Z")), 30);
assert.equal(__test.retryAfterSeconds(null), 60);
assert.equal(__test.retryAfterSeconds("nonsense"), 60);
const pausedR2 = new MemoryR2(); let pausedClock = 0, limitedCalls = 0;
const pausedLimiter = __test.createApiLimiter(pausedR2, {}, () => pausedClock, async ms => { pausedClock += ms; });
const pausedWriter = { halted: false, checkDeadline() {}, async assertActive() {} };
globalThis.fetch = async () => { limitedCalls++; return new Response(null, { status: 429, headers: { "Retry-After": "125" } }); };
try {
  await assert.rejects(() => __test.leadHubRequest({ LEADHUB_API_TOKEN: "synthetic", syncApiLimiter: pausedLimiter, syncWriter: pausedWriter },
    "/profiles/email-address/synthetic@example.test"), error => error.upstreamStatus === 429 && error.retryAfterSeconds === 125);
  assert.equal(pausedWriter.halted, true);
  await assert.rejects(() => pausedLimiter("profileRead", {}), error => error.requestNotDispatched === true);
  assert.equal(limitedCalls, 1, "queued requests do not spend quota after 429");
  await pausedLimiter.persist();
  assert.equal(JSON.parse([...pausedR2.values.values()][0]).profileRead, pausedClock + 125000);
} finally { globalThis.fetch = originalFetch; }
const controlState = {};
const healthyMetrics = { calls: { profileRead: { count: 12, milliseconds: 24000, maxMs: 4000 } }, rateLimits: 0 };
const confirmed = { readbackConfirmed: 3 };
assert.equal(__test.profileConcurrency(controlState), 3);
for (const at of [1000, 61000, 181000]) __test.recordThroughputControl(controlState, 3, healthyMetrics, confirmed, 60000, null, at);
assert.equal(__test.profileConcurrency(controlState, 181000), 4);
__test.recordThroughputControl(controlState, 4, healthyMetrics, confirmed, 60000, { code: "provider_429", retryAfterSeconds: 700 }, 200000);
assert.equal(__test.profileConcurrency(controlState, 200000), 3);
assert.equal(controlState.throughputControl.cooldownUntil, 900000);
for (const at of [210000, 410000, 610000]) __test.recordThroughputControl(controlState, 3, healthyMetrics, confirmed, 60000, null, at);
assert.equal(__test.profileConcurrency(controlState, 610000), 3, "successful calls cannot bypass cooldown");
__test.recordThroughputControl(controlState, 3, { ...healthyMetrics, calls: { profileRead: { count: 1, milliseconds: 16000, maxMs: 16000 } } }, confirmed, 60000, null, 920000);
assert.equal(__test.profileConcurrency(controlState, 920000), 2, "provider latency backs off without waiting for 429");
// Production batches contained one 16s GET among seven reads averaging 4.45s.
// Repeated outliers must not reset a ten-minute cooldown indefinitely at one lane.
const outlierMetrics = { calls: { profileRead: { count: 7, milliseconds: 31138, maxMs: 16335 } }, rateLimits: 0 };
let recoveringControl = { throughputControl: { version: "endpoint-pacing-v1", concurrency: 1,
  cooldownUntil: 601000, windowStartedAt: 1000, healthyRuns: 0, confirmedProfiles: 0 } };
for (const at of [61000, 181000, 400000]) {
  __test.recordThroughputControl(recoveringControl, 1, outlierMetrics, confirmed, 60000, null, at);
  assert.equal(recoveringControl.throughputControl.cooldownUntil, 601000, "an isolated slow read cannot extend the existing cooldown");
  assert.equal(__test.profileConcurrency(recoveringControl, at), 1, "the existing cooldown still applies");
  recoveringControl = JSON.parse(JSON.stringify(recoveringControl)); // persisted state across invocations
}
__test.recordThroughputControl(recoveringControl, 1, outlierMetrics, confirmed, 60000, null, 601000);
assert.equal(__test.profileConcurrency(recoveringControl, 601000), 2, "confirmed bounded batches recover one lane after cooldown");
for (const at of [661000, 721000, 781000]) __test.recordThroughputControl(recoveringControl, 2, outlierMetrics, confirmed, 60000, null, at);
assert.equal(__test.profileConcurrency(recoveringControl, 781000), 3, "recovery remains gradual");
for (const at of [841000, 901000, 961000]) __test.recordThroughputControl(recoveringControl, 3, outlierMetrics, confirmed, 60000, null, at);
assert.equal(__test.profileConcurrency(recoveringControl, 961000), 4);
__test.recordThroughputControl(recoveringControl, 4, outlierMetrics, confirmed, 60000, null, 1200000);
assert.equal(__test.profileConcurrency(recoveringControl, 1200000), 4, "outliers do not lower lanes or increase the existing maximum");
const noReadbackControl = { throughputControl: { version: "endpoint-pacing-v1", concurrency: 1 } };
for (const at of [1000, 181000, 361000, 541000]) __test.recordThroughputControl(noReadbackControl, 1, outlierMetrics, { readbackConfirmed: 0 }, 60000, null, at);
assert.equal(__test.profileConcurrency(noReadbackControl, 541000), 1, "elapsed time without confirmed results cannot increase concurrency");
for (const [metrics, duration, error] of [
  [healthyMetrics, 85001, null],
  [{ calls: { profileRead: { count: 10, milliseconds: 60010, maxMs: 16000 } }, rateLimits: 0 }, 60000, null],
  [{ ...healthyMetrics, rateLimits: 1 }, 60000, null],
  [healthyMetrics, 60000, { code: "leadhub_subscription_or_suppression_changed" }]
]) {
  const guardedControl = { throughputControl: { version: "endpoint-pacing-v1", concurrency: 4 } };
  __test.recordThroughputControl(guardedControl, 4, metrics, confirmed, duration, error, 1000);
  assert.equal(__test.profileConcurrency(guardedControl, 1000), 3, "aggregate slowness, time budget and errors still back off");
  assert.equal(guardedControl.throughputControl.cooldownUntil, 601000);
}
for (const count of [3, 4]) {
  let active = 0, peak = 0; const finished = new Set();
  await __test.processBoundedProfiles(dispatchItems, { concurrency: count, budgetMs: 1000 }, async item => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    finished.add(item.contactId); active--;
  });
  assert.equal(peak, count); assert.equal(finished.size, dispatchItems.length); assert.equal(active, 0);
}
let haltedWrites = 0;
const haltedJournalEvents = [];
const sharedHalt = { halted: false, checkDeadline() {}, async assertActive() {} };
globalThis.fetch = async (url, options) => {
  if (options.method !== "GET") { haltedWrites++; assert.fail("incident must block provider dispatch"); }
  if (url.includes("/subscriptions/")) return Response.json(url.endsWith("/suppressed") ? { is_suppressed: false } : { subscriptions: [] });
  if (url.includes("/campaigns")) return Response.json([]);
  return Response.json(owned);
};
try {
  await assert.rejects(() => __test.upsertActiveProfile({ LEADHUB_API_TOKEN: "synthetic", syncWriter: sharedHalt,
    syncApiLimiter: async family => { if (family === "tagWrite" || family === "profileWrite") sharedHalt.halted = true; }
  }, { ...selected, businessFlags: { quote_direct: "YES" } }, async (_safety, event) => haltedJournalEvents.push(event)), error => error.code === "coordinator_halted");
  assert.equal(haltedWrites, 0, "an incident while waiting for API capacity is checked again immediately before dispatch");
  assert.equal(haltedJournalEvents.at(-1).rejected, true);
  assert.equal(haltedJournalEvents.at(-1).notDispatched, true, "provably cancelled dispatch cannot remain an ambiguous WRITE_INTENT");
} finally { globalThis.fetch = originalFetch; }
const incidentR2 = new MemoryR2({ [syncStateKey]: JSON.stringify({ checkpoint: new Date().toISOString(), safetyIncident: { code: "synthetic" } }) });
await assert.rejects(() => runVistosLeadHubProfileSync({ R2_ARCHIVE: incidentR2 }), error => error.code === "safety_incident_unresolved");
console.log("Vistos bounded concurrent dispatcher, drain, ledger and persistent rate-limit tests passed");
const oldLinks = Array.from({ length: 30 }, (_, i) => ({ contactId: `link-${i}`, desired: "active", historical: true, historicalKind: "link" }));
const oldCreates = Array.from({ length: 30 }, (_, i) => ({ contactId: `create-${i}`, desired: "active", historical: true, historicalKind: "create" }));
let historyFairQueue = [...oldLinks, ...oldCreates], historyCursor = 0, outerCursor = 0;
const historyKinds = [];
for (let step = 0; step < 20; step++) {
  const next = __test.prioritizePending(historyFairQueue, {}, outerCursor, historyCursor)[0];
  historyKinds.push(next.historicalKind);
  outerCursor = next.queueCursorAfter; historyCursor = next.historicalCursorAfter;
  historyFairQueue = historyFairQueue.filter(item => item.contactId !== next.contactId);
}
assert.deepEqual(historyKinds, Array.from({ length: 20 }, (_, i) => i % 2 ? "link" : "create"),
  "thousands of unowned links cannot postpone all historical CREATE operations; the cursor survives every restart");

// Exercise the actual coordinated writer with four new profiles, then resume
// its persisted state. Synthetic subscriptions include an existing opt-out.
const batchRows = [701, 702, 703, 704].map(Id => ({ ...preparationRow, Id: String(Id), Email1: `synthetic-${Id}@example.test` }));
const batchR2 = new MemoryR2({
  [syncStateKey]: JSON.stringify({ checkpoint: "2026-09-11T01:00:00Z", profiles: {},
    throughputControl: { version: "endpoint-pacing-v1", concurrency: 4 },
    modifiedFilterVerification: { testedAt: new Date().toISOString() },
    snapshotKey: "synthetic/snapshot", dnsKey: "synthetic/dns",
    pending: batchRows.map(row => ({ contactId: row.Id, normalizedEmail: row.Email1, desired: "active", firstName: row.FirstName })) }),
  "synthetic/snapshot": JSON.stringify({ rows: batchRows, schemaMetadata: preparationSchema }),
  "synthetic/dns": JSON.stringify({ results: { "example.test": { status: "VALID_DOMAIN", checkedAt: "2026-09-11T00:00:00Z" } } })
});
const batchProfiles = new Map(); let batchWrites = 0;
const batchInitial = Object.fromEntries(batchR2.values);
let batchLedgerCommits = 0;
const batchPut = batchR2.put.bind(batchR2);
batchR2.put = async (key, ...args) => { if (key === syncStateKey) batchLedgerCommits++; return batchPut(key, ...args); };
globalThis.fetch = async (url, options) => {
  if (url.startsWith("https://vistos.example.test")) {
    const body = JSON.parse(options.body);
    if (body.LoginParam) return Response.json({ status: "OK" }, { headers: { "Set-Cookie": "VistosAccessToken=synthetic; Secure" } });
    if (body.GetByIdParam) return Response.json({ status: "OK", data: batchRows.find(row => row.Id === String(body.GetByIdParam.EntityId)) });
    return Response.json({ status: "OK", data: { recordsTotal: batchRows.length, recordsFiltered: 0, data: [] } });
  }
  if (url.includes("/subscriptions/")) {
    assert.equal(options.method, "GET");
    return Response.json(url.endsWith("/suppressed") ? { is_suppressed: false } : { subscriptions: twoStates });
  }
  if (url.includes("/campaigns")) return Response.json([]);
  if (options.method === "PUT") {
    assert.ok(url.endsWith("/profiles"));
    const body = JSON.parse(options.body);
    assert.equal(batchProfiles.has(body.email_address), false, "no repeated creation");
    batchProfiles.set(body.email_address, { credentials: body, tags: [] }); batchWrites++;
    return new Response(null, { status: 202 });
  }
  if (options.method === "POST") {
    assert.ok(url.endsWith("/profiles/tags"));
    const body = JSON.parse(options.body);
    const profile = [...batchProfiles.values()].find(row => row.credentials.user_id === body.profile_identification.user_id);
    assert.ok(profile); profile.tags = [body.tag]; batchWrites++;
    return new Response(null, { status: 202 });
  }
  const profile = batchProfiles.get(decodeURIComponent(url.split("/").at(-1)));
  return profile ? Response.json(profile) : new Response(null, { status: 404 });
};
try {
  const batchEnv = { ...preparationEnv, R2_ARCHIVE: batchR2 };
  const slowSourceR2 = new MemoryR2(batchInitial), slowSourcePut = slowSourceR2.put.bind(slowSourceR2);
  const beforeSlowSourceNow = Date.now;
  slowSourceR2.put = async (key, ...args) => {
    const result = await slowSourcePut(key, ...args);
    if (key === syncStateKey) Date.now = () => beforeSlowSourceNow() + 30000;
    return result;
  };
  try {
    const prepared = await runVistosLeadHubProfileSync({ ...batchEnv, R2_ARCHIVE: slowSourceR2 },
      { scheduledAt: "2026-09-11T01:01:00Z", batchLimit: 4 });
    assert.equal(prepared.status, "SOURCE_PREPARED");
    assert.equal(prepared.profileWrites, 0); assert.equal(batchWrites, 0);
    const persisted = JSON.parse(slowSourceR2.values.get(syncStateKey));
    assert.equal(persisted.pending.length, 4);
    assert.equal(persisted.checkpoint, "2026-09-11T01:01:00.000Z");
    assert.equal(JSON.parse(slowSourceR2.values.get(retainedLockKey)).phase, "RELEASED", "slow preparation yields before any provider dispatch");
  } finally { Date.now = beforeSlowSourceNow; }
  const batch = await runVistosLeadHubProfileSync(batchEnv, { scheduledAt: "2026-09-11T01:01:00Z", batchLimit: 4 });
  assert.equal(batch.concurrency, 4);
  assert.equal(batch.newlyCompletedProfiles, 4); assert.equal(batch.newlyCreatedProfiles, 4);
  const saved = JSON.parse(batchR2.values.get(syncStateKey));
  assert.equal(Object.keys(saved.profiles).length, 4); assert.equal(saved.pending.length, 0);
  assert.equal(saved.totals.created, 4); assert.equal(batchWrites, 8);
  assert.equal(batchLedgerCommits, 2, "one pre-write queue commit and one confirmed batch ledger commit, not one large state per profile");
  assert.ok(Object.values(saved.profiles).every(profile => JSON.stringify(profile.subscriptions) === JSON.stringify(twoStates)));
  assert.equal(JSON.parse(batchR2.values.get(retainedLockKey)).phase, "RELEASED");

  // Reproduce termination after the complete batch commit, before finally
  // releases its non-terminal lock. Recovery performs fresh GETs only and
  // must not touch the ledger, queue, counters, checkpoint or provider data.
  const committedSeed = Object.fromEntries(batchR2.values);
  const committedOwner = saved.lastRun.writerOwner;
  const committedLock = { owner: committedOwner, startedAt: new Date(Date.parse(saved.lastRun.startedAt) - 1000).toISOString() };
  committedSeed[retainedLockKey] = JSON.stringify(committedLock);
  const journalPrefix = `protected-sync/vistos-leadhub-profiles/operations/${committedOwner}/`;
  const journalKeys = Object.keys(committedSeed).filter(key => key.startsWith(journalPrefix));
  const receiptKey = `protected-sync/vistos-leadhub-profiles/runs/${saved.lastRun.sourceThrough.replace(/[:.]/g, "-")}.json`;
  const nowBeforeRecovery = Date.now;
  const recoveryFetch = globalThis.fetch;
  Date.now = () => nowBeforeRecovery() + 900000;
  try {
    for (const scenario of ["complete", "legacy", "missing-journal", "unknown-intent", "ledger-mismatch",
      "business-mismatch", "missing-receipt", "wrong-owner", "safety-changed", "identity-changed", "tag-changed",
      "active-claim", "stale-claim", "cas-race", "receipt-failure", "cleanup-failure"]) {
      const storage = new MemoryR2(committedSeed);
      const update = (key, fn) => { const value = JSON.parse(storage.values.get(key)); fn(value); storage.values.set(key, JSON.stringify(value)); };
      if (scenario === "legacy") for (const key of [syncStateKey, receiptKey]) update(key, value => {
        const run = key === syncStateKey ? value.lastRun : value;
        delete run.writerOwner; delete run.committedContactIds;
      });
      if (scenario === "missing-journal") storage.values.delete(journalKeys[0]);
      if (scenario === "unknown-intent") update(journalKeys[0], value => { value.status = "WRITE_INTENT"; });
      if (scenario === "ledger-mismatch") update(syncStateKey, value => { value.profiles["701"].rowHash = "different"; });
      if (scenario === "business-mismatch") update(syncStateKey, value => { value.profiles["701"].businessFlags = { contract_direct: "YES" }; });
      if (scenario === "missing-receipt") storage.values.delete(receiptKey);
      if (scenario === "wrong-owner") update(syncStateKey, value => { value.lastRun.writerOwner = "other-writer"; });
      if (["active-claim", "stale-claim"].includes(scenario)) update(retainedLockKey, value => {
        value.phase = "COMMITTED_RELEASING"; value.claimId = "previous-attempt";
        value.claimedAt = new Date(Date.now() - (scenario === "stale-claim" ? 900000 : 0)).toISOString();
      });
      const ledgerBefore = storage.values.get(syncStateKey);
      const put = storage.put.bind(storage);
      let failOnce = true;
      storage.put = async (key, ...args) => {
        if (!["unknown-intent", "ledger-mismatch", "business-mismatch", "safety-changed", "identity-changed", "tag-changed"].includes(scenario))
          assert.notEqual(key, syncStateKey, "fully committed batches need no ledger mutation");
        if (key === retainedLockKey && scenario === "cas-race") {
          storage.values.set(key, JSON.stringify({ owner: "new-writer" })); return null;
        }
        if (key.endsWith("/settled.json") && scenario === "receipt-failure" && failOnce) {
          failOnce = false; throw new Error("synthetic recovery receipt failed");
        }
        if (key === retainedLockKey && JSON.parse(args[0]).phase === "RELEASED" && scenario === "cleanup-failure" && failOnce) {
          failOnce = false; throw new Error("synthetic cleanup failed");
        }
        return put(key, ...args);
      };
      globalThis.fetch = async (url, options) => {
        assert.equal(options.method, "GET", `${scenario}: recovery cannot replay a provider mutation`);
        const response = await recoveryFetch(url, options);
        const data = await response.json();
        if (scenario === "safety-changed" && url.endsWith("/suppressed")) data.is_suppressed = true;
        if (data.credentials && scenario === "identity-changed") data.credentials.user_id = "foreign";
        if (data.tags && scenario === "tag-changed") data.tags = [];
        return Response.json(data, { status: response.status });
      };
      const recover = () => executeVistosLeadHubHistoricalImport({ ...batchEnv, R2_ARCHIVE: storage });
      if (["cas-race", "active-claim"].includes(scenario)) {
        await assert.rejects(recover, error => ["writer_reconciliation_changed", "vistos_leadhub_writer_locked"].includes(error.code));
        assert.equal(storage.values.has(retainedLockKey), true);
      } else if (["receipt-failure", "cleanup-failure"].includes(scenario)) {
        await assert.rejects(recover, /synthetic/);
        assert.equal(storage.values.has(retainedLockKey), true);
        update(retainedLockKey, value => { value.expiresAt = new Date(Date.now() - 180000).toISOString(); value.nextAttemptAt = new Date(Date.now() - 1).toISOString(); });
        assert.equal((await recover()).status, "COMMITTED_BATCH_RECOVERED", "restart retries only cleanup with fresh readback");
      } else {
        const result = await recover();
        const complete = ["complete", "legacy", "stale-claim"].includes(scenario);
        const isolated = ["unknown-intent", "ledger-mismatch", "business-mismatch", "safety-changed", "identity-changed", "tag-changed"].includes(scenario);
        assert.equal(result.status, complete ? "COMMITTED_BATCH_RECOVERED" : isolated ? "AMBIGUOUS_INTENT_SKIPPED" : "READBACK_ADOPTED", scenario);
        assert.equal(result.lockReleased, true, scenario);
        assert.equal(result.profileWrites, 0);
        assert.equal(JSON.parse(storage.values.get(syncStateKey)).totals.created, 4, "recovery never recounts confirmed profiles");
      }
      if (!["unknown-intent", "ledger-mismatch", "business-mismatch", "safety-changed", "identity-changed", "tag-changed"].includes(scenario))
        assert.equal(storage.values.get(syncStateKey), ledgerBefore, scenario);
      assert.equal(batchWrites, 8, scenario);
    }
  } finally { Date.now = nowBeforeRecovery; globalThis.fetch = recoveryFetch; }
  console.log("Completed batch cleanup: terminal-less recovery, full receipt, safety, CAS and restart tests passed");
  await runVistosLeadHubProfileSync(batchEnv, { scheduledAt: "2026-09-11T01:02:00Z" });
  assert.equal(batchWrites, 8, "resume uses the common ledger; no duplicate profile or unchanged tag write");

  // Crash-equivalent ledger persistence failure after both provider readbacks:
  // recovery uses the durable operation journals and performs GETs only.
  const faultR2 = new MemoryR2(batchInitial), faultPut = faultR2.put.bind(faultR2);
  batchProfiles.clear(); batchWrites = 0;
  faultR2.put = async (key, ...args) => {
    if (key === syncStateKey && batchWrites > 0) throw new Error("synthetic batch ledger unavailable");
    return faultPut(key, ...args);
  };
  await assert.rejects(() => runVistosLeadHubProfileSync({ ...batchEnv, R2_ARCHIVE: faultR2 },
    { scheduledAt: "2026-09-11T01:01:00Z", batchLimit: 4 }), /synthetic batch ledger unavailable/);
  assert.equal(batchWrites, 8);
  assert.equal(Object.keys(JSON.parse(faultR2.values.get(syncStateKey)).profiles).length, 0);
  const failedLock = JSON.parse(faultR2.values.get(retainedLockKey));
  assert.equal(failedLock.terminal, true);
  faultR2.values.set(retainedLockKey, JSON.stringify({ ...failedLock, startedAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T00:02:00Z" }));
  faultR2.values.set(`protected-sync/vistos-leadhub-profiles/operations/${failedLock.owner}/read-only.json`,
    JSON.stringify({ status: "INTENT", contactId: "999", desired: "active" }));
  faultR2.put = faultPut;
  const recovered = await executeVistosLeadHubHistoricalImport({ ...batchEnv, R2_ARCHIVE: faultR2 });
  assert.equal(recovered.profileWrites, 0); assert.equal(batchWrites, 8);
  assert.equal(Object.keys(JSON.parse(faultR2.values.get(syncStateKey)).profiles).length, 4);
  assert.equal(JSON.parse(faultR2.values.get(retainedLockKey)).phase, "RELEASED", "read-only sibling intent cannot trap safely confirmed operations");
  const isolatedState = JSON.parse(batchInitial[syncStateKey]);
  isolatedState.quarantinedIdentities = {
    "701": { email: "previous-address@example.test", reason: "UNACKNOWLEDGED_TAG_INTENT" },
    "other-id": { email: batchRows[1].Email1, reason: "UNACKNOWLEDGED_TAG_INTENT" },
    "703": { email: batchRows[2].Email1, reason: "UNACKNOWLEDGED_TAG_INTENT" },
    "704": { email: batchRows[3].Email1, reason: "UNACKNOWLEDGED_TAG_INTENT" }
  };
  const isolatedR2 = new MemoryR2({ ...batchInitial, [syncStateKey]: JSON.stringify(isolatedState) });
  const writesBeforeIsolation = batchWrites;
  const isolated = await runVistosLeadHubProfileSync({ ...batchEnv, R2_ARCHIVE: isolatedR2 }, { scheduledAt: "2026-09-11T01:03:00Z", batchLimit: 2 });
  assert.equal(isolated.newlyCompletedProfiles, 0);
  assert.equal(batchWrites, writesBeforeIsolation, "neither changed email of quarantined ID nor same email on another ID can resurrect an intent");
  assert.equal(JSON.parse(isolatedR2.values.get(syncStateKey)).manifestIdentityChecks["701"].action, "SKIP");
  const reservedState = JSON.parse(batchInitial[syncStateKey]);
  reservedState.csvBatch = { id: "synthetic-reservation", phase: "ARMED", items: batchRows.map(row => ({
    contactId: String(row.Id), normalizedEmail: row.Email1, status: "CHECKED"
  })) };
  const reservedR2 = new MemoryR2({ ...batchInitial, [syncStateKey]: JSON.stringify(reservedState) });
  const reservedResult = await runVistosLeadHubProfileSync({ ...batchEnv, R2_ARCHIVE: reservedR2 },
    { scheduledAt: "2026-09-11T01:03:00Z", batchLimit: 4 });
  assert.equal(reservedResult.readbackConfirmed, 0, "ordinary writer cannot touch CSV-reserved identities");
  assert.equal(batchWrites, writesBeforeIsolation, "normal queue coalescing cannot bypass CSV reservations");
  assert.equal(JSON.parse(reservedR2.values.get(syncStateKey)).csvBatch.phase, "ARMED");
} finally { globalThis.fetch = originalFetch; }
console.log("Vistos full four-profile concurrent writer + restart + preserved opt-out test passed");

const pendingRow = { Id: "42", Modified: "2026-09-12T00:00:00Z" };
const originState = { profiles: {}, pending: [{ contactId: "42", desired: "active" }, { contactId: "43", desired: "active" }],
  historicalImport: { planned: { CREATE: 0, UPDATE: 0, NO_CHANGE: 0, SKIP: 1 } },
  manifestIdentityChecks: { "42": { action: "UPDATE" } } };
__test.classifyHistoricalOrigins(originState, [{ contactId: "42" }]);
assert.equal(originState.pending[0].historical, true);
assert.equal(originState.historicalImport.planned.UPDATE, 1);
assert.equal(originState.historicalImport.initialPlanned.SKIP, 1);
assert.deepEqual(__test.prioritizePending(originState.pending).map(item => item.contactId), ["43", "42"],
  "a historical identity link must not starve a new delta profile");
const currentIntent = { ...selected, businessFlags: { contract_direct: "YES" } };
const staleIntent = { ...selected, desired: "active", businessFlags: { contract_direct: "NO" } };
const trackedIntent = { synced: true, active: true, email: selected.normalizedEmail,
  rowHash: __test.fingerprint(pendingRow), businessFlags: currentIntent.businessFlags };
assert.equal(__test.refreshPendingIntent(staleIntent, currentIntent, pendingRow, trackedIntent), null,
  "stale business intent cannot overwrite the already committed current flags");
assert.equal(__test.refreshPendingIntent(staleIntent, currentIntent, pendingRow, { ...trackedIntent, rowHash: "older" }).businessFlags.contract_direct, "YES");
assert.equal(__test.refreshPendingIntent(staleIntent, null, pendingRow, trackedIntent).desired, "inactive",
  "an excluded tracked profile must be removed from targeting, not silently skipped");
assert.equal(__test.refreshPendingIntent({ ...staleIntent, desired: "inactive" }, currentIntent, pendingRow, trackedIntent).desired, "inactive");

const hydratedFields = ["Id", "Directory_FK", "DirectoryManager_FK", "Koncovkakontakt_FK", "Status_FK"];
const pageWithoutManager = { ...contractRows[0] }; delete pageWithoutManager.DirectoryManager_FK;
let hydratedDetail = { Id: 1, Directory_FK: 10, DirectoryManager_FK: 42, Koncovkakontakt_FK: null, Status_FK: 74 };
globalThis.fetch = async (_, options) => {
  assert.equal(JSON.parse(options.body).GetByIdParam.EntityName, "Contract");
  return Response.json({ status: "OK", data: hydratedDetail });
};
try {
  const session = { cookie: "VistosAccessToken=synthetic" };
  assert.deepEqual(await __test.hydrateBusinessRow(preparationEnv, session, pageWithoutManager, contractDefinition, hydratedFields), compact[0]);
  hydratedDetail = { ...hydratedDetail, Directory_FK: 999 };
  await assert.rejects(() => __test.hydrateBusinessRow(preparationEnv, session, pageWithoutManager, contractDefinition, hydratedFields),
    error => error.code === "business_detail_changed");
  delete hydratedDetail.DirectoryManager_FK;
  await assert.rejects(() => __test.hydrateBusinessRow(preparationEnv, session, pageWithoutManager, contractDefinition, hydratedFields),
    error => error.code === "business_fields_missing");
} finally { globalThis.fetch = originalFetch; }
