import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SourceTextModule, SyntheticModule } from "node:vm";
import test from "node:test";
import { getReceivablesInvoiceRunnerStatus as status } from "../functions/_lib/receivables-invoice-runner-status.js";

const now = new Date("2026-12-14T11:10:00.000Z");
const attempt = {
  started_at: "2026-12-14T11:00:16.000Z", scheduled_at: "2026-12-14T11:00:15.000Z",
  finished_at: "2026-12-14T11:00:44.000Z", status: "dry_run", error_code: null
};

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE module_automation_runner_runs (
    id INTEGER PRIMARY KEY, module_key TEXT, runner_name TEXT, triggered_by TEXT,
    started_at TEXT, scheduled_at TEXT, finished_at TEXT, status TEXT, error_code TEXT, message TEXT);
    CREATE INDEX idx_module_automation_runner_runs_module ON module_automation_runner_runs(module_key,started_at);`);
  const queries = [], plans = [];
  const audit = { prepare(sql) {
    assert.match(sql, /^SELECT /, "status is strictly read-only");
    return { bind(...values) { return { async all() {
      queries.push({ sql, values });
      plans.push(sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map(r => r.detail).join("\n"));
      return { results: sqlite.prepare(sql).all(...values) };
    } }; } };
  } };
  function add(row = {}) {
    const r = { module_key: "receivables", runner_name: "receivables-vistos-invoice-sync",
      triggered_by: "invoice-cloudflare-cron", ...attempt, ...row };
    sqlite.prepare(`INSERT INTO module_automation_runner_runs(module_key,runner_name,triggered_by,
      started_at,scheduled_at,finished_at,status,error_code) VALUES(?,?,?,?,?,?,?,?)`)
      .run(r.module_key,r.runner_name,r.triggered_by,r.started_at,r.scheduled_at,r.finished_at,r.status,r.error_code);
  }
  const env = { DB_AUDIT: audit, DB_ARCHIVE: { prepare() { throw Error("archive must not be queried"); } } };
  return { sqlite, queries, plans, add, env, close: () => sqlite.close() };
}

test("an observed scheduled attempt is independent of the Pages flag", async () => {
  const f = fixture(); f.add();
  for (const flag of [undefined, "false", "true"]) {
    const before = f.sqlite.prepare("SELECT total_changes() n").get().n;
    const r = await status({ ...f.env, RECEIVABLES_INVOICE_SYNC_ENABLED: flag }, { now });
    assert.equal(r.enabled, true); assert.equal(r.state, "observed");
    assert.equal(r.pagesExecutionFlag, flag === undefined ? null : flag === "true");
    assert.equal(r.lastSuccessfulAttemptAt, attempt.finished_at);
    assert.equal(f.sqlite.prepare("SELECT total_changes() n").get().n, before);
  }
  assert.equal(f.queries.length, 6); f.close();
});

test("a Pages flag alone cannot assert a cloud scheduler", async () => {
  for (const env of [{}, { RECEIVABLES_INVOICE_SYNC_ENABLED: "true" }, { RECEIVABLES_INVOICE_SYNC_ENABLED: "false" }]) {
    const r = await status(env, { now });
    assert.equal(r.enabled, null); assert.equal(r.state, "unknown");
    assert.equal(r.reason, "runner_audit_unavailable");
  }
  const f = fixture();
  assert.equal((await status({ ...f.env, RECEIVABLES_INVOICE_SYNC_ENABLED: "true" }, { now })).reason, "runner_attempt_not_observed");
  f.close();
});

test("an error proves an attempt, not successful synchronization", async () => {
  const f = fixture();
  f.add({ started_at: "2026-12-14T10:45:16.000Z", scheduled_at: "2026-12-14T10:45:15.000Z", finished_at: "2026-12-14T10:45:40.000Z" });
  f.add({ status: "error", error_code: "receivables_ledger_sync_failed" });
  const r = await status(f.env, { now });
  assert.equal(r.enabled, true); assert.equal(r.state, "error");
  assert.equal(r.lastErrorCode, "receivables_ledger_sync_failed");
  assert.equal(r.lastSuccessfulAttemptAt, "2026-12-14T10:45:40.000Z");
  f.close();
});

test("a running attempt and a hung or stale attempt remain distinct", async () => {
  const f = fixture(); f.add({ status: "running", finished_at: null });
  const active = await status(f.env, { now });
  assert.equal(active.enabled, true); assert.equal(active.state, "running");
  assert.equal(active.lastSuccessfulAttemptAt, null);
  const stale = await status(f.env, { now: "2026-12-14T11:30:16.000Z" });
  assert.equal(stale.state, "stale"); assert.equal(stale.enabled, null);
  assert.equal(stale.lastAttemptAt, attempt.started_at);
  f.close();
});

test("old successes are stale evidence, never proof that a Worker is disabled", async () => {
  const f = fixture(); f.add();
  const r = await status(f.env, { now: "2026-12-14T12:00:00.000Z" });
  assert.equal(r.enabled, null); assert.equal(r.state, "stale");
  assert.equal(r.lastSuccessfulAttemptAt, attempt.finished_at);
  f.close();
});

test("manual and unrelated runs cannot impersonate the dedicated scheduled Worker", async () => {
  const f = fixture();
  f.add({ triggered_by: "manual" }); f.add({ module_key: "other" });
  f.add({ runner_name: "other" }); f.add({ scheduled_at: null });
  const r = await status(f.env, { now });
  assert.equal(r.enabled, null); assert.equal(r.reason, "runner_attempt_not_observed");
  f.close();
});

test("missing schema, overload and invalid clocks yield unknown evidence without raw errors", async () => {
  for (const message of ["no such table", "D1 overloaded; internal customer data"]) {
    const r = await status({ DB_AUDIT: { prepare() { throw Error(message); } } }, { now });
    assert.equal(r.enabled, null); assert.equal(r.reason, "runner_history_unavailable");
    assert.ok(!JSON.stringify(r).includes(message));
  }
  const r = await status({}, { now: "not a date" });
  assert.equal(r.reason, "runner_clock_unavailable"); assert.equal(r.observedAt, null);
});

test("a future completion or unverified outcome cannot become healthy", async () => {
  for (const row of [{ finished_at: "2026-12-14T12:00:00.000Z" },
    { scheduled_at: "2026-12-14T11:00:17.000Z" },
    { finished_at: "2026-12-14T10:59:59.000Z" },
    { finished_at: null }, { status: "unrecognized" }]) {
    const f = fixture(); f.add(row);
    const r = await status(f.env, { now });
    assert.equal(r.enabled, null); assert.equal(r.state, "unknown"); f.close();
  }
});

test("diagnostics project only safe metadata and bounded error codes", async () => {
  const f = fixture(); f.add({ status: "error", error_code: "private error text <token>" });
  const r = await status(f.env, { now });
  assert.equal(r.state, "error"); assert.equal(r.lastErrorCode, null);
  assert.ok(!JSON.stringify(r).includes("<token>")); f.close();
});

test("the actual SQL uses the existing index and bounds history at scale", async () => {
  const f = fixture();
  f.sqlite.exec(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<20000)
    INSERT INTO module_automation_runner_runs(module_key,runner_name,triggered_by,started_at,scheduled_at,status)
    SELECT 'other','other','manual','2026-12-14T11:00:00.000Z','2026-12-14T11:00:00.000Z','dry_run' FROM n;`);
  for (let i=0;i<40;i++) f.add();
  const r = await status(f.env, { now });
  assert.equal(r.state, "observed"); assert.equal(f.queries.length, 2);
  for (const plan of f.plans) {
    assert.match(plan, /SEARCH .* USING INDEX idx_module_automation_runner_runs_module/);
    assert.doesNotMatch(plan, /SCAN module_automation_runner_runs|TEMP B-TREE/);
  }
  assert.match(f.queries[0].sql, /LIMIT 16/);
  assert.equal(f.queries[0].values[2], "2026-12-12T11:10:00.000Z"); f.close();
});

async function route(permission, env, publication, clock = now) {
  const source = readFileSync(new URL("../functions/api/receivables/status.js", import.meta.url), "utf8");
  const module = new SourceTextModule(source);
  const helper = exports => new SyntheticModule(Object.keys(exports), function () {
    for (const [name,value] of Object.entries(exports)) this.setExport(name,value);
  });
  await module.link(specifier => specifier.endsWith("/auth.js") ? helper({
    requireUserPermission: async (_env,_request,name,action) => {
      assert.equal(name,"receivables"); assert.equal(action,"view");
      return { response: permission ? new Response("denied", { status: permission }) : null };
    }, json: value => Response.json(value)
  }) : specifier.endsWith("/receivables-store.js") ? helper({ receivablesApiStatus: () => "ready" })
    : specifier.endsWith("/receivables-ledger-sync.js") ? helper({ getReceivablesLedgerPublicationStatus: async () => publication })
      // The persisted fixture has fixed timestamps; exercise the real status
      // helper with the same explicit clock instead of the wall clock in CI.
      : helper({ getReceivablesInvoiceRunnerStatus: env => status(env, { now: clock }) }));
  await module.evaluate();
  return module.namespace.onRequestGet({ request: new Request("https://example.test/api/receivables/status"), env });
}

test("the real API handler preserves auth before reads and keeps publication errors separate", async () => {
  let queries = 0;
  for (const code of [401,403]) {
    const response = await route(code, { DB_AUDIT: { prepare() { queries++; throw Error("unauthorized DB read"); } } });
    assert.equal(response.status,code);
  }
  assert.equal(queries,0);
  const f=fixture(), at=new Date(Date.now()-1000).toISOString();
  f.add({started_at:at,scheduled_at:at,finished_at:at});
  const publication={status:"error",stale:true,processedRows:10,totalRows:20};
  const result=await (await route(null,{...f.env,RECEIVABLES_INVOICE_SYNC_ENABLED:"false"},publication)).json();
  assert.equal(result.cloudRunnerEnabled,true); assert.equal(result.cloudRunner.state,"observed");
  assert.equal(result.cloudRunner.observedAt,now.toISOString());
  assert.deepEqual(result.ledgerPublication,publication);
  assert.equal(result.outboundEnabled,false);
  const stale=await (await route(null,f.env,publication,"2026-12-14T12:00:00.000Z")).json();
  assert.equal(stale.cloudRunnerEnabled,null); assert.equal(stale.cloudRunner.state,"stale");
  assert.deepEqual(stale.ledgerPublication,publication);
  assert.equal(stale.outboundEnabled,false); f.close();
});
