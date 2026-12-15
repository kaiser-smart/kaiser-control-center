import { fingerprint } from '../../functions/_lib/vistos-values.js';
import { planVistosImportPage, vistosImportIdentity } from '../../functions/_lib/vistos-import-plan.js';
import { claimIsolatedImportLease, commitIsolatedVistosImportPage } from './vistos-import-page-store.mjs';

// Synthetic fixtures only. Caller provides a verified, disposable database and
// a fresh first-primary session factory, never an application environment.
export function wrappedProtocolSession(native,metrics) {
 const db={fault:{},sqlCalls:[],batchCalls:0};
 const observe=r=>{const m=r?.meta||{};metrics.results++;metrics.rowsRead+=Number(m.rows_read||0);metrics.rowsWritten+=Number(m.rows_written||0);metrics.sqlMs+=Number(m.duration||0);if(m.served_by_primary===true)metrics.primaryResults++;};
 db.prepare=sql=>{
  const statement=(values=[])=>({sql,values,bind(...v){return statement(v);},
   async all(){if(db.fault.failReads){db.fault.failReads--;throw Error('synthetic_read_loss');}
    db.sqlCalls.push({sql,values});metrics.maxParams=Math.max(metrics.maxParams,values.length);
    const r=await native.prepare(sql).bind(...values).all();observe(r);return r;},
   async first(){return (await this.all()).results?.[0]||null;},
   async run(){db.sqlCalls.push({sql,values});metrics.maxParams=Math.max(metrics.maxParams,values.length);
    const r=await native.prepare(sql).bind(...values).run();observe(r);return r;}
  });return statement();
 };
 db.batch=async statements=>{
  db.batchCalls++;metrics.batchCalls++;if(db.fault.beforeBatch)await db.fault.beforeBatch();
  const nativeStatements=statements.map(s=>{db.sqlCalls.push({sql:s.sql,values:s.values});metrics.maxParams=Math.max(metrics.maxParams,s.values.length);return native.prepare(s.sql).bind(...s.values);});
  if(db.fault.failAfter)nativeStatements.splice(db.fault.failAfter,0,native.prepare('INSERT INTO prototype_import_pages(page_id) VALUES(NULL)'));
  if(db.fault.expireAtEnd)nativeStatements.splice(nativeStatements.length-2,0,native.prepare("UPDATE prototype_import_batches SET lease_until='2000-01-01T00:00:00.000Z'"));
  metrics.maxBatchStatements=Math.max(metrics.maxBatchStatements,nativeStatements.length);
  const out=await native.batch(nativeStatements);for(const r of out)observe(r);
  if(db.fault.failReadback){db.fault.failReads=1;db.fault.failReadback=false;}
  if(db.fault.lostReply){db.fault.lostReply=false;throw Error('synthetic_lost_commit_reply');}
  return out;
 };
 db.bookmarkPresent=()=>Boolean(native.getBookmark?.());
 return db;
}
export async function runIsolatedVistosProtocolSuite({sessionFactory,backend='sqlite-ci'}={}) {
 const startedAt=new Date().toISOString(),metrics={results:0,rowsRead:0,rowsWritten:0,sqlMs:0,primaryResults:0,batchCalls:0,maxParams:0,maxBatchStatements:0};
 const cases=[];let sessionBookmarks=0;
 const session=()=>wrappedProtocolSession(sessionFactory(),metrics);
 const equal=(a,b)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Object.assign(Error('assertion_failed'),{code:'assertion_failed'});};
 const check=value=>equal(Boolean(value),true);
 const rejected=async(fn,code)=>{let result;try{await fn();}catch(e){result=e.code;}equal(result,code);};
 const installation='synthetic-installation',entity='Payment';
 const contract={verified:true,entity,revision:'synthetic-v1',fields:[
  {key:'Id',headers:['Id'],type:'id',role:'id'},
  {key:'Modified',headers:['Modified'],type:'datetime',role:'modified'},
  {key:'Amount',headers:['Amount'],type:'decimal',role:'amount',currencyKey:'Currency'},
  {key:'Currency',headers:['Currency'],type:'currency',allowedValues:['CZK']},
  {key:'Note',headers:['Note'],type:'text'}
 ]};
 const input=(ids=['101','102'],modified='2024-01-03T10:00:00Z',amount='12.30')=>({entity,columns:['Id','Modified','Amount','Currency','Note'],rows:ids.map(id=>[id,modified,amount,'CZK','SYNTHETIC_ONLY'])});
 const manifest={fileSha256:'a'.repeat(64),scopeRevision:'synthetic-scope',pageIndex:0,rowOffset:0};
 const key=id=>vistosImportIdentity(installation,entity,id);
 const count=async(db,table)=>(await db.prepare('SELECT COUNT(*) n FROM '+table).first()).n;
 const record=(db,id)=>db.prepare('SELECT * FROM prototype_import_records WHERE identity=?').bind(key(id)).first();
 const checkpoint=(db,id)=>db.prepare('SELECT next_page,row_offset,fence FROM prototype_import_batches WHERE batch_id=?').bind(id).first();
 const page=async(db,{payload=input(),position=manifest,owner='owner-a',observations}={})=>{
  const observed=observations||await Promise.all(payload.rows.map(async row=>{
   const r=await record(db,row[0]);return{installation,entity,sourceId:row[0],scopeAndRelationsVerified:true,exists:!!r,...(r?{record:{
    revision:r.revision,contentHash:r.content_hash,schemaHash:r.schema_hash,fieldSetHash:r.field_set_hash,sourceModified:r.source_modified,tombstone:!!r.tombstone
   }}:{})};
  }));
  const plan=await planVistosImportPage({payload,contract,installation,manifest:position,observations:observed});check(plan.ok);
  await db.prepare('INSERT OR IGNORE INTO prototype_import_batches(batch_id,installation,entity,next_page,row_offset) VALUES(?,?,?,?,?)').bind(plan.batchId,installation,entity,position.pageIndex,position.rowOffset).run();
  const lease=await claimIsolatedImportLease(db,{batchId:plan.batchId,installation,entity,owner});check(lease);
  return{plan,installation,entity,pageIndex:position.pageIndex,rowOffset:position.rowOffset,owner,fence:lease.fence};
 };
 const run=async(name,fn)=>{
  const db=session(),at=Date.now();
  try {
   // These four tables must exist only in the independently verified test DB.
   await db.batch(['seen','pages','records','batches'].map(n=>db.prepare('DELETE FROM prototype_import_'+n)));
   await fn(db);
   if(db.bookmarkPresent())sessionBookmarks++;
   cases.push({name,ok:true,elapsedMs:Date.now()-at});
  }catch(e){cases.push({name,ok:false,code:/^[a-z0-9_]+$/.test(e.code||'')?e.code:'isolated_probe_failed',elapsedMs:Date.now()-at});}
 };
 const empty=async db=>{for(const t of ['records','seen','pages'])equal(await count(db,'prototype_import_'+t),0);};
 await run('canonical_commit_and_checkpoint',async db=>{
  const ctx=await page(db,{payload:input(undefined,undefined,'9007199254740991.123456789')});
  const r=await commitIsolatedVistosImportPage(db,ctx);equal(r.status,'committed');
  equal((await checkpoint(db,ctx.plan.batchId)).row_offset,2);
  equal(await count(db,'prototype_import_records'),2);equal(await count(db,'prototype_import_seen'),2);
  equal(JSON.parse((await record(db,'101')).fields_json).Amount,'9007199254740991.123456789');
  check(!JSON.stringify(r).includes('SYNTHETIC_ONLY'));
 });
 for(let n=1;n<=7;n++)await run('rollback_after_statement_'+n,async db=>{
  const ctx=await page(db);db.fault.failAfter=n;
  await rejected(()=>commitIsolatedVistosImportPage(db,ctx),'vistos_import_page_replan_required');
  db.fault={};await empty(db);equal((await checkpoint(db,ctx.plan.batchId)).row_offset,0);
 });
 await run('concurrent_api_change_rolls_back_earlier_row',async db=>{
  const seed=await page(db);await commitIsolatedVistosImportPage(db,seed);const before=await record(db,'101');
  const ctx=await page(db,{payload:input(undefined,'2024-01-04T10:00:00Z'),position:{...manifest,fileSha256:'b'.repeat(64)}});
  db.fault.beforeBatch=async()=>{db.fault.beforeBatch=null;await db.prepare("UPDATE prototype_import_records SET revision='api-newer' WHERE identity=?").bind(key('102')).run();};
  await rejected(()=>commitIsolatedVistosImportPage(db,ctx),'vistos_import_page_replan_required');
  equal(await record(db,'101'),before);equal((await record(db,'102')).revision,'api-newer');
  equal((await checkpoint(db,ctx.plan.batchId)).row_offset,0);
 });
 await run('concurrent_insert_preserved',async db=>{
  const ctx=await page(db),r=ctx.plan.records[1];
  db.fault.beforeBatch=async()=>{db.fault.beforeBatch=null;await db.prepare('INSERT INTO prototype_import_records VALUES(?,?,?,?,?,?,0,?)').bind(key('102'),'api-insert',r.contentHash,r.schemaHash,r.fieldSetHash,r.sourceModified,JSON.stringify(r.fields)).run();};
  await rejected(()=>commitIsolatedVistosImportPage(db,ctx),'vistos_import_page_replan_required');
  equal(await count(db,'prototype_import_records'),1);equal(await count(db,'prototype_import_seen'),0);
 });
 await run('lease_takeover_fences_old_owner',async db=>{
  const ctx=await page(db);
  equal(await claimIsolatedImportLease(db,{batchId:ctx.plan.batchId,installation,entity,owner:'owner-b'}),null);
  await db.prepare("UPDATE prototype_import_batches SET lease_until='2000-01-01T00:00:00.000Z'").run();
  const lease=await claimIsolatedImportLease(db,{batchId:ctx.plan.batchId,installation,entity,owner:'owner-b'});equal(lease.fence,2);
  await rejected(()=>commitIsolatedVistosImportPage(db,ctx),'vistos_import_page_replan_required');await empty(db);
  equal((await commitIsolatedVistosImportPage(db,{...ctx,owner:'owner-b',fence:lease.fence})).status,'committed');
 });
 await run('expiry_guard_at_final_checkpoint',async db=>{
  const ctx=await page(db);db.fault.expireAtEnd=true;
  await rejected(()=>commitIsolatedVistosImportPage(db,ctx),'vistos_import_page_replan_required');
  db.fault={};await empty(db);equal((await checkpoint(db,ctx.plan.batchId)).row_offset,0);
 });
 await run('injected_lost_reply_resolved_by_journal',async db=>{
  const ctx=await page(db);db.fault.lostReply=true;const calls=db.batchCalls;
  equal((await commitIsolatedVistosImportPage(db,ctx)).status,'already_committed');
  equal((await commitIsolatedVistosImportPage(db,ctx)).status,'already_committed');
  equal(db.batchCalls-calls,1);equal(await count(db,'prototype_import_seen'),2);
 });
 await run('injected_failed_readback_then_replay',async db=>{
  const ctx=await page(db);db.fault.failReadback=true;
  await rejected(()=>commitIsolatedVistosImportPage(db,ctx),'vistos_import_commit_unverified');
  equal(await count(db,'prototype_import_records'),2);
  equal((await commitIsolatedVistosImportPage(db,ctx)).status,'already_committed');
 });
 await run('persistent_cross_page_duplicate',async db=>{
  const first=await page(db);await commitIsolatedVistosImportPage(db,first);
  const next=await page(db,{position:{...manifest,pageIndex:1,rowOffset:2}});
  await rejected(()=>commitIsolatedVistosImportPage(db,next),'vistos_import_page_replan_required');
  equal((await checkpoint(db,first.plan.batchId)).row_offset,2);equal(await count(db,'prototype_import_seen'),2);
 });
 await run('old_page_replay_does_not_rewind',async db=>{
  const first=await page(db);await commitIsolatedVistosImportPage(db,first);
  const next=await page(db,{payload:input(['103']),position:{...manifest,pageIndex:1,rowOffset:2}});await commitIsolatedVistosImportPage(db,next);
  const r=await commitIsolatedVistosImportPage(db,first);equal(r.nextOffset,2);equal(r.checkpointIsCurrent,false);
  equal((await checkpoint(db,first.plan.batchId)).row_offset,3);
 });
 await run('wrong_cursor_fails_before_rows',async db=>{
  const ctx=await page(db);await db.prepare('UPDATE prototype_import_batches SET row_offset=9').run();
  await rejected(()=>commitIsolatedVistosImportPage(db,ctx),'vistos_import_page_replan_required');await empty(db);
 });
 await run('older_source_preserves_stored_api',async db=>{
  const seed=await page(db);await commitIsolatedVistosImportPage(db,seed);const before=await record(db,'101');
  const ctx=await page(db,{payload:input(['101'],'2024-01-02T00:00:00Z'),position:{...manifest,fileSha256:'b'.repeat(64)}});
  equal(ctx.plan.records[0].action,'older');await commitIsolatedVistosImportPage(db,ctx);equal(await record(db,'101'),before);
 });
 await run('null_modified_unchanged',async db=>{
  const payload=input(['101'],'2024-01-03'),seed=await page(db,{payload});await commitIsolatedVistosImportPage(db,seed);
  const before=await record(db,'101');equal(before.source_modified,null);
  const ctx=await page(db,{payload,position:{...manifest,fileSha256:'b'.repeat(64)}});
  equal(ctx.plan.records[0].action,'unchanged');await commitIsolatedVistosImportPage(db,ctx);equal(await record(db,'101'),before);
 });
 await run('corrupt_journal_never_replays_write',async db=>{
  const ctx=await page(db);await commitIsolatedVistosImportPage(db,ctx);const calls=db.batchCalls;
  await db.prepare("UPDATE prototype_import_pages SET summary_json='SYNTHETIC_CORRUPT'").run();
  await rejected(()=>commitIsolatedVistosImportPage(db,ctx),'vistos_import_journal_conflict');equal(db.batchCalls,calls);
 });
 await run('parallel_sessions_commit_one_page',async db=>{
  const ctx=await page(db),other=session();
  const results=await Promise.all([commitIsolatedVistosImportPage(db,ctx),commitIsolatedVistosImportPage(other,ctx)]);
  check(results.every(r=>['committed','already_committed'].includes(r.status)));
  equal(await count(db,'prototype_import_records'),2);equal(await count(db,'prototype_import_pages'),1);
  equal((await checkpoint(db,ctx.plan.batchId)).row_offset,2);
 });
 return {version:'vistos-isolated-d1-proof-v1',backend,synthetic:true,productionVerified:false,
  startedAt,finishedAt:new Date().toISOString(),passed:cases.filter(c=>c.ok).length,failed:cases.filter(c=>!c.ok).length,
  sessionBookmarks,cases,metrics};
}
