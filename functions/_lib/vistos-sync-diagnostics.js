import {getCoreDatabase,getAuditDatabase} from './databases.js';
import {getVistosArchiveDatabase} from './vistos-archive-storage.js';
import {jobsCapacityAllowance} from './vistos-import-capacity.js';

const SUMMARY_LIMIT=100;
const failure=code=>Object.assign(new Error(code),{code,status:400});
const columns=`c.installation,c.entity,c.mode,c.generation,c.status,c.offset,c.expected_count,c.last_success_at,c.updated_at,c.error_code`;

export function capacityContractStatus(contract,capacity) {
  const evidence=contract.capacityEvidence,reserveBytes=1000000,domains={};
  for(const domain of ['core','archive','audit']) {
    const sizeBytes=Number(capacity[domain]?.sizeBytes);
    let code=null,maxSizeBytes=null;
    try {
      if(!evidence?.approvedAt||!evidence?.estimateEvidenceId)throw Object.assign(new Error(),{code:'vistos_capacity_plan_unverified'});
      if(!Number.isSafeInteger(sizeBytes)||sizeBytes<=0)throw Object.assign(new Error(),{code:'vistos_capacity_measurement_unavailable'});
      maxSizeBytes=jobsCapacityAllowance(evidence,domain,sizeBytes,reserveBytes);
      if(sizeBytes+reserveBytes>=maxSizeBytes)code='vistos_target_capacity_exceeded';
    }catch(error){code=error.code||'vistos_capacity_plan_unverified';}
    domains[domain]={sizeBytes:Number.isSafeInteger(sizeBytes)&&sizeBytes>0?sizeBytes:null,
      pilotMaxSizeBytes:evidence?.domains?.[domain]?.maxSizeBytes??null,
      recoveryMaxSizeBytes:evidence?.autoRecovery?.maxSizeBytes?.[domain]??null,
      maxSizeBytes,reserveBytes,headroomBytes:maxSizeBytes===null?null:maxSizeBytes-sizeBytes-reserveBytes,
      allowed:code===null,code};
  }
  return {approvedAt:evidence?.approvedAt??null,estimateEvidenceId:evidence?.estimateEvidenceId??null,
    autoRecoveryApprovedAt:evidence?.autoRecovery?.approvedAt??null,autoRecoveryEvidenceId:evidence?.autoRecovery?.evidenceId??null,
    allowed:Object.values(domains).every(domain=>domain.allowed),domains};
}

export async function measureVistosCapacity(env) {
  const capacity={};
  for(const [domain,get] of [['core',getCoreDatabase],['archive',getVistosArchiveDatabase],['audit',getAuditDatabase]]) {
    const result=await get(env).prepare('SELECT 1 AS capacity_probe').all();
    capacity[domain]={sizeBytes:result.meta?.size_after??null};
  }
  return capacity;
}

// A parent checkpoint is visible only with its imported header in the same
// installation/company scope. System readiness is admin-only and uses no scope.
function checkpointScope({installation=null,companies=null}={}) {
  const where=installation?'c.installation=?':'1=1',bindings=installation?[installation]:[];
  if(companies!==null&&(!Array.isArray(companies)||!companies.length))throw failure('vistos_company_scope_required');
  const parent=companies===null?'1=1':`EXISTS(SELECT 1 FROM vistos_source_records r
    WHERE r.installation=c.installation AND r.entity='ServiceList'
      AND r.source_id=substr(c.mode,8) AND r.company_id IN (${companies.map(()=>'?').join(',')}))`;
  return {where,bindings,parent,parentBindings:companies||[]};
}

// Keep per-parent comparisons out of the default response. The aggregate keeps
// exact counts even when the number of diagnostic groups exceeds the page cap.
export async function readVistosCheckpointSummary(db,scope={}) {
  const filter=checkpointScope(scope);
  const {results:main=[]}=await db.prepare(`SELECT ${columns},COUNT(*) OVER() AS total_count
    FROM vistos_sync_checkpoints c WHERE ${filter.where} AND c.mode NOT LIKE 'parent:%'
    ORDER BY c.installation,c.entity,c.mode LIMIT ${SUMMARY_LIMIT}`).bind(...filter.bindings).all();
  const {results:groups=[]}=await db.prepare(`SELECT c.installation,c.entity,c.status,c.error_code,COUNT(*) AS count,
      MAX(c.updated_at) AS updated_at,MAX(c.last_success_at) AS last_success_at,
      SUM(COUNT(*)) OVER() AS total_count,COUNT(*) OVER() AS group_count
    FROM vistos_sync_checkpoints c WHERE ${filter.where} AND c.mode LIKE 'parent:%' AND ${filter.parent}
    GROUP BY c.installation,c.entity,c.status,c.error_code
    ORDER BY c.installation,c.entity,c.status,c.error_code LIMIT ${SUMMARY_LIMIT}`)
    .bind(...filter.bindings,...filter.parentBindings).all();
  const streamsTotal=Number(main[0]?.total_count||0);
  return {streams:main.map(({total_count,...row})=>row),streamsTotal,streamsTruncated:streamsTotal>main.length,
    parentCheckpoints:{total:Number(groups[0]?.total_count||0),groupsTruncated:Number(groups[0]?.group_count||0)>groups.length,
      groups:groups.map(({total_count,group_count,...row})=>row)}};
}

export async function readVistosCheckpointPage(db,scope,params) {
  const limit=Number(params.get('limit')||50),cursor=params.get('cursor')||'';
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||cursor.length>512||/[\u0000-\u001f]/.test(cursor))throw failure('vistos_checkpoint_page_invalid');
  const filter=checkpointScope(scope);
  const {results=[]}=await db.prepare(`SELECT c.id,${columns} FROM vistos_sync_checkpoints c
    WHERE ${filter.where} AND (c.mode NOT LIKE 'parent:%' OR ${filter.parent}) AND c.id>?
    ORDER BY c.id LIMIT ?`).bind(...filter.bindings,...filter.parentBindings,cursor,limit+1).all();
  const hasMore=results.length>limit,rows=results.slice(0,limit);
  return {view:'checkpoints',readOnly:true,rows,pagination:{limit,hasMore,nextCursor:hasMore?rows.at(-1).id:null}};
}
