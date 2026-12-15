import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import { fingerprint } from '../functions/_lib/vistos-values.js';
import { planVistosImportPage, vistosImportIdentity } from '../functions/_lib/vistos-import-plan.js';
import { claimIsolatedImportLease, commitIsolatedVistosImportPage, IMPORT_STORE_LIMITS } from './lib/vistos-import-page-store.mjs';

globalThis.crypto ||= webcrypto;
const contract={verified:true,entity:'Payment',revision:'synthetic-v1',fields:[
 {key:'Id',headers:['Id'],type:'id',role:'id'},
 {key:'Modified',headers:['Modified'],type:'datetime',role:'modified'},
 {key:'Amount',headers:['Amount'],type:'decimal',role:'amount',currencyKey:'Currency'},
 {key:'Currency',headers:['Currency'],type:'currency',allowedValues:['CZK']},
 {key:'Note',headers:['Note'],type:'text'}
]};
const installation='synthetic-installation',entity='Payment';
const payload=(ids=['101','102'],modified='2024-01-03T10:00:00Z',amount='12.30')=>({entity,
 columns:['Id','Modified','Amount','Currency','Note'],
 rows:ids.map(id=>[id,modified,amount,'CZK','SYNTHETIC_PRIVATE_TEXT'])});
const baseManifest={fileSha256:'a'.repeat(64),scopeRevision:'synthetic-scope',pageIndex:0,rowOffset:0};

function fixture(t) {
 const sqlite=new DatabaseSync(':memory:');
 sqlite.exec(readFileSync(new URL('./fixtures/vistos-import-page-store.sql',import.meta.url),'utf8'));
 t.after(()=>sqlite.close());
 const db={sqlite,calls:[],batchCalls:0,failAt:0,afterCommitError:false,failReads:0,
  prepare(sql) {
   const stmt=(values=[])=>({bind(...v){assert.ok(v.length<=100);return stmt(v);},
    async first(){db.calls.push({sql,values});if(db.failReads>0){db.failReads--;throw Error('SYNTHETIC_PRIVATE_READ_FAILURE');}const result=sqlite.prepare(sql).get(...values)||null;if(db.afterRead)await db.afterRead(sql);return result;},
    async run(){db.calls.push({sql,values});const r=sqlite.prepare(sql).run(...values);return {meta:{changes:Number(r.changes)}};}
   });return stmt();
  },
  async batch(statements) {
   db.batchCalls++;if(db.beforeBatch)await db.beforeBatch();
   sqlite.exec('BEGIN');const out=[];
   try {
    let n=0;
    for(const stmt of statements) {out.push(await stmt.run());n++;if(db.afterStatement)await db.afterStatement(n);if(db.failAt===n)throw Error('SYNTHETIC_PRIVATE_WRITE_FAILURE');}
    sqlite.exec('COMMIT');
   }catch(e){sqlite.exec('ROLLBACK');throw e;}
   if(db.readFailureAfterCommit){db.failReads=1;db.readFailureAfterCommit=false;}
   if(db.afterCommitError){db.afterCommitError=false;throw Error('SYNTHETIC_PRIVATE_LOST_REPLY');}
   return out;
  }
 };
 return db;
}
function observations(db,input) {
 return input.rows.map(row=>{
  const id=String(row[0]),record=db.sqlite.prepare('SELECT * FROM prototype_import_records WHERE identity=?').get(vistosImportIdentity(installation,entity,id));
  return {installation,entity,sourceId:id,scopeAndRelationsVerified:true,exists:!!record,...(record?{record:{
   revision:record.revision,contentHash:record.content_hash,schemaHash:record.schema_hash,
   fieldSetHash:record.field_set_hash,sourceModified:record.source_modified,tombstone:!!record.tombstone
  }}:{})};
 });
}
async function page(db,{input=payload(),manifest=baseManifest,owner='owner-a',ttlMs=60000,observed}={}) {
 const plan=await planVistosImportPage({payload:input,contract,installation,manifest,observations:observed||observations(db,input)});
 assert.equal(plan.ok,true);
 db.sqlite.prepare('INSERT OR IGNORE INTO prototype_import_batches(batch_id,installation,entity,next_page,row_offset) VALUES(?,?,?,?,?)').run(plan.batchId,installation,entity,manifest.pageIndex,manifest.rowOffset);
 const lease=await claimIsolatedImportLease(db,{batchId:plan.batchId,installation,entity,owner,ttlMs});
 assert.ok(lease);
 return {plan,installation,entity,pageIndex:manifest.pageIndex,rowOffset:manifest.rowOffset,owner,fence:lease.fence};
}
const count=(db,table)=>db.sqlite.prepare('SELECT COUNT(*) n FROM '+table).get().n;
const checkpoint=(db,id)=>({...db.sqlite.prepare('SELECT next_page,row_offset,fence FROM prototype_import_batches WHERE batch_id=?').get(id)});
const stored=(db,id)=>({...db.sqlite.prepare('SELECT * FROM prototype_import_records WHERE identity=?').get(vistosImportIdentity(installation,entity,id))});

test('one atomic page commits exact canonical strings, journal, seen IDs and import checkpoint',async t=>{
 const db=fixture(t),ctx=await page(db,{input:payload(undefined,undefined,'9007199254740991.123456789')});
 const r=await commitIsolatedVistosImportPage(db,ctx);
 assert.equal(r.status,'committed');assert.equal(r.nextOffset,2);assert.equal(r.productionWrite,false);assert.equal(r.checkpointIsCurrent,false);
 assert.equal(JSON.stringify(r).includes('SYNTHETIC_PRIVATE_TEXT'),false);
 assert.equal(count(db,'prototype_import_records'),2);assert.equal(count(db,'prototype_import_seen'),2);
 assert.equal(db.sqlite.prepare('SELECT committed FROM prototype_import_pages').get().committed,1);
 assert.deepEqual(checkpoint(db,ctx.plan.batchId),{next_page:1,row_offset:2,fence:1});
 assert.equal(JSON.parse(stored(db,'101').fields_json).Amount,'9007199254740991.123456789');
});
test('failure after every statement rolls back rows, seen ledger, journal and cursor together',async t=>{
 for(let failAt=1;failAt<=7;failAt++)await t.test('statement '+failAt,async st=>{
  const db=fixture(st),ctx=await page(db);db.failAt=failAt;
  await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_page_replan_required'&&!e.message.includes('PRIVATE'));
  for(const name of ['records','seen','pages'])assert.equal(count(db,'prototype_import_'+name),0);
  assert.deepEqual(checkpoint(db,ctx.plan.batchId),{next_page:0,row_offset:0,fence:1});
 });
});
test('a reply lost after COMMIT is resolved by journal without another write',async t=>{
 const db=fixture(t),ctx=await page(db);db.afterCommitError=true;
 const r=await commitIsolatedVistosImportPage(db,ctx);assert.equal(r.status,'already_committed');
 assert.equal(db.batchCalls,1);const again=await commitIsolatedVistosImportPage(db,ctx);
 assert.equal(again.status,'already_committed');assert.equal(db.batchCalls,1);assert.equal(count(db,'prototype_import_seen'),2);
});
test('unknown readback after committed write stays unverified and later replay proves the outcome',async t=>{
 const db=fixture(t),ctx=await page(db);db.readFailureAfterCommit=true;
 await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_commit_unverified');
 assert.equal(count(db,'prototype_import_records'),2);
 assert.equal((await commitIsolatedVistosImportPage(db,ctx)).status,'already_committed');assert.equal(db.batchCalls,1);
});
test('failed initial journal read starts no transaction and exposes no raw error',async t=>{
 const db=fixture(t),ctx=await page(db);db.failReads=1;
 await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_commit_unverified'&&!e.message.includes('PRIVATE'));
 assert.equal(db.batchCalls,0);assert.equal(count(db,'prototype_import_records'),0);
});
test('concurrent API change of a later row rolls back the earlier proposed update',async t=>{
 const db=fixture(t),seed=await page(db);await commitIsolatedVistosImportPage(db,seed);
 const oldFirst=stored(db,'101');
 const ctx=await page(db,{input:payload(undefined,'2024-01-04T10:00:00Z','20.00'),manifest:{...baseManifest,fileSha256:'b'.repeat(64)}});
 assert.equal(ctx.plan.summary.update,2);
 db.beforeBatch=()=>{db.beforeBatch=null;db.sqlite.prepare("UPDATE prototype_import_records SET revision='api-newer',source_modified='2024-01-05T00:00:00.000Z' WHERE identity=?").run(vistosImportIdentity(installation,entity,'102'));};
 await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_page_replan_required');
 assert.deepEqual(stored(db,'101'),oldFirst);assert.equal(stored(db,'102').revision,'api-newer');
 assert.equal(count(db,'prototype_import_pages'),1);assert.equal(checkpoint(db,ctx.plan.batchId).row_offset,0);
});
test('a concurrent insert cannot turn expected absence into an upsert',async t=>{
 const db=fixture(t),ctx=await page(db);
 db.beforeBatch=()=>{db.beforeBatch=null;const r=ctx.plan.records[1];
  db.sqlite.prepare('INSERT INTO prototype_import_records VALUES(?,?,?,?,?,?,0,?)').run(vistosImportIdentity(installation,entity,'102'),'api-insert',r.contentHash,r.schemaHash,r.fieldSetHash,r.sourceModified,JSON.stringify(r.fields));};
 await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_page_replan_required');
 assert.equal(count(db,'prototype_import_records'),1);assert.equal(stored(db,'102').revision,'api-insert');
 assert.equal(count(db,'prototype_import_seen'),0);
});
test('lease takeover increments fencing and rejects the previous owner without writes',async t=>{
 const db=fixture(t),ctx=await page(db);
 assert.equal(await claimIsolatedImportLease(db,{batchId:ctx.plan.batchId,installation,entity,owner:'owner-b'}),null);
 db.sqlite.prepare("UPDATE prototype_import_batches SET lease_until='2000-01-01T00:00:00.000Z'").run();
 const lease=await claimIsolatedImportLease(db,{batchId:ctx.plan.batchId,installation,entity,owner:'owner-b'});
 assert.equal(lease.fence,2);
 await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_page_replan_required');
 assert.equal(count(db,'prototype_import_records'),0);
 assert.equal((await commitIsolatedVistosImportPage(db,{...ctx,owner:'owner-b',fence:lease.fence})).status,'committed');
});
test('lease expiry before final checkpoint aborts the whole transaction',async t=>{
 const db=fixture(t),ctx=await page(db,{ttlMs:1000});
 db.afterStatement=async n=>{if(n===3)await new Promise(r=>setTimeout(r,1150));};
 await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_page_replan_required');
 for(const name of ['records','seen','pages'])assert.equal(count(db,'prototype_import_'+name),0);
 assert.equal(checkpoint(db,ctx.plan.batchId).row_offset,0);
});
test('wrong checkpoint and framing cannot apply a page out of sequence',async t=>{
 const db=fixture(t),ctx=await page(db);
 await assert.rejects(commitIsolatedVistosImportPage(db,{...ctx,pageIndex:1}),e=>e.code==='vistos_import_plan_hash_mismatch');
 db.sqlite.prepare('UPDATE prototype_import_batches SET row_offset=9').run();
 await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_page_replan_required');
 assert.equal(count(db,'prototype_import_pages'),0);assert.equal(count(db,'prototype_import_records'),0);
});
test('persistent identity ledger rejects duplicate IDs on a later page even if planner forgot them',async t=>{
 const db=fixture(t),first=await page(db);await commitIsolatedVistosImportPage(db,first);
 const second=await page(db,{manifest:{...baseManifest,pageIndex:1,rowOffset:2}});
 assert.equal(second.plan.summary.unchanged,2);
 await assert.rejects(commitIsolatedVistosImportPage(db,second),e=>e.code==='vistos_import_page_replan_required');
 assert.equal(count(db,'prototype_import_seen'),2);assert.equal(checkpoint(db,first.plan.batchId).row_offset,2);
});
test('replay of an earlier page never rewinds or claims the current import checkpoint',async t=>{
 const db=fixture(t),first=await page(db);await commitIsolatedVistosImportPage(db,first);
 const second=await page(db,{input:payload(['103']),manifest:{...baseManifest,pageIndex:1,rowOffset:2}});
 await commitIsolatedVistosImportPage(db,second);
 const r=await commitIsolatedVistosImportPage(db,first);
 assert.equal(r.nextOffset,2);assert.equal(r.checkpointIsCurrent,false);
 assert.equal(checkpoint(db,first.plan.batchId).row_offset,3);assert.equal(db.batchCalls,2);
});
test('older and unchanged observations advance only the new import ledger, preserving API records',async t=>{
 const db=fixture(t),first=await page(db);await commitIsolatedVistosImportPage(db,first);
 const before=stored(db,'101');
 for(const [letter,modified,action]of [['b','2024-01-02T00:00:00Z','older'],['c','2024-01-03T10:00:00Z','unchanged']]){
  const ctx=await page(db,{input:payload(['101'],modified),manifest:{...baseManifest,fileSha256:letter.repeat(64)}});
  assert.equal(ctx.plan.records[0].action,action);await commitIsolatedVistosImportPage(db,ctx);
  assert.deepEqual(stored(db,'101'),before);assert.equal(checkpoint(db,ctx.plan.batchId).row_offset,1);
 }
});
test('tampering, cross-installation context and over-limit pages fail before any transaction',async t=>{
 const db=fixture(t),ctx=await page(db);
 for(const patch of [{installation:'foreign'},{plan:{...ctx.plan,planHash:'b'.repeat(64)}},
  {plan:{...ctx.plan,records:Array(IMPORT_STORE_LIMITS.rows+1).fill(ctx.plan.records[0])}}]){
  await assert.rejects(commitIsolatedVistosImportPage(db,{...ctx,...patch}));
 }
 const tampered=structuredClone(ctx);tampered.plan.records[0].fields.Note='changed';
 tampered.plan.planHash=await fingerprint({pageId:tampered.plan.pageId,records:tampered.plan.records});
 await assert.rejects(commitIsolatedVistosImportPage(db,tampered),e=>e.code==='vistos_import_commit_invalid');
 const huge=structuredClone(ctx);huge.plan.records[0].fields.Note='x'.repeat(IMPORT_STORE_LIMITS.bytes);
 await assert.rejects(commitIsolatedVistosImportPage(db,huge),e=>e.code==='vistos_import_commit_invalid');
 assert.equal(db.batchCalls,0);
});
test('a changed plan for an already journaled page requires explicit conflict handling',async t=>{
 const db=fixture(t),ctx=await page(db);await commitIsolatedVistosImportPage(db,ctx);
 const replanned=await page(db);
 assert.equal(replanned.plan.summary.unchanged,2);
 await assert.rejects(commitIsolatedVistosImportPage(db,replanned),e=>e.code==='vistos_import_journal_conflict');
 assert.equal(db.batchCalls,1);
});
test('conditional SQL uses scoped primary-key lookups rather than scanning stored records',async t=>{
 const db=fixture(t),ctx=await page(db);await commitIsolatedVistosImportPage(db,ctx);
 const plans=db.calls.filter(c=>/INSERT INTO prototype_import_(seen|pages)/.test(c.sql))
  .flatMap(c=>db.sqlite.prepare('EXPLAIN QUERY PLAN '+c.sql).all(...c.values)).map(r=>r.detail).join('\n');
 assert.match(plans,/SEARCH prototype_import_records USING (?:COVERING )?INDEX/);assert.match(plans,/SEARCH prototype_import_batches USING INDEX/);
 assert.doesNotMatch(plans,/SCAN prototype_import_(records|batches)/);
});

test('validated private plans are snapshotted across asynchronous storage reads',async t=>{
 const db=fixture(t),ctx=await page(db);
 db.afterRead=sql=>{if(sql.startsWith('SELECT batch_id,plan_hash')){db.afterRead=null;ctx.plan.records[0].fields.Note='MUTATED_AFTER_VALIDATION';}};
 const r=await commitIsolatedVistosImportPage(db,ctx);
 assert.equal(r.status,'committed');
 assert.equal(JSON.parse(stored(db,'101').fields_json).Note,'SYNTHETIC_PRIVATE_TEXT');
});
test('all observed provenance fields and tombstones remain guarded until commit',async t=>{
 for(const [column,value]of [['revision','api-r2'],['content_hash','f'.repeat(64)],['schema_hash','f'.repeat(64)],
  ['field_set_hash','f'.repeat(64)],['source_modified',null],['tombstone',1]])await t.test(column,async st=>{
   const db=fixture(st),seed=await page(db);await commitIsolatedVistosImportPage(db,seed);
   const before=stored(db,'101');
   const ctx=await page(db,{input:payload(undefined,'2024-01-04T10:00:00Z'),manifest:{...baseManifest,fileSha256:'d'.repeat(64)}});
   db.beforeBatch=()=>{db.beforeBatch=null;db.sqlite.prepare('UPDATE prototype_import_records SET '+column+'=? WHERE identity=?').run(value,vistosImportIdentity(installation,entity,'102'));};
   await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_page_replan_required');
   assert.deepEqual(stored(db,'101'),before);assert.equal(checkpoint(db,ctx.plan.batchId).row_offset,0);
  });
});
test('null Modified is compared as null for an unchanged record rather than authorizing a blind overwrite',async t=>{
 const db=fixture(t),input=payload(['101'],'2024-01-03');
 const seed=await page(db,{input});await commitIsolatedVistosImportPage(db,seed);
 assert.equal(stored(db,'101').source_modified,null);
 const ctx=await page(db,{input,manifest:{...baseManifest,fileSha256:'e'.repeat(64)}});
 assert.equal(ctx.plan.records[0].action,'unchanged');
 await commitIsolatedVistosImportPage(db,ctx);assert.equal(stored(db,'101').source_modified,null);
});

test('corrupt journal summaries fail safely without exposing private JSON or starting another write',async t=>{
 const db=fixture(t),ctx=await page(db);await commitIsolatedVistosImportPage(db,ctx);
 db.sqlite.prepare("UPDATE prototype_import_pages SET summary_json='SYNTHETIC_PRIVATE_CORRUPT_JSON'").run();
 await assert.rejects(commitIsolatedVistosImportPage(db,ctx),e=>e.code==='vistos_import_journal_conflict'&&!e.message.includes('PRIVATE'));
 assert.equal(db.batchCalls,1);assert.equal(count(db,'prototype_import_records'),2);
});
