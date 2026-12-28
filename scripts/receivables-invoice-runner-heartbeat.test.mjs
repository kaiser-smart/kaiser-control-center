import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SourceTextModule, SyntheticModule } from "node:vm";
import test from "node:test";
import { withReceivablesInvoiceHeartbeat as tick, getReceivablesInvoiceHeartbeatStatus as heartbeat } from "../functions/_lib/receivables-invoice-runner-heartbeat.js";
import { getReceivablesInvoiceRunnerStatus as status } from "../functions/_lib/receivables-invoice-runner-status.js";

const options = () => ({ scheduledTime: Date.now() - 1000, triggeredBy: "invoice-cloudflare-cron", cron: "*/15 * * * *" });
function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0016_create_module_automation_runner_runs.sql", import.meta.url), "utf8"));
  const queries = [], plans = [];
  const db = { prepare(sql) {
    assert.match(sql, /^(INSERT OR IGNORE INTO|UPDATE|SELECT) /);
    assert.match(sql, /module_automation_runner_runs/);
    const self = this; let values;
    return { bind(...args) { values = args; return this; }, async run() {
      queries.push({sql,values});
      if (self.failWrite === "before") throw Error("private database token");
      const r = sqlite.prepare(sql).run(...values);
      if (self.failWrite === "after") throw Error("private database token");
      return { meta: { changes: Number(r.changes) } };
    }, async all() {
      queries.push({sql,values});
      if (self.failRead) throw Error("private database token");
      plans.push(sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map(r=>r.detail).join("\n"));
      return { results: sqlite.prepare(sql).all(...values) };
    } };
  } };
  const inaccessible = { prepare() { throw Error("heartbeat must not access business storage"); } };
  const env = { DB_AUDIT: db, DB_ARCHIVE: inaccessible, DB_CORE: inaccessible };
  const rows = () => sqlite.prepare("SELECT * FROM module_automation_runner_runs ORDER BY started_at DESC").all();
  const add = row => {
    const now = new Date(Date.now()-1000).toISOString();
    const r = { id: crypto.randomUUID(), module_key: "receivables", runner_name: "receivables-vistos-invoice-heartbeat",
      triggered_by: "invoice-cloudflare-cron", started_at: now, scheduled_at: now, finished_at: now,
      status: "skipped", message: "invoice_tick_idle", error_code: null, created_at: now, ...row };
    const keys=Object.keys(r); sqlite.prepare(`INSERT INTO module_automation_runner_runs (${keys}) VALUES (${keys.map(()=>"?")})`).run(...Object.values(r));
  };
  return { sqlite, db, env, queries, plans, rows, add, close:()=>sqlite.close() };
}

test("every business outcome has its own metadata tick without changing its result", async () => {
  const states = { not_scheduled: "waiting", waiting: "waiting", skipped: "waiting", dry_run: "observed", blocked: "blocked", error: "error" };
  for (const [outcome, expected] of Object.entries(states)) {
    const f=fixture(); let calls=0;
    const original={status:outcome,privateField:"must not be persisted",writesLedger:outcome==="dry_run"};
    const returned=await tick(f.env,options(),async()=>{calls++;return original;});
    assert.equal(returned,original); assert.equal(calls,1);
    assert.equal(f.rows().length,1); assert.ok(f.rows()[0].finished_at);
    assert.equal(f.rows()[0].d1_binding,"DB_AUDIT");
    assert.equal(f.rows()[0].database_name,"SMART_ODPADY_AUDIT");
    assert.equal((await heartbeat(f.env)).state,expected);
    assert.ok(!JSON.stringify(f.rows()).includes("privateField"));
    assert.ok(!JSON.stringify(f.rows()).includes("must not be persisted"));
    assert.equal(f.queries.filter(q=>q.sql.startsWith("INSERT")).length,1);
    assert.equal(f.queries.filter(q=>q.sql.startsWith("UPDATE")).length,1); f.close();
  }
});

test("a thrown work failure is preserved and recorded without its raw error", async () => {
  const f=fixture(), original=Error("secret provider response");
  await assert.rejects(tick(f.env,options(),async()=>{throw original;}),error=>error===original);
  assert.equal((await heartbeat(f.env)).state,"error");
  assert.ok(!JSON.stringify(f.rows()).includes(original.message)); f.close();
});

test("an unknown business outcome is not promoted to successful liveness", async () => {
  for (const outcome of [null, "__proto__", "constructor", "unexpected"]) {
    const f=fixture(), result={status:outcome};
    assert.equal(await tick(f.env,options(),async()=>result),result);
    const h=await heartbeat(f.env); assert.equal(h.state,"error");
    assert.equal(h.lastErrorCode,"receivables_invoice_tick_outcome_unverified"); f.close();
  }
});

test("a live tick is visible before the callback finishes", async () => {
  const f=fixture(); let release, entered;
  const ready=new Promise(r=>entered=r), pending=new Promise(r=>release=r);
  const running=tick(f.env,options(),async()=>{entered();await pending;return {status:"not_scheduled"};});
  await ready; assert.equal((await heartbeat(f.env)).state,"running");
  release(); await running; assert.equal((await heartbeat(f.env)).state,"waiting"); f.close();
});

test("a duplicate tick cannot finish or overwrite the original invocation", async () => {
  const f=fixture(), same=options(); let release, entered;
  const ready=new Promise(r=>entered=r), pending=new Promise(r=>release=r);
  const original=tick(f.env,same,async()=>{entered();await pending;return {status:"not_scheduled"};});
  await ready;
  assert.deepEqual(await tick(f.env,same,async()=>({status:"error"})),{status:"error"});
  assert.equal(f.rows().length,1); assert.equal(f.rows()[0].status,"running");
  release(); await original;
  const before=f.rows()[0]; await tick(f.env,same,async()=>({status:"blocked"}));
  assert.deepEqual(f.rows()[0],before); assert.equal((await heartbeat(f.env)).reason,"runner_tick_idle"); f.close();
});

test("audit failures never repeat or mask business work and never leak raw errors", async () => {
  const log=console.error, logs=[]; console.error=(...args)=>logs.push(args);
  try {
    for (const failure of ["before","after"]) {
      const f=fixture(); f.db.failWrite=failure; let calls=0;
      const original={status:"not_scheduled"};
      assert.equal(await tick(f.env,options(),async()=>{calls++;return original;}),original);
      assert.equal(calls,1);
      const h=await heartbeat(f.env);
      assert.equal(h.state,failure==="before"?"unknown":"running");
      assert.notEqual(h.state,"observed"); f.close();
    }
    const f=fixture(); let calls=0;
    await tick(f.env,options(),async()=>{calls++;f.db.failWrite="before";return {status:"dry_run"};});
    assert.equal(calls,1); assert.equal((await heartbeat(f.env)).state,"running");
    const old=new Date(Date.now()-31*60000).toISOString();
    f.sqlite.prepare("UPDATE module_automation_runner_runs SET started_at=?,scheduled_at=?").run(old,old);
    assert.equal((await heartbeat(f.env)).state,"stale"); f.close();
    await tick({},options(),async()=>({status:"not_scheduled"}));
    assert.ok(logs.length>=4); assert.ok(!JSON.stringify(logs).includes("private database token"));
  } finally {console.error=log;}
});

test("invalid clocks and non-scheduled callers cannot manufacture a tick", async () => {
  const f=fixture(), log=console.error; console.error=()=>{};
  try {
    for (const change of [{scheduledTime:NaN},{scheduledTime:null},{scheduledTime:Date.now()+60000},{triggeredBy:"manual"}]) {
      await tick(f.env,{...options(),...change},async()=>({status:"not_scheduled"}));
    }
    assert.equal(f.rows().length,0);
  } finally {console.error=log;f.close();}
});

test("fresh idle ticks retain the last real work success across many idle slots", async () => {
  const f=fixture(), workAt=new Date(Date.now()-5*3600000).toISOString();
  f.add({runner_name:"receivables-vistos-invoice-sync",status:"dry_run",message:"real work",started_at:workAt,scheduled_at:workAt,finished_at:workAt});
  for(let i=0;i<30;i++) {const at=new Date(Date.now()-(i+1)*60000).toISOString(); f.add({started_at:at,scheduled_at:at,finished_at:at});}
  const r=await status(f.env);
  assert.equal(r.enabled,true); assert.equal(r.state,"waiting"); assert.equal(r.workState,"stale");
  assert.equal(r.lastSuccessfulAttemptAt,workAt); assert.equal(r.lastAttemptAt,workAt);
  assert.equal(r.heartbeat.reason,"runner_tick_idle"); f.close();
});

test("a fresh heartbeat cannot hide a recorded work error", async () => {
  const f=fixture();
  f.add({runner_name:"receivables-vistos-invoice-sync",status:"error",error_code:"receivables_ledger_sync_failed"}); f.add({});
  const r=await status(f.env); assert.equal(r.state,"error"); assert.equal(r.heartbeat.state,"waiting");
  assert.equal(r.lastErrorCode,"receivables_ledger_sync_failed"); assert.equal(r.lastSuccessfulAttemptAt,null); f.close();
});

test("an older work failure remains an error even when its attempt has aged past the liveness threshold", async () => {
  const f=fixture(), old=new Date(Date.now()-2*3600000).toISOString();
  f.add({runner_name:"receivables-vistos-invoice-sync",status:"error",error_code:"receivables_ledger_sync_failed",
    started_at:old,scheduled_at:old,finished_at:old}); f.add({});
  const r=await status(f.env); assert.equal(r.workState,"stale"); assert.equal(r.state,"error");
  assert.equal(r.enabled,true); assert.equal(r.reason,"runner_last_work_failed");
  assert.equal(r.lastErrorCode,"receivables_ledger_sync_failed"); assert.equal(r.lastSuccessfulAttemptAt,null); f.close();
});

test("stale or malformed heartbeat evidence never becomes healthy", async () => {
  const now=new Date(), old=new Date(now.getTime()-30*60000).toISOString();
  const f=fixture(); f.add({started_at:old,scheduled_at:old,finished_at:old});
  assert.equal((await heartbeat(f.env,{now})).state,"stale");
  assert.equal((await status(f.env,{now})).enabled,null); f.close();
  for(const row of [{finished_at:null},{finished_at:"not a date"},{finished_at:new Date(Date.now()+60000).toISOString()},
    {status:"unknown"},{message:"private token"},{error_code:"private token"},{scheduled_at:null}]) {
    const f=fixture(); f.add(row);
    const h=await heartbeat(f.env); assert.equal(h.state,"unknown"); assert.equal(h.enabled,null);
    const r=await status(f.env); assert.equal(r.state,"unknown"); assert.equal(r.enabled,null);
    assert.ok(!JSON.stringify(h).includes("private token")); f.close();
  }
});

test("missing audit and failed history reads stay unknown", async () => {
  assert.equal((await heartbeat({})).reason,"runner_audit_unavailable");
  const f=fixture(); f.db.failRead=true;
  assert.equal((await heartbeat(f.env)).reason,"runner_tick_history_unavailable");
  assert.equal((await heartbeat(f.env,{now:"invalid"})).reason,"runner_clock_unavailable"); f.close();
});

test("metadata reads stay bounded and use the existing index at scale", async () => {
  const f=fixture();
  f.sqlite.exec(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<20000)
    INSERT INTO module_automation_runner_runs(id,module_key,runner_name,started_at,status,created_at)
    SELECT 'other-'||v,'other','other','2026-12-14T11:00:00.000Z','dry_run','2026-12-14T11:00:00.000Z' FROM n;`);
  f.add({}); await heartbeat(f.env);
  assert.equal(f.queries.length,1); assert.match(f.queries[0].sql,/LIMIT 1/);
  assert.match(f.plans[0],/SEARCH .* USING INDEX idx_module_automation_runner_runs_module/);
  assert.doesNotMatch(f.plans[0],/SCAN module_automation_runner_runs|TEMP B-TREE/); f.close();
});

test("the actual Worker attaches the whole heartbeat lifecycle to waitUntil", async () => {
  const f=fixture(), pending=[]; let runs=0;
  const source=readFileSync(new URL("../workers/receivables-invoice-sync-runner.js",import.meta.url),"utf8");
  const module=new SourceTextModule(source);
  const helper=exports=>new SyntheticModule(Object.keys(exports),function(){for(const [k,v]of Object.entries(exports))this.setExport(k,v);});
  await module.link(specifier=>specifier.endsWith("runner-heartbeat.js")
    ?helper({withReceivablesInvoiceHeartbeat:tick})
    :helper({runReceivablesInvoiceSyncAutomation:async()=>{runs++;return {status:"not_scheduled"};}}));
  await module.evaluate(); const handler=module.namespace.default;
  const at=options().scheduledTime;
  await handler.scheduled({scheduledTime:at,cron:"*/15 * * * *"},f.env,{waitUntil(p){pending.push(p);}});
  assert.equal(pending.length,1); await Promise.all(pending); assert.equal(runs,1);
  assert.equal((await heartbeat(f.env)).state,"waiting");
  assert.equal(f.rows()[0].scheduled_at,new Date(at).toISOString());
  assert.equal((await handler.fetch()).status,404); f.close();
});
