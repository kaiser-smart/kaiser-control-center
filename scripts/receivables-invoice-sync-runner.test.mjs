import assert from "node:assert/strict";
import { RECEIVABLES_LEDGER_FINANCE_REVISION } from "../functions/_lib/receivables-ledger-sync.js";
import { scheduledReceivablesAction, mostRecentReceivablesSourceSlot, runReceivablesInvoiceSyncAutomation } from "../functions/_lib/receivables-invoice-sync-runner.js";
import {
  assertIncrementalFilter,
  incrementalPageTotal,
  incrementalWindow
} from "../functions/_lib/receivables-vistos-invoice-snapshot.js";
import {
  onRequestGet,
  onRequestPost
} from "../functions/api/receivables/vistos/invoice-sync-internal.js";

assert.equal(
  scheduledReceivablesAction(new Date("2026-07-11T04:30:00.000Z")),
  "incremental",
  "06:30 Europe/Prague must schedule incremental sync in summer"
);
assert.equal(
  scheduledReceivablesAction(new Date("2026-07-11T08:30:00.000Z")),
  "incremental",
  "10:30 Europe/Prague must schedule incremental sync"
);
assert.equal(
  scheduledReceivablesAction(new Date("2026-07-12T00:30:00.000Z")),
  "",
  "Sunday must not restart the already imported invoice history"
);
assert.equal(
  scheduledReceivablesAction(new Date("2026-10-25T00:30:00.000Z")),
  "",
  "DST must not trigger an unsolicited full reimport"
);
assert.equal(
  scheduledReceivablesAction(new Date("2026-10-25T01:30:00.000Z")),
  "",
  "the repeated DST hour must not restart history"
);
assert.equal(
  scheduledReceivablesAction(new Date("2026-07-11T04:15:00.000Z")),
  "",
  "unscheduled quarter-hour must not start a new sync"
);

const window = incrementalWindow("2026-07-11T08:30:00.000Z", {
  periodTo: "2026-07-11T14:30:00.000Z",
  overlapHours: 6
});
assert.deepEqual(window.filter, {
  Modified_From: "2026-07-11T02:30:00Z",
  Modified_To: "2026-07-11T14:30:00Z"
});
assert.doesNotThrow(() => assertIncrementalFilter([
  { Id: "invoice-1", Modified: "2026-07-11T03:00:00Z" },
  { Id: "invoice-2", Modified: "2026-07-11T14:30:00Z" }
], window));
assert.throws(
  () => assertIncrementalFilter([{ Id: "invoice-old", Modified: "2026-07-10T23:59:59Z" }], window),
  (error) => error?.code === "receivables_vistos_modified_filter_unreliable"
);
assert.equal(
  incrementalPageTotal({ rows: [], total: 173620, filtered: 0 }),
  0,
  "recordsTotal must not turn an empty filtered result into a running 173620-row batch"
);
assert.equal(
  incrementalPageTotal({ rows: [{ Id: "1" }], total: 173620, filtered: 12 }),
  12,
  "recordsFiltered is the authoritative incremental total"
);
assert.equal(
  incrementalPageTotal({ rows: [], total: 173620, filtered: 0 }, 3000, 173620),
  3000,
  "an empty continuation page must close at the number of rows already loaded"
);
assert.throws(
  () => assertIncrementalFilter([{ Id: "invoice-no-modified" }], window),
  (error) => error?.code === "receivables_vistos_modified_filter_unreliable"
);

const unauthorized = await onRequestPost({
  request: new Request("https://example.test/api/receivables/vistos/invoice-sync-internal", {
    method: "POST",
    headers: { Authorization: "Bearer wrong" },
    body: JSON.stringify({ action: "incremental" })
  }),
  env: { RECEIVABLES_RUNNER_TOKEN: "expected" }
});
assert.equal(unauthorized.status, 401);
assert.equal((await unauthorized.json()).code, "receivables_runner_unauthorized");

const methodNotAllowed = await onRequestGet();
assert.equal(methodNotAllowed.status, 405);
assert.equal(methodNotAllowed.headers.get("Allow"), "POST");

console.log("receivables invoice sync runner tests passed");

// All runner state is in ARCHIVE + AUDIT. No CORE binding is added to the worker.
function acknowledgedSummary(syncedThrough) {
  return { syncedThrough, mappingRevision: "mapped", ledgerPublication: {
    mappingRevision: "mapped", syncedThrough, financeRevision: RECEIVABLES_LEDGER_FINANCE_REVISION,
    referencesRevision: null, totalRows: 12, status: "published"
  } };
}
function runnerFixture() {
  const state = { summary: acknowledgedSummary("2026-09-25T08:30:00.000Z"), size: 2_300_000_000,
    pending: null, success: false, calls: [], keys: new Set(), fail: false, noAck: false };
  const db = { prepare(sql) { return {
    sql, values: [], bind(...values) { this.values = values; return this; },
    async all() { assert.equal(sql, "SELECT 1 AS capacity_probe"); return { results: [], meta: { size_after: state.size } }; },
    async first() {
      if (sql.includes("vistos_invoice_snapshot")) return { id: "master", status: "snapshot", row_count: 12, parser_summary_json: JSON.stringify(state.summary) };
      if (sql.includes("vistos_invoice_incremental")) return state.pending;
      if (sql.includes("module_automation_runner_runs")) return state.success ? { id: "successful" } : null;
      return null;
    }
  }; }, async batch(statements) {
    for (const statement of statements) {
      if (statement.sql.includes("INSERT INTO module_automation_runs")) {
        const key = statement.values.at(-1);
        if (state.keys.has(key)) throw Error("UNIQUE constraint failed: idx_module_automation_runs_dedupe");
        state.keys.add(key);
      }
      if (statement.sql.includes("UPDATE module_automation_runner_runs") && statement.values[1] === "dry_run") state.success = true;
    }
    return statements.map(() => ({ success: true }));
  } };
  const env = { DB_ARCHIVE: db, DB_AUDIT: db, RECEIVABLES_RUNNER_TOKEN: "test-token", APP_BASE_URL: "https://example.test",
    D1_CAPACITY_BLOCK_BULK_WRITES: "true", RECEIVABLES_INVOICE_SYNC_ENABLED: "true" };
  const fetcher = async (url, options) => {
    assert.equal(url, "https://example.test/api/receivables/vistos/invoice-sync-internal");
    const body = JSON.parse(options.body); state.calls.push(body);
    if (state.fail) { state.fail = false; return Response.json({ error: "Temporary failure" }, { status: 503 }); }
    if (["incremental", "continue_incremental"].includes(body.action)) state.summary = acknowledgedSummary(body.scheduledAt);
    if (body.action === "publish" && !state.noAck) state.summary = acknowledgedSummary(state.summary.syncedThrough);
    return Response.json({ result: { batch: { id: "delta", status: "incremental", rowCount: 12 }, summary: { loadedRows: 12, totalRows: 12 } },
      writesLedger: true, ledgerPublication: { status: "published", processedRows: 12, totalRows: 12, reviewCount: 0 } });
  };
  return { state, env, fetcher };
}
for (const size of [0, 8_600_000_000, 2_300_000_000]) {
  const f = runnerFixture(); f.state.size = size;
  const result = await runReceivablesInvoiceSyncAutomation(f.env, { scheduledTime: Date.parse("2026-09-25T09:15:00Z") });
  assert.equal(result.status, size > 0 && size < 8_500_000_000 ? "not_scheduled" : "blocked");
}

const originalFetch = globalThis.fetch;
try {
  const f = runnerFixture(); globalThis.fetch = f.fetcher; f.state.fail = true;
  const options = { ensureInitialSync: true, triggeredBy: "invoice-cloudflare-cron" };
  assert.equal((await runReceivablesInvoiceSyncAutomation(f.env, { ...options, scheduledTime: Date.parse("2026-09-25T09:00:00Z") })).status, "error");
  assert.equal(f.state.success, false);
  const retry = await runReceivablesInvoiceSyncAutomation(f.env, { ...options, scheduledTime: Date.parse("2026-09-25T09:15:00Z") });
  assert.equal(retry.status, "dry_run"); assert.equal(retry.writesLedger, true);
  assert.equal((await runReceivablesInvoiceSyncAutomation(f.env, { ...options, scheduledTime: Date.parse("2026-09-25T09:45:00Z") })).status, "not_scheduled");
  assert.deepEqual(f.state.calls.map(x => x.action), ["incremental", "incremental"]);

  // A scheduled slot blocked by reconciliation is caught at the next quarter-hour.
  const missed = runnerFixture(); globalThis.fetch = missed.fetcher;
  missed.state.summary = { ...acknowledgedSummary("2026-12-05T17:30:00.000Z"), reconciliationApplying: true };
  const blocked = await runReceivablesInvoiceSyncAutomation(missed.env, { scheduledTime: Date.parse("2026-12-06T05:30:00Z") });
  assert.equal(blocked.waitingReason, "reconciliation_applying"); assert.equal(missed.state.calls.length, 0);
  missed.state.pending = { status: "incremental_running" };
  assert.equal((await runReceivablesInvoiceSyncAutomation(missed.env, { scheduledTime: Date.parse("2026-12-06T05:35:00Z") })).waitingReason, "reconciliation_applying", "continuing incremental also defers");
  missed.state.pending = null; missed.state.summary.reconciliationApplying = false;
  assert.equal((await runReceivablesInvoiceSyncAutomation(missed.env, { scheduledTime: Date.parse("2026-12-06T05:45:00Z") })).action, "incremental");
  assert.equal((await runReceivablesInvoiceSyncAutomation(missed.env, { scheduledTime: Date.parse("2026-12-06T06:00:00Z") })).status, "not_scheduled");
  assert.equal(missed.state.calls.length, 1);

  // Unacknowledged publications resume every 15 minutes, without re-reading Vistos.
  const pending = runnerFixture(); globalThis.fetch = pending.fetcher; delete pending.state.summary.ledgerPublication;
  pending.state.noAck = true;
  assert.equal((await runReceivablesInvoiceSyncAutomation(pending.env, { scheduledTime: Date.parse("2026-09-25T09:00:00Z") })).action, "publish");
  assert.equal((await runReceivablesInvoiceSyncAutomation(pending.env, { scheduledTime: Date.parse("2026-09-25T09:00:00Z") })).status, "skipped", "same-slot dedupe");
  pending.state.noAck = false;
  assert.equal((await runReceivablesInvoiceSyncAutomation(pending.env, { scheduledTime: Date.parse("2026-09-25T09:15:00Z") })).action, "publish");
  assert.equal((await runReceivablesInvoiceSyncAutomation(pending.env, { scheduledTime: Date.parse("2026-09-25T09:30:00Z") })).status, "not_scheduled");
  assert.equal(pending.state.calls.length, 2);
} finally { globalThis.fetch = originalFetch; }

assert.equal(mostRecentReceivablesSourceSlot(new Date("2026-10-25T02:15:00Z")), "2026-10-24T16:30:00.000Z", "autumn transition uses previous day's summer offset");
assert.equal(mostRecentReceivablesSourceSlot(new Date("2026-03-29T02:15:00Z")), "2026-03-28T17:30:00.000Z", "spring transition uses previous day's winter offset");
assert.equal(mostRecentReceivablesSourceSlot(new Date("2026-12-06T05:45:00Z")), "2026-12-06T05:30:00.000Z");
console.log("Four daily Prague slots, DST, missed-slot catch-up, source barriers, ARCHIVE acknowledgement and resumable publication passed");
