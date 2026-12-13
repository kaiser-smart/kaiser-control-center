import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {runJobsReadQueue} from '../functions/_lib/vistos-jobs-read-queue.js';
import {runVistosJobsPayments} from '../functions/_lib/vistos-jobs-runner.js';
import {syncVistosBatch} from '../functions/_lib/vistos-integration-store.js';
import {CAPACITY_AUDIT_INTERVAL_MS} from '../functions/_lib/vistos-jobs-capacity-guard.js';

class TestD1 {
  constructor(sizeBytes) {this.sqlite=new DatabaseSync(':memory:');this.sizeBytes=sizeBytes;this.calls=[];this.failWrites=false;}
  prepare(sql) {
    const db=this;
    const statement=(values=[])=>({
      bind(...args){return statement(args);},
      async first(){db.calls.push(sql);return db.sqlite.prepare(sql).get(...values)||null;},
      async all(){db.calls.push(sql);return {results:db.sqlite.prepare(sql).all(...values),meta:{size_after:db.sizeBytes}};},
      async run(){db.calls.push(sql);if(db.failWrites)throw Error('private storage diagnostic must not escape');return {meta:{changes:Number(db.sqlite.prepare(sql).run(...values).changes)}};}
    });
    return statement();
  }
  async batch(statements){this.sqlite.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.run());this.sqlite.exec('COMMIT');return results;}catch(error){this.sqlite.exec('ROLLBACK');throw error;}}
}
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
function fixture(t) {
  const core=new TestD1(100000000),archive=new TestD1(8100000000),audit=new TestD1(200000000);
  t.after(()=>{for(const db of [core,archive,audit])db.sqlite.close();});
  core.sqlite.exec(read('migrations/modular/core/0006_vistos_integration_controls.sql'));
  core.sqlite.exec("CREATE TABLE module_rules(id TEXT PRIMARY KEY,status TEXT NOT NULL);INSERT INTO module_rules VALUES('jobs-vistos-read','active');");
  archive.sqlite.exec('CREATE TABLE vehicle_tracking_gps_points(id TEXT PRIMARY KEY);');
  archive.sqlite.exec(read('migrations/modular/archive/0003_vistos_jobs_payments.sql'));
  audit.sqlite.exec(read('migrations/modular/audit/0005_vistos_jobs_payments_audit.sql'));
  audit.sqlite.exec(read('migrations/modular/audit/20261213_vistos_sync_run_history.sql'));
  const contract={installation:'test',revision:'fixture-v1',apiOrigin:'https://fixture.invalid',companyIds:['1'],capacityEvidence:{
    approvedAt:'2026-12-05',estimateEvidenceId:'synthetic-fixed-plan',domains:{core:{maxSizeBytes:500000000},archive:{maxSizeBytes:8000000000},audit:{maxSizeBytes:4000000000}}},
    entities:{ServiceList:{readVerified:true,orderVerified:true,fixedCompanyId:'1',verifiedFields:['Number'],numberField:'Number',idOrder:'Id asc'}}};
  core.sqlite.prepare('INSERT INTO vistos_integration_contracts VALUES(?,?,?,?,?)').run('test',contract.revision,JSON.stringify(contract),'fixture','2026-12-05');
  archive.sqlite.prepare(`INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version)
    VALUES('existing','test','ServiceList','1','1','{}','existing-fingerprint','2026-12-01T00:00:00Z','fixture-v1')`).run();
  archive.sqlite.prepare(`INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,offset,expected_count,last_source_id,status,updated_at)
    VALUES('test:ServiceList:initial_backfill','test','ServiceList','initial_backfill',1,2,'1','partial','2026-12-01T00:00:00Z')`).run();
  const env={DB_CORE:core,DB_ARCHIVE:archive,DB_AUDIT:audit,VISTOS_READ_SYNC_ENABLED:'true',VISTOS_JOBS_RUNNER_ENABLED:'true',
    VISTOS_JOBS_BULK_IMPORT_APPROVED:'true',D1_CAPACITY_BLOCK_BULK_WRITES:'true',VISTOS_STORAGE_MODE:'shared',VISTOS_INSTALLATION_ID:'test',VISTOS_API_BASE_URL:'https://fixture.invalid'};
  return {core,archive,audit,contract,env};
}
const rows=(db,table)=>db.sqlite.prepare('SELECT * FROM '+table+' ORDER BY rowid').all();
const capacityRuns=audit=>audit.sqlite.prepare("SELECT * FROM vistos_sync_runs WHERE mode='capacity_preflight' ORDER BY started_at").all();

test('persistent capacity block touches no parent, lease or source and resumes the same checkpoint on the first healthy tick',async t=>{
  const f=fixture(t),before=rows(f.archive,'vistos_sync_checkpoints'),beforeSource=rows(f.archive,'vistos_source_records'),contractBefore=JSON.stringify(f.contract);
  let clock=Date.parse('2026-12-13T04:00:00Z'),sourceCalls=0;
  const sourceOffsets=[];
  const source=async({offset,length})=>{sourceCalls++;sourceOffsets.push(offset);return {rows:[{Id:1,Number:'First'},{Id:2,Number:'Second'}].slice(offset,offset+length),filtered:2,countEvidence:{filteredReported:true}};};
  const options=()=>({clock:()=>clock,deadline:clock+80000,syncBatch:(env,args)=>syncVistosBatch(env,{...args,source,now:new Date(clock).toISOString()})});
  const first=await runJobsReadQueue(f.env,f.archive,f.contract,options());
  assert.equal(first[0].status,'blocked');assert.equal(first[0].code,'vistos_target_capacity_exceeded');
  assert.equal(first[0].auditRecorded,true);assert.equal(sourceCalls,0);
  clock+=60000;
  const repeats=await Promise.all([runJobsReadQueue(f.env,f.archive,f.contract,options()),runJobsReadQueue(f.env,f.archive,f.contract,options())]);
  assert.ok(repeats.every(result=>result[0].status==='blocked'&&!result[0].auditRecorded));
  assert.equal(capacityRuns(f.audit).length,1);
  assert.deepEqual(rows(f.archive,'vistos_sync_checkpoints'),before);
  assert.deepEqual(rows(f.archive,'vistos_source_records'),beforeSource);
  assert.equal(rows(f.archive,'vistos_sync_entity_locks').length,0);
  assert.ok(f.archive.calls.every(sql=>sql==='SELECT 1 AS capacity_probe'),'blocked ticks may only measure the archive');
  clock=Date.parse('2026-12-13T04:00:00Z')+CAPACITY_AUDIT_INTERVAL_MS+1;
  await runJobsReadQueue(f.env,f.archive,f.contract,options());
  assert.equal(capacityRuns(f.audit).length,2,'long incidents retain periodic evidence');
  f.archive.sizeBytes=1000000000;
  clock+=1000;
  // Real integrationDb routes source/checkpoints to ARCHIVE and runs to AUDIT.
  const {integrationDb}=await import('../functions/_lib/vistos-integration-store.js');
  const db=integrationDb(f.env);
  const resumed=await runJobsReadQueue(f.env,db,f.contract,options());
  assert.equal(resumed[0].status,'compared');assert.equal(sourceCalls,2);assert.deepEqual(sourceOffsets,[1,0],'resume page and preceding anchor are both read after capacity recovery');
  assert.equal(rows(f.archive,'vistos_source_records').length,2);
  assert.equal(rows(f.archive,'vistos_sync_checkpoints')[0].offset,2);
  await runJobsReadQueue(f.env,db,f.contract,options());
  assert.equal(sourceCalls,2,'already compared checkpoint must not import again');
  assert.equal(JSON.stringify(f.contract),contractBefore,'preflight cannot alter approvals or capacity limits');
  f.archive.sizeBytes=8100000000;clock+=1000;
  const blockedAgain=await runJobsReadQueue(f.env,db,f.contract,options());
  assert.equal(blockedAgain[0].status,'blocked');
  assert.equal(capacityRuns(f.audit).length,3,'a new failure after a successful run is recorded immediately');
});

test('blocked runner cannot continue through detail refresh, execution or final audit delivery',async t=>{
  const f=fixture(t);let fetches=0;const saved=globalThis.fetch;
  globalThis.fetch=async()=>{fetches++;throw Error('source must not be contacted');};t.after(()=>{globalThis.fetch=saved;});
  const result=await runVistosJobsPayments(f.env,{onlyJobs:true});
  assert.equal(result.status,'blocked');assert.equal(result.reads[0].code,'vistos_target_capacity_exceeded');
  assert.equal(fetches,0);
  assert.ok(f.archive.calls.every(sql=>sql==='SELECT 1 AS capacity_probe'),'no ARCHIVE queue, lock, detail or event query follows blocked preflight');
  assert.equal(rows(f.archive,'vistos_sync_checkpoints').length,1);
  assert.equal(rows(f.archive,'vistos_sync_entity_locks').length,0);
});

test('changed failure, missing measurement and unavailable audit remain blocked without leaking storage errors',async t=>{
  const f=fixture(t),clock=Date.parse('2026-12-13T05:00:00Z');
  const call=(env=f.env)=>runJobsReadQueue(env,f.archive,f.contract,{clock:()=>clock,deadline:clock+80000});
  await call();
  const changed=await call({...f.env,VISTOS_JOBS_BULK_IMPORT_APPROVED:'false'});
  assert.equal(changed[0].code,'d1_bulk_capacity_blocked');assert.equal(capacityRuns(f.audit).length,2);
  f.archive.sizeBytes=null;
  const missing=await call();
  assert.equal(missing[0].code,'vistos_capacity_measurement_unavailable');assert.equal(capacityRuns(f.audit).length,3);
  f.audit.failWrites=true;
  const auditFailed=await call({...f.env,VISTOS_JOBS_BULK_IMPORT_APPROVED:'false'});
  assert.equal(auditFailed[0].status,'blocked');assert.equal(auditFailed[0].auditCode,'vistos_capacity_audit_unavailable');
  assert.ok(!JSON.stringify(auditFailed).includes('private storage'));
  assert.equal(rows(f.archive,'vistos_sync_checkpoints').length,1);
});

test('latest capacity evidence uses the additive history index',async t=>{
  const f=fixture(t);
  const plan=f.audit.sqlite.prepare(`EXPLAIN QUERY PLAN SELECT mode,status,error_code,started_at FROM vistos_sync_runs
    WHERE installation=? AND entity IN ('ServiceList','ServiceListItem') ORDER BY started_at DESC,id DESC LIMIT 1`).all('test');
  assert.ok(plan.some(row=>row.detail.includes('vistos_sync_run_history')));
  assert.ok(!plan.some(row=>row.detail.includes('TEMP B-TREE')));
});
