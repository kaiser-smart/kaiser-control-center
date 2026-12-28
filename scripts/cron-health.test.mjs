import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { classifyCronRun, summarizeCronHealth } from "../functions/_lib/cron-run-health.js";
import { latestCronHealth } from "../functions/_lib/production-monitor-store.js";
import { systemCheckCronItems } from "../src/system-check-cron-items.js";
import { onRequestGet } from "../functions/api/system-check/status.js";
import { createSessionCookie } from "../functions/_lib/auth.js";

const observedAt = "2026-12-28T10:00:00.000Z";
const row = { id: "run-1", resource_key: "resource-1", dedupe_key: "dedupe-1",
  status: "running", started_at: "2026-12-28T09:00:00.000Z", finished_at: null };
const proof = { authoritative: true, runId: row.id, resourceKey: row.resource_key,
  owner: "owner-1", generation: 7, leaseOwner: "owner-1", leaseGeneration: 7,
  heartbeatAt: "2026-12-28T09:59:30.000Z", leaseExpiresAt: "2026-12-28T10:01:00.000Z" };
const classify = (value = row, evidence = null, clock = observedAt) =>
  classifyCronRun(value, { observedAt: clock, evidence, heartbeatMaxAgeMs: 120000 });
const counterpart = { ...row, id: "business-1", status: "ok", finished_at: "2026-12-28T09:59:00.000Z" };

test("current run requires a matched owner, generation, lease and fresh heartbeat", () => {
  const state = classify(row, proof);
  assert.equal(state.classification, "active");
  assert.equal(state.activityVerified, true);
  assert.equal(state.terminal, false);
  assert.equal(state.healthStatus, "OK");
});
test("waiting requires explicit reason, current checkpoint and future continuation", () => {
  const wait = { reason: "rate_limit", checkpointId: "cursor-42", checkpointCurrent: true,
    checkpointGeneration: 7, since: "2026-12-28T09:59:00.000Z", nextAttemptAt: "2026-12-28T10:05:00.000Z" };
  const state = classify(row, { ...proof, leaseOwner: null, wait });
  assert.equal(state.classification, "waiting");
  assert.equal(state.nextAttemptAt, wait.nextAttemptAt);
  for (const patch of [{ reason: "" }, { checkpointCurrent: false }, { checkpointGeneration: 6 },
    { checkpointId: "" }, { nextAttemptAt: observedAt }, { since: "2026-12-28T10:01:00.000Z" }]) {
    assert.equal(classify(row, { ...proof, leaseOwner: null, wait: { ...wait, ...patch } }).classification, "unverified");
  }
});
test("waiting cannot ignore a competing owner or newer generation", () => {
  const wait = { reason: "rate_limit", checkpointId: "cursor-42", checkpointCurrent: true,
    checkpointGeneration: 7, since: "2026-12-28T09:59:00.000Z", nextAttemptAt: "2026-12-28T10:05:00.000Z" };
  for (const patch of [{ leaseOwner: "other-owner" }, { leaseOwner: null, leaseGeneration: 8 },
    { leaseOwner: undefined }, { leaseExpiresAt: "invalid" }]) {
    assert.equal(classify(row, { ...proof, wait, ...patch }).classification, "unverified");
  }
});
test("activity and orphan classification require an explicit per-resource heartbeat policy", () => {
  assert.equal(classifyCronRun(row, { observedAt, evidence: proof }).classification, "unverified");
  for (const heartbeatMaxAgeMs of [0, -1, NaN, Infinity]) {
    assert.equal(classifyCronRun(row, { observedAt, evidence: proof, heartbeatMaxAgeMs }).classification, "unverified");
  }
});
test("orphaned requires expired lease, stale heartbeat and enforced fencing", () => {
  const stale = { ...proof, heartbeatAt: "2026-12-28T09:50:00.000Z",
    leaseExpiresAt: "2026-12-28T09:52:00.000Z" };
  assert.equal(classify(row, stale).classification, "unverified");
  const state = classify(row, { ...stale, fencingEnforced: true });
  assert.equal(state.classification, "orphaned");
  assert.equal(state.healthStatus, "WARNING");
  assert.equal("recoveryAllowed" in state, false);
});
test("age, running flag, zero counters or schedule alone never establish an orphan or activity", () => {
  const state = classify({ ...row, started_at: "2001-01-01T00:00:00.000Z",
    cron: "* * * * *", vehicles_processed: 0, next_run_at: "2026-12-28T10:01:00.000Z" });
  assert.equal(state.classification, "unverified");
  assert.equal(state.activityVerified, false);
});
for (const [name, patch] of Object.entries({
  unavailable: { authoritative: false }, wrongRun: { runId: "other-run" },
  wrongResource: { resourceKey: "other-resource" }, replacedOwner: { leaseOwner: "other-owner" },
  replacedGeneration: { leaseGeneration: 8 }, malformedGeneration: { generation: "7" },
  missingOwner: { owner: "" }, futureHeartbeat: { heartbeatAt: "2026-12-28T10:00:01.000Z" },
  staleHeartbeat: { heartbeatAt: "2026-12-28T09:50:00.000Z" },
  expiredLease: { leaseExpiresAt: observedAt }, malformedLease: { leaseExpiresAt: "tomorrow" },
  preRunHeartbeat: { heartbeatAt: "2026-12-28T08:59:59.000Z" },
  contradictoryLease: { leaseExpiresAt: "2026-12-28T09:59:00.000Z" }
})) {
  test("incomplete or contradictory lease proof: " + name, () => {
    assert.equal(classify(row, { ...proof, ...patch }).classification, "unverified");
  });
}
test("business completion with exact dedupe and resource explains an unclosed audit row", () => {
  const state = classify({ ...row, counterpart });
  assert.equal(state.classification, "completed_unclosed");
  assert.equal(state.counterpartId, counterpart.id);
  assert.equal(state.terminal, false);
});
for (const [name, patch] of Object.entries({
  wrongResource: { resource_key: "other" }, wrongDedupe: { dedupe_key: "other" },
  stillRunning: { status: "running" }, unfinished: { finished_at: null },
  futureFinish: { finished_at: "2026-12-28T10:01:00.000Z" },
  beforeParent: { started_at: "2026-12-28T08:00:00.000Z", finished_at: "2026-12-28T08:59:00.000Z" }
})) {
  test("counterpart cannot be inferred: " + name, () => {
    assert.equal(classify({ ...row, counterpart: { ...counterpart, ...patch } }).classification, "unverified");
  });
}
for (const [status, healthStatus] of [["ok", "OK"], ["dry_run", "OK"], ["error", "ERROR"],
  ["failed", "ERROR"], ["partial", "WARNING"], ["partial_failure", "WARNING"],
  ["partial_error", "WARNING"], ["blocked", "WARNING"], ["requires_confirmation", "WARNING"]]) {
  test("finished outcome remains visible: " + status, () => {
    const state = classify({ ...counterpart, status });
    assert.equal(state.classification, "completed");
    assert.equal(state.healthStatus, healthStatus);
    assert.equal(state.activityVerified, false);
  });
}
test("unknown, future and contradictory timestamps never become green", () => {
  for (const value of [null, { ...row, started_at: "bad" }, { ...row, started_at: "2026-02-30T09:00:00.000Z" },
    { ...row, started_at: "2026-12-28T10:00:01.000Z" },
    { ...counterpart, finished_at: "2026-12-28T09:59:00" },
    { ...counterpart, finished_at: "2026-12-28T10:00:01.000Z" },
    { ...counterpart, status: "new-status" }, { ...row, finished_at: counterpart.finished_at }]) {
    assert.equal(classify(value).healthStatus, "NEOVĚŘENO");
  }
  assert.equal(classify(row, proof, "").healthStatus, "NEOVĚŘENO");
});
test("a reported failure cannot disappear just because its finish record is missing", () => {
  for (const [status, expected] of [["error", "ERROR"], ["failed", "ERROR"], ["partial", "WARNING"]]) {
    const state = classify({ ...row, status });
    assert.equal(state.classification, "unverified");
    assert.equal(state.terminal, false);
    assert.equal(state.healthStatus, expected);
    assert.equal(summarizeCronHealth([state], 107).currentStatus, expected);
  }
});
test("107 unclosed rows cannot erase a genuine error or imply a healthy scheduler", () => {
  assert.equal(summarizeCronHealth([classify(counterpart)], 107).status, "WARNING");
  assert.equal(summarizeCronHealth([classify(counterpart)], 107).currentStatus, "OK");
  assert.equal(summarizeCronHealth([classify(counterpart)], 0).activityStatus, "NEOVĚŘENO");
  assert.equal(summarizeCronHealth([classify({ ...counterpart, status: "error" })], 107).status, "ERROR");
  assert.equal(summarizeCronHealth([classify(row)], 107).status, "NEOVĚŘENO");
});

const sources = [
  ["moduleRunners", "module_automation_runner_runs"],
  ["moduleAutomations", "module_automation_runs"],
  ["dataBoxPlus", "data_box_plus_sync_runs"],
  ["vehicleHistory", "vehicle_tracking_history_runs"],
  ["vehicleAnalytics", "vehicle_tracking_analytics_runs"],
  ["tripPairing", "fleet_trip_job_pairing_runs"],
  ["orwii", "fleet_orwii_fuel_sync_runs"], ["archives", "archive_runs"]
];
function fixture() {
  const db = new DatabaseSync(":memory:");
  const clock = Date.now();
  const iso = (offset) => new Date(clock + offset).toISOString();
  for (const [, table] of sources) {
    db.exec(`CREATE TABLE ${table} (
      id TEXT PRIMARY KEY, status TEXT, started_at TEXT, finished_at TEXT,
      runner_name TEXT, cron TEXT, source_table TEXT, message TEXT, errors TEXT, error_code TEXT,
      module_key TEXT, rule_id TEXT, dedupe_key TEXT
    )`);
    db.prepare(`INSERT INTO ${table}
      (id,status,started_at,finished_at,runner_name,source_table)
      VALUES (?, 'ok', ?, ?, 'invoice', 'audit')`).run(table + "-latest", iso(-30000), iso(-10000));
  }
  db.exec("CREATE UNIQUE INDEX pairing_dedupe ON fleet_trip_job_pairing_runs(dedupe_key)");
  db.exec("CREATE TABLE database_capacity_snapshots (recorded_at TEXT, database_domain TEXT, database_id TEXT)");
  for (const domain of ["core", "messages", "audit", "archive"]) {
    db.prepare("INSERT INTO database_capacity_snapshots VALUES (?, ?, ?)").run(iso(-10000), domain, domain);
  }
  const insertOpen = (table, id) => db.prepare(`INSERT INTO ${table}
    (id,status,started_at,runner_name) VALUES (?, 'running', ?, 'invoice')`).run(id, iso(-86400000));
  for (const [source, count] of [["moduleRunners", 21], ["moduleAutomations", 24],
    ["vehicleAnalytics", 59], ["tripPairing", 3]]) {
    const table = sources.find(([key]) => key === source)[1];
    for (let i = 0; i < count; i++) insertOpen(table, source + "-" + i);
  }
  db.prepare(`UPDATE module_automation_runs SET module_key='vehicle-tracking',
    rule_id='vehicle-tracking-trip-job-pairing-phase1a',dedupe_key='pair-1'
    WHERE id='moduleAutomations-0'`).run();
  db.prepare(`INSERT INTO fleet_trip_job_pairing_runs (id,status,started_at,finished_at,dedupe_key)
    VALUES ('confirmed-business-result','ok',?,?,'pair-1')`).run(iso(-86400000), iso(-86399000));
  const reads = [];
  const wrap = (sql, params = []) => ({
    bind: (...values) => wrap(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    first: async () => db.prepare(sql).get(...params) || null
  });
  const audit = { prepare(sql) {
    assert.match(sql, /^\s*SELECT\b/i, "the health reader must issue only SELECT");
    reads.push(sql);
    return wrap(sql);
  } };
  const snapshot = () => sources.map(([, table]) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  return { db, audit, reads, iso, insertOpen, snapshot };
}
test("real SQLite: 107 rows remain 107; one matched completion, 106 unverified; zero writes", async () => {
  const f = fixture();
  try {
    const before = f.snapshot();
    const changesBefore = f.db.prepare("SELECT total_changes() AS n").get().n;
    const health = await latestCronHealth({ DB_AUDIT: f.audit });
    assert.equal(health.status, "WARNING");
    assert.equal(health.currentStatus, "OK");
    assert.equal(health.activityStatus, "NEOVĚŘENO");
    assert.equal(health.nonTerminalCount, 107);
    assert.deepEqual(health.nonTerminalBySource, {
      moduleRunners: 21, moduleAutomations: 24, dataBoxPlus: 0, vehicleHistory: 0,
      vehicleAnalytics: 59, tripPairing: 3, orwii: 0, archives: 0
    });
    assert.equal(health.allTerminal, false);
    assert.equal(health.nonTerminalEvidence.sampledCount, 107);
    assert.equal(health.nonTerminalEvidence.classificationCounts.completed_unclosed, 1);
    assert.equal(health.nonTerminalEvidence.classificationCounts.unverified, 106);
    assert.equal(health.nonTerminalEvidence.truncated, false);
    assert.equal(health.nonTerminalEvidence.changedDuringRead, false);
    assert.equal(health.nonTerminalEvidence.rows.find((r) => r.id === "moduleAutomations-0").counterpartId, "confirmed-business-result");
    assert.equal(f.db.prepare("SELECT total_changes() AS n").get().n, changesBefore);
    assert.deepEqual(f.snapshot(), before);
  } finally { f.db.close(); }
});
test("real SQLite: old history does not mask a current DS error or partial failure", async () => {
  const f = fixture();
  try {
    for (const [status, expected] of [["error", "ERROR"], ["partial", "WARNING"]]) {
      f.db.prepare("UPDATE data_box_plus_sync_runs SET status=?,error_code='login_failed'").run(status);
      const health = await latestCronHealth({ DB_AUDIT: f.audit });
      assert.equal(health.status, expected);
      assert.equal(health.items.find((r) => r.key === "data-box-plus-sync").healthStatus, expected);
      assert.equal(health.nonTerminalCount, 107);
    }
  } finally { f.db.close(); }
});
test("real SQLite: recent running log without ownership evidence is unverified", async () => {
  const f = fixture();
  try {
    f.db.prepare("UPDATE module_automation_runner_runs SET status='running',finished_at=NULL WHERE id LIKE '%-latest'").run();
    const health = await latestCronHealth({ DB_AUDIT: f.audit });
    assert.equal(health.currentStatus, "NEOVĚŘENO");
    assert.equal(health.status, "NEOVĚŘENO");
    assert.equal(health.items.find((r) => r.key === "runner:invoice").classification, "unverified");
  } finally { f.db.close(); }
});
test("real SQLite: same dedupe in a different resource or producer cannot close an audit row", async () => {
  const f = fixture();
  try {
    for (const [column, value] of [["module_key", "other-resource"], ["rule_id", "other-producer"]]) {
      const original = f.db.prepare(`SELECT ${column} AS value FROM module_automation_runs WHERE id='moduleAutomations-0'`).get().value;
      f.db.prepare(`UPDATE module_automation_runs SET ${column}=? WHERE id='moduleAutomations-0'`).run(value);
      const health = await latestCronHealth({ DB_AUDIT: f.audit });
      assert.equal(health.nonTerminalEvidence.classificationCounts.completed_unclosed || 0, 0);
      f.db.prepare(`UPDATE module_automation_runs SET ${column}=? WHERE id='moduleAutomations-0'`).run(original);
    }
  } finally { f.db.close(); }
});
test("real SQLite: samples are bounded and omitted rows remain explicitly unknown", async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 50; i++) f.insertOpen("vehicle_tracking_analytics_runs", "extra-" + i);
    const health = await latestCronHealth({ DB_AUDIT: f.audit });
    assert.equal(health.nonTerminalCount, 157);
    assert.equal(health.nonTerminalEvidence.sampledBySource.vehicleAnalytics, 100);
    assert.equal(health.nonTerminalEvidence.sampledCount, 148);
    assert.equal(health.nonTerminalEvidence.status, "NEOVĚŘENO");
    assert.equal(health.nonTerminalEvidence.truncated, true);
    assert.equal(health.nonTerminalEvidence.changedDuringRead, false);
  } finally { f.db.close(); }
});
test("real SQLite: all eight sources can expose unclosed evidence without payload reads", async () => {
  const f = fixture();
  try {
    for (const key of ["dataBoxPlus", "vehicleHistory", "orwii", "archives"]) {
      f.insertOpen(sources.find(([source]) => source === key)[1], "extra-" + key);
    }
    const health = await latestCronHealth({ DB_AUDIT: f.audit });
    assert.equal(health.nonTerminalEvidence.sampledCount, 111);
    assert.equal(health.nonTerminalEvidence.classificationCounts.unverified, 110);
  } finally { f.db.close(); }
});
test("audit outage and absent binding cannot return a healthy result or leak raw errors", async () => {
  for (const env of [{}, { DB_AUDIT: { prepare() { throw new Error("sensitive SQL failure"); } } }]) {
    const health = await latestCronHealth(env);
    assert.equal(health.status, "NEOVĚŘENO");
    assert.equal(health.nonTerminalCount, null);
    assert.equal(JSON.stringify(health).includes("sensitive SQL"), false);
  }
});
test("history detail outage preserves the current DS error", async () => {
  const f = fixture();
  try {
    f.db.prepare("UPDATE data_box_plus_sync_runs SET status='error'").run();
    const audit = { prepare(sql) {
      if (/SELECT r\.id/.test(sql)) throw new Error("detail unavailable");
      return f.audit.prepare(sql);
    } };
    const health = await latestCronHealth({ DB_AUDIT: audit });
    assert.equal(health.status, "ERROR");
    assert.equal(health.nonTerminalCount, 107);
    assert.equal(health.nonTerminalEvidence.status, "NEOVĚŘENO");
    assert.equal(health.nonTerminalEvidence.sampledCount, 0);
  } finally { f.db.close(); }
});
test("independent reads report a changed inventory rather than claim an atomic snapshot", async () => {
  const f = fixture();
  try {
    const audit = { prepare(sql) {
      const statement = f.audit.prepare(sql);
      if (!sql.includes("AS module_runners")) return statement;
      return { async first() {
        const counts = await statement.first();
        return { ...counts, vehicle_analytics: counts.vehicle_analytics + 1 };
      } };
    } };
    const health = await latestCronHealth({ DB_AUDIT: audit });
    assert.equal(health.nonTerminalEvidence.changedDuringRead, true);
    assert.equal(health.nonTerminalEvidence.status, "NEOVĚŘENO");
    assert.equal(health.nonTerminalEvidence.snapshot, "independent_reads");
  } finally { f.db.close(); }
});
test("UI separates latest results, unknown activity and unresolved history", () => {
  const view = systemCheckCronItems({ cronHealth: { currentStatus: "OK", activityStatus: "NEOVĚŘENO",
    nonTerminalCount: 107, nonTerminalBySource: { vehicleAnalytics: 59 },
    nonTerminalEvidence: { status: "NEOVĚŘENO", sampledCount: 107,
      classificationCounts: { completed_unclosed: 1 }, note: "106 neověřených řádků" },
    items: [{ label: "DS", status: "partial", healthStatus: "WARNING", finishedAt: observedAt }]
  } }, (value) => value);
  assert.equal(view.find((r) => r.label === "Poslední evidované výsledky").status, "OK");
  assert.equal(view.find((r) => r.label === "Aktuální aktivita plánovačů").status, "NEOVĚŘENO");
  assert.match(view.find((r) => r.label === "Neuzavřená evidence").detail, /107 řádků/);
  assert.equal(view.find((r) => r.label === "DS").status, "WARNING");
  assert.match(view.find((r) => r.label === "DS").detail, /zahájeno nedoloženo/);
  assert.ok(view.some((r) => /Doložené dokončení/.test(r.label)));
});
test("UI unknown or legacy payload cannot infer green from terminal=true", () => {
  for (const data of [{}, { cronHealth: { items: [{ status: "mystery", terminal: true }] } }]) {
    const rows = systemCheckCronItems(data, String);
    assert.ok(rows.every((r) => r.status === "NEOVĚŘENO"));
  }
});
test("API rejects unauthenticated reads before touching audit evidence", async () => {
  let reads = 0;
  const response = await onRequestGet({ request: new Request("https://example.test/api/system-check/status"),
    env: { DB_AUDIT: { prepare() { reads++; throw new Error("must not read"); } } } });
  assert.equal(response.status, 401);
  assert.equal(reads, 0);
});
test("API rejects an authenticated user without system-check view permission", async () => {
  const user = { id: "cron-health-worker", name: "Synthetic worker", email: "worker@example.test",
    role: "worker", active: true, status: "active", deniedModules: ["system-check"] };
  const env = { AUTH_MODE: "mock", AUTH_USERS_JSON: JSON.stringify([user]) };
  const cookie = await createSessionCookie(env, user);
  let reads = 0;
  env.DB_AUDIT = { prepare() { reads++; throw new Error("must not read"); } };
  const response = await onRequestGet({ env, request: new Request("https://example.test/api/system-check/status",
    { headers: { Cookie: cookie.split(";")[0] } }) });
  assert.equal(response.status, 403);
  assert.equal(reads, 0);
});
