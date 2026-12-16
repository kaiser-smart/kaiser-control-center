import {orderedVistosDetails} from '../functions/_lib/vistos-detail-prefetch.js';
import {readJobItemsSnapshot} from '../functions/_lib/vistos-job-items-snapshot.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fixtureDb} from './vistos-jobs-payments.test.mjs';
import {syncVistosBatch} from '../functions/_lib/vistos-integration-store.js';
import {runJobsReadQueue} from '../functions/_lib/vistos-jobs-read-queue.js';
import {budgetedVistosPageSize} from '../functions/_lib/vistos-read-page-budget.js';

const contract=()=>({installation:'test',revision:'history-fixture',apiOrigin:'https://fixture.invalid',companyIds:['1'],
 capacityEvidence:{approvedAt:'2026-12-13',estimateEvidenceId:'fixture',domains:Object.fromEntries(['core','archive','audit'].map(d=>[d,{maxSizeBytes:10000000}]))},
 entities:{ServiceList:{readVerified:true,orderVerified:true,detailOnImport:true,detailVerified:true,fixedCompanyId:'1',numberField:'Number',idOrder:'Id asc'}}});
function setup(){
 const db=fixtureDb(),rules=contract();
 db.sqlite.prepare('INSERT INTO vistos_integration_contracts VALUES(?,?,?,?,?)').run('test',rules.revision,JSON.stringify(rules),'fixture','2026-12-13');
 return {db,rules,env:{DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db,VISTOS_READ_SYNC_ENABLED:'true',VISTOS_INSTALLATION_ID:'test',VISTOS_API_BASE_URL:'https://fixture.invalid',VISTOS_SHARED_REQUESTS_PER_MINUTE:'60'}};
}
test('history page allowance respects the shared bucket and keeps every actual slot unreserved',async()=>{
 const {db,env}=setup(),at='2026-12-13T10:00:00Z';
 const put=db.sqlite.prepare('INSERT OR REPLACE INTO vistos_request_budget VALUES(?,?,?)');
 put.run('https://fixture.invalid',at.slice(0,16),55);
 assert.equal(await budgetedVistosPageSize(env,{requested:20,detailOnImport:true,now:at}),4);
 assert.equal(await budgetedVistosPageSize(env,{requested:20,detailOnImport:true,reserveRequests:1,now:at}),3);
 assert.equal(db.sqlite.prepare('SELECT requests FROM vistos_request_budget').get().requests,55,'advice cannot spend or grant slots');
 put.run('https://fixture.invalid',at.slice(0,16),59);
 await assert.rejects(budgetedVistosPageSize(env,{requested:20,detailOnImport:true,now:at}),e=>e.code==='vistos_request_budget_exhausted');
 assert.equal(await budgetedVistosPageSize(env,{requested:20,detailOnImport:true,now:'2026-12-13T10:01:00Z'}),20);
 await assert.rejects(budgetedVistosPageSize({...env,DB_CORE:null},{requested:20,detailOnImport:true,now:at}),e=>e.code==='vistos_budget_storage_missing');
 db.sqlite.close();
});
test('a short history page commits before exhaustion and resumes exactly once from its saved cursor',async()=>{
 const {db,env}=setup(),bucket=new Date().toISOString().slice(0,16);
 db.sqlite.prepare('INSERT INTO vistos_request_budget VALUES(?,?,55)').run('https://fixture.invalid',bucket);
 let sourceCalls=0,detailCalls=0;const offsets=[];
 const spend=()=>{const r=db.sqlite.prepare('UPDATE vistos_request_budget SET requests=requests+1 WHERE requests<60').run();assert.equal(Number(r.changes),1);};
 const source=async({offset,length})=>{spend();sourceCalls++;offsets.push(offset);return {rows:Array.from({length:Math.min(length,7-offset)},(_,i)=>({Id:offset+i+1})),filtered:7,countEvidence:{filteredReported:true}};};
 const detailSource=async id=>{spend();detailCalls++;return {Id:Number(id),Number:'H-'+id,Modified:'2026-12-01T10:00:00'};};
 const args={installation:'test',entity:'ServiceList',source,detailSource};
 const first=await syncVistosBatch(env,args);assert.equal(first.offset,4);assert.equal(first.status,'partial');assert.equal(detailCalls,4);
 await assert.rejects(syncVistosBatch(env,args),e=>e.code==='vistos_request_budget_exhausted');
 assert.equal(sourceCalls,1);assert.equal(db.sqlite.prepare('SELECT offset FROM vistos_sync_checkpoints').get().offset,4);
 db.sqlite.prepare('UPDATE vistos_request_budget SET requests=0').run();
 const last=await syncVistosBatch(env,args);assert.equal(last.offset,7);assert.equal(last.status,'compared');
 assert.deepEqual(offsets,[0,4,3]);assert.equal(detailCalls,7);
 assert.deepEqual(db.sqlite.prepare('SELECT source_id FROM vistos_source_records ORDER BY CAST(source_id AS INTEGER)').all().map(r=>r.source_id),['1','2','3','4','5','6','7']);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_seen').get().n,7);
 await syncVistosBatch(env,args);assert.equal(detailCalls,7);assert.equal(sourceCalls,3);
 db.sqlite.close();
});
test('a crash at the history checkpoint rolls back rows and seen IDs; retry neither skips nor duplicates',async()=>{
 const {db,env}=setup();delete env.VISTOS_SHARED_REQUESTS_PER_MINUTE;
 const offsets=[],args={installation:'test',entity:'ServiceList',
 source:async({offset})=>{offsets.push(offset);return {rows:[{Id:1},{Id:2}],filtered:2,countEvidence:{filteredReported:true}};},
 detailSource:async id=>({Id:Number(id),Number:'H-'+id})};
 db.failBatch=true;await assert.rejects(syncVistosBatch(env,args));
 for(const table of ['vistos_source_records','vistos_sync_seen','vistos_evidence_events'])assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM '+table).get().n,0);
 assert.equal(db.sqlite.prepare('SELECT offset FROM vistos_sync_checkpoints').get().offset,0);
 await syncVistosBatch(env,args);await syncVistosBatch(env,args);
 assert.deepEqual(offsets,[0,0]);assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,2);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_seen').get().n,2);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_integration_events').get().n,2);
 db.sqlite.close();
});
test('unfinished history defers only stale historical refresh; current, changed and unfinished parents still run',async()=>{
 const {db,env,rules}=setup();rules.entities.ServiceListItem={readVerified:true,parentFilterVerified:true};
 const add=db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,number,fields_json,fingerprint,received_at,mapping_version,planned_start,planned_end) VALUES(?,'test','ServiceList',?,'1','JOB','{}',?,'2026-12-01T00:00:00Z','test',?,?)");
 for(const [id,from,to]of [[1,'2020-01-01','2020-01-01'],[2,'2026-12-12','2026-12-14'],[3,'2020-01-01','2020-01-01'],[4,'2020-01-01','2020-01-01']])add.run('r'+id,String(id),'fp'+id,from,to);
 const cp=db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,last_success_at,comparison_json,updated_at) VALUES(?,'test',?,?,?,?,?,'2026-12-01T00:00:00Z')");
 cp.run('history','ServiceList','initial_backfill','partial',null,null);
 for(const id of [1,2,3])cp.run('p'+id,'ServiceListItem','parent:'+id,'compared','2026-12-01T00:00:00Z',JSON.stringify({parentFingerprint:id===3?'changed':'fp'+id}));
 const collect=async()=>{const calls=[];const at=Date.parse('2026-12-13T12:00:00Z');await runJobsReadQueue(env,db,rules,{clock:()=>at,deadline:at+80000,syncBatch:async(_env,args)=>{calls.push(args.mode);return {status:'compared'};}});return calls;};
 const pending=await collect();assert.ok(!pending.includes('parent:1'));for(const id of [2,3,4])assert.ok(pending.includes('parent:'+id));
 db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET status='compared' WHERE id='history'").run();
 assert.ok((await collect()).includes('parent:1'),'existing full refresh policy resumes once history is compared');
 db.sqlite.close();
});

function itemsFixture(){
 const db=fixtureDb(),scope={db,installation:'test',companies:['1']},job={source_id:'10',fingerprint:'parent-fp'};
 const add=db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,parent_id,number,fields_json,fingerprint,received_at,mapping_version) VALUES(?,'test','ServiceListItem',?,?,?,'ITEM','{}','fp','2026-12-13T00:00:00Z','test')");
 for(const id of [1,2,3])add.run('i'+id,String(id),'1','10');
 add.run('foreign','4','2','10');add.run('other-parent','5','1','11');
 db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,generation,offset,expected_count,comparison_json,updated_at) VALUES('coverage','test','ServiceListItem','parent:10','compared',2,2,2,?,'2026-12-13T00:00:00Z')").run(JSON.stringify({parentFingerprint:'parent-fp'}));
 for(const id of ['2','3'])db.sqlite.prepare("INSERT INTO vistos_sync_seen VALUES('coverage',2,?,'fp')").run(id);
 db.sqlite.prepare("INSERT INTO vistos_sync_seen VALUES('coverage',1,'1','fp')").run();
 return {db,scope,job};
}
test('completed item comparison excludes retained old rows from totals and pagination without deleting evidence',async()=>{
 const {db,scope,job}=itemsFixture();
 const first=await readJobItemsSnapshot(scope,job,{page:1,pageSize:1}),second=await readJobItemsSnapshot(scope,job,{page:2,pageSize:1});
 assert.deepEqual(first.items.map(r=>r.source_id),['2']);assert.deepEqual(second.items.map(r=>r.source_id),['3']);
 assert.equal(first.total,2);assert.equal(first.partial,false);assert.equal(first.retainedOutsideComparison,1);
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_source_records WHERE parent_id='10' AND company_id='1'").get().n,3);
 db.sqlite.close();
});
test('unfinished, changed and incomplete proof keep available item rows visibly partial',async()=>{
 for(const mode of ['partial','changed-parent','missing-proof']){
  const {db,scope,job}=itemsFixture();
  if(mode==='partial')db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET status='partial',generation=3,offset=0,expected_count=NULL").run();
  if(mode==='changed-parent')job.fingerprint='new-parent-fp';
  if(mode==='missing-proof')db.sqlite.prepare("DELETE FROM vistos_sync_seen WHERE generation=2 AND source_id='3'").run();
  const result=await readJobItemsSnapshot(scope,job);
  assert.equal(result.total,3);assert.equal(result.items.length,3);assert.equal(result.partial,true);assert.equal(result.retainedOutsideComparison,0);
  assert.ok(result.items.every(r=>r.company_id==='1'&&r.parent_id==='10'));
  db.sqlite.close();
 }
});
test('a completed empty source comparison returns zero active items and explains all retained evidence',async()=>{
 const {db,scope,job}=itemsFixture();
 db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET generation=3,offset=0,expected_count=0").run();
 const result=await readJobItemsSnapshot(scope,job);
 assert.equal(result.total,0);assert.equal(result.items.length,0);assert.equal(result.partial,false);assert.equal(result.retainedOutsideComparison,3);
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_source_records WHERE parent_id='10' AND company_id='1'").get().n,3);
 db.sqlite.close();
});
test('a compared item moved outside the authorized parent is never disclosed and cannot be called complete',async()=>{
 const {db,scope,job}=itemsFixture();
 db.sqlite.prepare("UPDATE vistos_source_records SET parent_id='11' WHERE source_id='3'").run();
 const result=await readJobItemsSnapshot(scope,job);
 assert.deepEqual(result.items.map(r=>r.source_id),['2']);assert.equal(result.total,1);assert.equal(result.partial,true);
 db.sqlite.close();
});

test('equal source counts cannot hide an offset shift across a historical interruption',async()=>{
 const {db,env}=setup();delete env.VISTOS_SHARED_REQUESTS_PER_MINUTE;let ids=[1,2,3,4];const offsets=[];
 const args={installation:'test',entity:'ServiceList',pageSize:2,source:async({offset,length})=>{offsets.push(offset);return {rows:ids.slice(offset,offset+length).map(Id=>({Id})),filtered:ids.length,countEvidence:{filteredReported:true}};},detailSource:async id=>({Id:Number(id),Number:'H-'+id})};
 await syncVistosBatch(env,args);ids=[2,3,4,5];
 await assert.rejects(syncVistosBatch(env,args),e=>e.code==='vistos_page_count_changed');
 assert.equal(db.sqlite.prepare('SELECT offset FROM vistos_sync_checkpoints').get().offset,2);
 assert.deepEqual(db.sqlite.prepare('SELECT source_id FROM vistos_source_records ORDER BY source_id').all().map(r=>r.source_id),['1','2']);
 await syncVistosBatch(env,args);await syncVistosBatch(env,args);
 const cp=db.sqlite.prepare('SELECT * FROM vistos_sync_checkpoints').get();assert.equal(cp.status,'compared');assert.equal(cp.generation,2);assert.equal(cp.offset,4);
 assert.deepEqual(db.sqlite.prepare('SELECT source_id FROM vistos_sync_seen WHERE checkpoint_id=? AND generation=? ORDER BY source_id').all(cp.id,cp.generation).map(r=>r.source_id),['2','3','4','5']);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,5,'previously observed ID remains historical evidence, without duplicate identities');
 db.sqlite.close();
});

test('detail prefetch preserves source order, clamps concurrency to two and keeps all reads bounded',async()=>{
 let active=0,peak=0;const actual=[];
 for await(const entry of orderedVistosDetails([1,2,3,4,5],async id=>{active++;peak=Math.max(peak,active);await new Promise(setImmediate);active--;return 'detail-'+id;},{concurrency:99}))actual.push(entry);
 assert.deepEqual(actual,[1,2,3,4,5].map(row=>({row,detail:'detail-'+row})));assert.equal(peak,2);assert.equal(active,0);
});
test('a failed prefetched detail stops dispatch and drains all started reads before returning',async()=>{
 let active=0;const started=[],failure=Object.assign(Error('limited'),{code:'vistos_request_budget_exhausted'});
 const run=async()=>{for await(const _entry of orderedVistosDetails([1,2,3,4],async id=>{started.push(id);active++;try{if(id===2)throw failure;await new Promise(setImmediate);return id;}finally{active--;}},{concurrency:2})){}};
 await assert.rejects(run(),error=>error===failure);assert.deepEqual(started,[1,2]);assert.equal(active,0);
});
test('consumer validation failure drains prefetched work and starts no third request',async()=>{
 let active=0;const started=[];
 await assert.rejects(async()=>{for await(const _entry of orderedVistosDetails([1,2,3,4],async id=>{started.push(id);active++;await new Promise(setImmediate);active--;return id;},{concurrency:2}))throw Error('invalid-detail');},/invalid-detail/);
 assert.equal(active,0);assert.deepEqual(started,[1,2]);
});
test('only the scoped automatic jobs run overlaps two details; budget, atomicity and saved progress remain unchanged',async()=>{
 for(const parallel of [false,true]){
  const {db,env}=setup();if(parallel)env.vistosJobReadSessions=new Map();
  const bucket=new Date().toISOString().slice(0,16);db.sqlite.prepare('INSERT INTO vistos_request_budget VALUES(?,?,55)').run('https://fixture.invalid',bucket);
  let active=0,peak=0,requests=0;
  const spend=()=>{requests++;assert.equal(Number(db.sqlite.prepare('UPDATE vistos_request_budget SET requests=requests+1 WHERE requests<60').run().changes),1);};
  const source=async({offset,length})=>{spend();return {rows:Array.from({length:Math.min(length,8-offset)},(_,i)=>({Id:offset+i+1})),filtered:8,countEvidence:{filteredReported:true}};};
  const detailSource=async id=>{spend();active++;peak=Math.max(peak,active);await new Promise(setImmediate);active--;return {Id:Number(id),Number:'H-'+id};};
  const first=await syncVistosBatch(env,{installation:'test',entity:'ServiceList',source,detailSource});
  assert.equal(first.offset,4);assert.equal(first.status,'partial');assert.equal(requests,5);assert.equal(peak,parallel?2:1);assert.equal(active,0);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,4);assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_seen').get().n,4);
  db.sqlite.close();
 }
});
test('the whole list page is validated before any prefetched detail can leave the verified parent scope',async()=>{
 const {db,env}=setup();env.vistosJobReadSessions=new Map();let calls=0;
 await assert.rejects(syncVistosBatch(env,{installation:'test',entity:'ServiceList',source:async()=>({rows:[{Id:2},{Id:1}],filtered:2,countEvidence:{filteredReported:true}}),detailSource:async id=>{calls++;return {Id:Number(id)};}}),e=>e.code==='vistos_page_order_unstable');
 assert.equal(calls,0);assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,0);db.sqlite.close();
});
test('invalid prefetched identity leaves no rows or checkpoint advance and releases the lease after draining',async()=>{
 const {db,env}=setup();env.vistosJobReadSessions=new Map();let active=0;
 await assert.rejects(syncVistosBatch(env,{installation:'test',entity:'ServiceList',source:async()=>({rows:[{Id:1},{Id:2},{Id:3}],filtered:3,countEvidence:{filteredReported:true}}),detailSource:async id=>{active++;await new Promise(setImmediate);active--;return {Id:id==='1'?999:Number(id),Number:'H-'+id};}}),e=>e.code==='vistos_detail_identity_mismatch');
 assert.equal(active,0);assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,0);assert.equal(db.sqlite.prepare('SELECT offset FROM vistos_sync_checkpoints').get().offset,0);assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);db.sqlite.close();
});

function fairQueueFixture(t,{parents=0,history='partial',refresh='partial'}={}) {
 const f=setup();t.after(()=>f.db.sqlite.close());
 Object.assign(f.rules.entities.ServiceList,{priorityFilterVerified:true,recentRefreshVerified:true,recentRefreshFrom:'2026-12-12T00:00:00'});
 f.rules.entities.ServiceListItem={readVerified:true,parentFilterVerified:true};
 f.db.sqlite.prepare('UPDATE vistos_integration_contracts SET contract_json=?').run(JSON.stringify(f.rules));
 const checkpoint=f.db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,offset,expected_count,updated_at,last_success_at) VALUES(?,'test','ServiceList',?,?,0,100,'2026-12-13T12:00:00Z',?)");
 if(history)checkpoint.run('test:ServiceList:initial_backfill','initial_backfill',history,null);
 checkpoint.run('test:ServiceList:recent_refresh','recent_refresh',refresh,'2026-12-13T12:00:00Z');
 f.add=(id,company='1',installation='test')=>f.db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,number,fields_json,fingerprint,received_at,mapping_version) VALUES(?,?,'ServiceList',?,?,'JOB','{}',?,'2026-12-01T00:00:00Z','test')").run(installation+':'+id,installation,String(id),company,'fp'+id);
 for(let id=1;id<=parents;id++)f.add(id);
 f.options=(syncBatch,extra={})=>{const at=Date.parse('2026-12-13T12:01:00Z');return {clock:()=>at,deadline:at+80000,syncBatch,...extra};};
 return f;
}
test('a partial recent refresh shares the existing twelve slots with items and one history page',async t=>{
 const f=fairQueueFixture(t,{parents:20}),calls=[];
 // Foreign parents must not enter the item queue or its bounded admission count.
 for(let id=100;id<190;id++)f.add(id,'2');
 f.add(999,'1','other');
 const result=await runJobsReadQueue(f.env,f.db,f.rules,f.options(async(_env,args)=>{calls.push(args);return {status:'partial'};},{maxBatches:100}));
 assert.equal(result.length,12);assert.equal(calls[0].mode,'recent_refresh');assert.equal(calls.at(-1).mode,'initial_backfill');
 assert.equal(calls.filter(c=>c.entity==='ServiceListItem').length,10);
 assert.ok(calls.slice(1,-1).every(c=>c.entity==='ServiceListItem'&&Number(c.mode.split(':')[1])<=20));
 assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);
});
test('history keeps a conservative full recent-page reserve near the item backlog threshold',async t=>{
 const f=fairQueueFixture(t,{parents:60}),calls=[];
 await runJobsReadQueue(f.env,f.db,f.rules,f.options(async(_env,args)=>{
  calls.push(args.mode);if(args.mode==='recent_refresh')for(let id=61;id<=80;id++)f.add(id);return {status:'partial'};
 }));
 assert.equal(calls[0],'recent_refresh');assert.equal(calls.length,12);assert.ok(!calls.includes('initial_backfill'));
});
test('an existing eighty-parent backlog runs items without adding either header stream',async t=>{
 const f=fairQueueFixture(t,{parents:80}),calls=[];
 await runJobsReadQueue(f.env,f.db,f.rules,f.options(async(_env,args)=>{calls.push(args);return {status:'partial'};}));
 assert.equal(calls.length,12);assert.ok(calls.every(c=>c.entity==='ServiceListItem'));
});
test('budget, writer, capacity and joined item stops cannot spend the reserved history slot',async t=>{
 for(const result of [
  {code:'vistos_request_budget_exhausted'}, {code:'writer_deadline_exceeded'},
  {code:'vistos_target_capacity_exceeded'}, {code:'d1_bulk_capacity_blocked'}, {joined:true}
 ])await t.test(result.code||'joined',async st=>{
  const f=fairQueueFixture(st,{parents:1}),calls=[];let session;
  await runJobsReadQueue(f.env,f.db,f.rules,f.options(async(env,args)=>{
   session=env.vistosJobReadSessions;session.set('fixture',true);calls.push(args.mode);
   if(args.entity==='ServiceListItem')return result;return {status:'partial'};
  }));
  assert.deepEqual(calls,['recent_refresh','parent:1']);assert.equal(session.size,0);
  assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);
 });
});
test('a deadline reached during item work cannot start the reserved history page',async t=>{
 const f=fairQueueFixture(t,{parents:1}),calls=[];let at=Date.parse('2026-12-13T12:01:00Z');const deadline=at+80000;
 await runJobsReadQueue(f.env,f.db,f.rules,{deadline,clock:()=>at,syncBatch:async(_env,args)=>{
  calls.push(args.mode);if(args.entity==='ServiceListItem')at=deadline-10000;return {status:'partial'};
 }});
 assert.deepEqual(calls,['recent_refresh','parent:1']);
});
test('small batch limits and missing or completed history keep current items first',async t=>{
 for(const config of [{maxBatches:1},{maxBatches:2},{history:null},{history:'compared'}])await t.test(JSON.stringify(config),async st=>{
  const f=fairQueueFixture(st,{parents:3,...config}),calls=[];
  await runJobsReadQueue(f.env,f.db,f.rules,f.options(async(_env,args)=>{calls.push(args.mode);return {status:'partial'};},config));
  assert.equal(calls[0],'recent_refresh');assert.ok(!calls.includes('initial_backfill'));
  if(config.maxBatches)assert.equal(calls.length,config.maxBatches);
  else assert.equal(calls.length,4);
 });
});
test('history advances through a real recent count-change restart without relaxing checkpoint or window validation',async t=>{
 const f=fairQueueFixture(t);
 const base=Date.now(),modified=new Date(base).toISOString().slice(0,19);
 f.rules.entities.ServiceList.recentRefreshFrom=new Date(base-2*86400000).toISOString().slice(0,19);
 f.db.sqlite.prepare('UPDATE vistos_integration_contracts SET contract_json=?').run(JSON.stringify(f.rules));
 let tick=0;const batches=[];
 const run=()=>runJobsReadQueue(f.env,f.db,f.rules,{clock:()=>base+tick*60000,deadline:base+tick*60000+80000,syncBatch:async(env,args)=>{
  batches.push(args.mode);
  if(args.entity==='ServiceListItem'){
   const id=args.mode.slice('parent:'.length),row=f.db.sqlite.prepare("SELECT fingerprint FROM vistos_source_records WHERE installation='test' AND entity='ServiceList' AND source_id=?").get(id);
   f.db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,comparison_json,updated_at,last_success_at) VALUES(?,'test','ServiceListItem',?,'compared',?,?,?) ON CONFLICT(id) DO UPDATE SET status='compared',comparison_json=excluded.comparison_json,updated_at=excluded.updated_at,last_success_at=excluded.last_success_at").run('test:ServiceListItem:'+args.mode,args.mode,JSON.stringify({parentFingerprint:row.fingerprint}),new Date(base).toISOString(),new Date(base).toISOString());
   return {status:'compared'};
  }
  const recent=args.mode==='recent_refresh',count=recent?(tick===0?3:4):100;
  return syncVistosBatch(env,{...args,pageSize:1,now:new Date(base+tick*60000).toISOString(),
   source:async({offset,length})=>({rows:Array.from({length:Math.min(length,count-offset)},(_,i)=>({Id:(recent?1001:1)+offset+i})),filtered:count,countEvidence:{filteredReported:true}}),
   detailSource:async id=>({Id:Number(id),Number:'JOB-'+id,Modified:modified})});
 }});
 // The fresh recent fixture has no expected count yet.
 f.db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET expected_count=NULL WHERE mode='recent_refresh'").run();
 const first=await run(),window=f.db.sqlite.prepare("SELECT window_from,window_to FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(first[0].status,'partial');tick++;
 const second=await run();assert.equal(second[0].code,'vistos_page_count_changed');
 let recent=f.db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(recent.offset,1);assert.equal(recent.confirmed_through,null);tick++;
 await run();recent=f.db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(recent.generation,2);assert.equal(recent.offset,1);assert.equal(recent.confirmed_through,null);
 assert.deepEqual({window_from:recent.window_from,window_to:recent.window_to},{...window});
 const history=f.db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='initial_backfill'").get();
 assert.equal(history.generation,1);assert.equal(history.offset,3);assert.equal(history.status,'partial');
 assert.equal(f.db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_sync_seen WHERE checkpoint_id=? AND generation=1").get(history.id).n,3);
 assert.equal(batches.filter(m=>m==='initial_backfill').length,3);
 assert.equal(f.db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_sync_runs WHERE error_code='vistos_page_count_changed'").get().n,1);
 assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);
});
