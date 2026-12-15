import { fingerprint } from '../../functions/_lib/vistos-values.js';
import { vistosImportIdentity } from '../../functions/_lib/vistos-import-plan.js';

// Executable reference for isolated CI only. No env binding, route, runtime
// import or production migration. Future storage placement needs approved ADR.
export const IMPORT_STORE_LIMITS=Object.freeze({rows:40,bytes:131072});
const HASH=/^[a-f0-9]{64}$/;
const token=v=>typeof v==='string'&&v.length>0&&v.length<=256;
const failure=code=>Object.assign(new Error(code),{code});
const fail=code=>{throw failure(code);};
const size=value=>new TextEncoder().encode(JSON.stringify(value)).length;

export async function claimIsolatedImportLease(db,{batchId,installation,entity,owner,ttlMs=60000}) {
 if(!HASH.test(batchId||'')||!token(installation)||!token(entity)||!token(owner)
  ||!Number.isSafeInteger(ttlMs)||ttlMs<1000||ttlMs>120000)fail('vistos_import_lease_invalid');
 // Existing, server-created batches only. Increasing fencing token invalidates
 // an old attempt even when the same owner renews its claim.
 return db.prepare(`UPDATE prototype_import_batches SET lease_owner=?,fence=fence+1,
  lease_until=strftime('%Y-%m-%dT%H:%M:%fZ','now',?)
  WHERE batch_id=? AND installation=? AND entity=?
   AND (lease_owner=? OR lease_until IS NULL OR julianday(lease_until)<=julianday('now'))
  RETURNING fence,lease_until,next_page,row_offset`)
  .bind(owner,'+'+(ttlMs/1000)+' seconds',batchId,installation,entity,owner).first();
}

async function validate(context) {
 const {plan,installation,entity,pageIndex,rowOffset,owner,fence}=context||{};
 if(!plan||plan.version!=='vistos-import-plan-v1'||plan.ok!==true
  ||plan.readOnly!==true||plan.productionWrite!==false||plan.importExecuted!==false
  ||!HASH.test(plan.batchId||'')||!HASH.test(plan.pageId||'')||!HASH.test(plan.planHash||'')
  ||!HASH.test(plan.preflight?.auditHash||'')||!token(installation)||!token(entity)||!token(owner)
  ||!Number.isSafeInteger(fence)||fence<1||!Number.isSafeInteger(pageIndex)||pageIndex<0
  ||!Number.isSafeInteger(pageIndex+1)||!Number.isSafeInteger(rowOffset)||rowOffset<0||!Array.isArray(plan.records)
  ||plan.records.length<1||plan.records.length>IMPORT_STORE_LIMITS.rows
  ||!Number.isSafeInteger(rowOffset+plan.records.length)||size(plan)>IMPORT_STORE_LIMITS.bytes)
  fail('vistos_import_commit_invalid');
 const computed=await fingerprint({pageId:plan.pageId,records:plan.records});
 const page=await fingerprint({batchId:plan.batchId,pageIndex,rowOffset,auditHash:plan.preflight.auditHash});
 if(computed!==plan.planHash||page!==plan.pageId)fail('vistos_import_plan_hash_mismatch');
 const keys=new Set(),summary={input:plan.records.length,insert:0,update:0,unchanged:0,older:0,review:0};
 for(const row of plan.records) {
  const key=vistosImportIdentity(installation,entity,row.identity?.sourceId);
  if(!key||row.identity.installation!==installation||row.identity.entity!==entity||keys.has(key)
   ||!['insert','update','unchanged','older'].includes(row.action)||!row.expected
   ||row.expected.exists!==(row.action!=='insert'))fail('vistos_import_commit_invalid');
  keys.add(key);summary[row.action]++;
  if(!HASH.test(row.contentHash||'')||!HASH.test(row.schemaHash||'')||!HASH.test(row.fieldSetHash||'')
   ||await fingerprint(row.fields)!==row.contentHash)fail('vistos_import_commit_invalid');
  if(row.expected.exists&&(!token(row.expected.revision)
   ||!['contentHash','schemaHash','fieldSetHash'].every(k=>HASH.test(row.expected[k]||''))
   ||!Object.hasOwn(row.expected,'sourceModified')))fail('vistos_import_commit_invalid');
 }
 if(JSON.stringify(summary)!==JSON.stringify(plan.summary))fail('vistos_import_commit_invalid');
 return summary;
}
const journalSql='SELECT batch_id,plan_hash,page_index,row_offset,next_offset,summary_json,committed FROM prototype_import_pages WHERE page_id=?';
function resultFromJournal(saved,context,replayed) {
 const {plan,pageIndex,rowOffset}=context;
 if(saved.batch_id!==plan.batchId||saved.plan_hash!==plan.planHash||saved.page_index!==pageIndex
  ||saved.row_offset!==rowOffset||saved.next_offset!==rowOffset+plan.records.length||saved.committed!==1
  ||saved.summary_json!==JSON.stringify(plan.summary))
  fail('vistos_import_journal_conflict');
 return {status:replayed?'already_committed':'committed',pageId:plan.pageId,batchId:plan.batchId,
  nextOffset:saved.next_offset,summary:{...plan.summary},
  checkpointIsCurrent:false,productionWrite:false};
}
async function readJournal(db,context) {
 try{return await db.prepare(journalSql).bind(context.plan.pageId).first();}
 catch{fail('vistos_import_commit_unverified');}
}

export async function commitIsolatedVistosImportPage(db,context) {
 // Snapshot before the first await: callers cannot mutate a validated plan
 // while hashes, journal lookup or SQL preparation are in flight.
 try{context=structuredClone(context);}catch{fail('vistos_import_commit_invalid');}
 const summary=await validate(context);
 const {plan,installation,entity,pageIndex,rowOffset,owner,fence}=context;
 // The caller supplies one primary/consistent D1 session. Never split the
 // records, journal, seen IDs or import checkpoint across storage domains.
 const prior=await readJournal(db,context);
 if(prior)return resultFromJournal(prior,context,true);
 const nextOffset=rowOffset+plan.records.length;
 const live=`batch_id=? AND installation=? AND entity=? AND next_page=? AND row_offset=?
  AND lease_owner=? AND fence=? AND julianday(lease_until)>julianday('now')`;
 const state=[plan.batchId,installation,entity,pageIndex,rowOffset,owner,fence];
 const statements=[db.prepare(`INSERT INTO prototype_import_pages
  (page_id,batch_id,plan_hash,page_index,row_offset,next_offset,summary_json,committed)
  VALUES(CASE WHEN EXISTS(SELECT 1 FROM prototype_import_batches WHERE ${live}) THEN ? ELSE NULL END,?,?,?,?,?,?,0)`)
  .bind(...state,plan.pageId,plan.batchId,plan.planHash,pageIndex,rowOffset,nextOffset,JSON.stringify(summary))];
 for(const row of plan.records) {
  const key=vistosImportIdentity(installation,entity,row.identity.sourceId),expected=row.expected;
  const condition=expected.exists
   ? `EXISTS(SELECT 1 FROM prototype_import_records WHERE identity=? AND revision=?
      AND content_hash=? AND schema_hash=? AND field_set_hash=? AND source_modified IS ? AND tombstone=0)`
   : 'NOT EXISTS(SELECT 1 FROM prototype_import_records WHERE identity=?)';
  const values=expected.exists?[key,expected.revision,expected.contentHash,expected.schemaHash,expected.fieldSetHash,expected.sourceModified]:[key];
  // NOT NULL forces the WHOLE batch to abort on a failed condition, rather
  // than silently updating zero rows and advancing the import checkpoint.
  statements.push(db.prepare(`INSERT INTO prototype_import_seen(batch_id,identity,page_id,action)
   VALUES(?,?,?,CASE WHEN ${condition} THEN ? ELSE NULL END)`).bind(plan.batchId,key,plan.pageId,...values,row.action));
  if(row.action==='insert'||row.action==='update') {
   const revision=await fingerprint({pageId:plan.pageId,identity:key});
   const data=[revision,row.contentHash,row.schemaHash,row.fieldSetHash,row.sourceModified,JSON.stringify(row.fields)];
   statements.push(row.action==='insert'
    ?db.prepare(`INSERT INTO prototype_import_records(identity,revision,content_hash,schema_hash,field_set_hash,source_modified,fields_json) VALUES(?,?,?,?,?,?,?)`).bind(key,...data)
    :db.prepare(`UPDATE prototype_import_records SET revision=?,content_hash=?,schema_hash=?,field_set_hash=?,source_modified=?,fields_json=? WHERE identity=?`).bind(...data,key));
  }
 }
 statements.push(db.prepare(`UPDATE prototype_import_batches SET next_page=next_page+1,row_offset=? WHERE ${live}`).bind(nextOffset,...state));
 // changes() refers to that exact preceding checkpoint update. Lease expiry
 // during the transaction also aborts every business row and journal entry.
 statements.push(db.prepare(`UPDATE prototype_import_pages SET committed=CASE WHEN changes()=1 THEN 1 ELSE NULL END WHERE page_id=?`).bind(plan.pageId));
 try{await db.batch(statements);}
 catch {
  // An error may have arrived after COMMIT. Read once before making any claim
  // or retry. This function never retries a write or performs a blind upsert.
  const saved=await readJournal(db,context);
  if(saved)return resultFromJournal(saved,context,true);
  fail('vistos_import_page_replan_required');
 }
 const saved=await readJournal(db,context);
 if(!saved)fail('vistos_import_commit_unverified');
 return resultFromJournal(saved,context,false);
}
