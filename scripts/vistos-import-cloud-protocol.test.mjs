import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {webcrypto} from 'node:crypto';
import worker,{runCloudProtocol,TEST_SCOPE} from './cloud/vistos-import-d1-worker.mjs';
import {runIsolatedVistosProtocolSuite} from './lib/vistos-import-cloud-protocol.mjs';
globalThis.crypto ||= webcrypto;
function fixture(t) {
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 sqlite.exec(readFileSync(new URL('./fixtures/vistos-import-page-store.sql',import.meta.url),'utf8'));
 sqlite.exec("CREATE TABLE isolated_protocol_control(id TEXT PRIMARY KEY,scope TEXT NOT NULL,status TEXT NOT NULL,started_at TEXT,finished_at TEXT,report_json TEXT);");
 const native={batchCalls:0,prepare(sql){
  const stmt=(values=[])=>({sql,values,bind(...v){return stmt(v);},
   async all(){const rows=sqlite.prepare(sql).all(...values);return {results:rows,meta:{rows_read:rows.length,rows_written:0,duration:0}};},
   async run(){const r=sqlite.prepare(sql).run(...values);return {meta:{changes:Number(r.changes),rows_read:0,rows_written:Number(r.changes),duration:0}};}
  });return stmt();
 },async batch(statements){
  native.batchCalls++;sqlite.exec('BEGIN');try{const out=statements.map(s=>({meta:{changes:Number(sqlite.prepare(s.sql).run(...s.values).changes)}}));sqlite.exec('COMMIT');return out;}
  catch(e){sqlite.exec('ROLLBACK');throw e;}
 },getBookmark(){return 'synthetic-only-bookmark';}};
 return{sqlite,native};
}
test('the portable cloud suite passes all 21 cases on the same SQL reference in CI',async t=>{
 const {native}=fixture(t),r=await runIsolatedVistosProtocolSuite({sessionFactory:()=>native});
 assert.equal(r.backend,'sqlite-ci');assert.equal(r.failed,0,JSON.stringify(r.cases.filter(c=>!c.ok)));
 assert.equal(r.passed,21);assert.equal(r.productionVerified,false);assert.equal(r.metrics.maxParams<=100,true);
});
test('isolated Worker requires the exact test scope before touching a binding',async()=>{
 await assert.rejects(runCloudProtocol({TEST_SCOPE:'wrong',RUN_ID:'kai-31-test'}),/isolated_scope_required/);
 const response=await worker.fetch();assert.equal(response.status,404);
});
test('isolated cron claims the control row once and later ticks cannot replay the suite',async t=>{
 const {sqlite,native}=fixture(t),id='kai-31-ci';
 sqlite.prepare("INSERT INTO isolated_protocol_control(id,scope,status) VALUES(?,?,'armed')").run(id,TEST_SCOPE);
 const env={TEST_SCOPE,RUN_ID:id,SYNTHETIC_D1:{withSession(mode){assert.equal(mode,'first-primary');return native;}}};
 // The controller needs a statement first() method in addition to the portable suite all().
 const prepare=native.prepare;
 native.prepare=sql=>{const build=(values=[])=>({sql,values,bind(...v){return build(v);},
  all:()=>prepare(sql).bind(...values).all(),run:()=>prepare(sql).bind(...values).run(),
  async first(){return (await this.all()).results[0]||null;}
 });return build();};
 await runCloudProtocol(env);
 const row=sqlite.prepare('SELECT * FROM isolated_protocol_control WHERE id=?').get(id);
 assert.equal(row.status,'complete');assert.equal(JSON.parse(row.report_json).passed,21);
 const before=native.batchCalls;await runCloudProtocol(env);
 assert.equal(native.batchCalls,before);
});
