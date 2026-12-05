import {json,requireAdmin} from '../../../_lib/auth.js';
import {integrationDb,loadIntegrationContract} from '../../../_lib/vistos-integration-store.js';
import {getCoreDatabase,getAuditDatabase} from '../../../_lib/databases.js';
import {getVistosArchiveDatabase} from '../../../_lib/vistos-archive-storage.js';
import {jobsCapacityAllowance} from '../../../_lib/vistos-import-capacity.js';

// Reuse the import's allowance calculation, but report every domain so a full
// archive cannot hide a second exhausted budget. This is diagnostic only: it
// neither changes the approved contract nor relaxes a write gate.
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
export async function onRequestGet({request,env}) {
  const auth=await requireAdmin(env,request);if(auth.response)return auth.response;
  try {
    const db=integrationDb(env),capacity={};
    for(const [domain,get] of [['core',getCoreDatabase],['archive',getVistosArchiveDatabase],['audit',getAuditDatabase]]) {
      const r=await get(env).prepare('SELECT 1 AS capacity_probe').all();capacity[domain]={sizeBytes:r.meta?.size_after||null};
    }
    const {results:contracts=[]}=await db.prepare('SELECT installation,revision,approved_at FROM vistos_integration_contracts').all();
    const names=['VISTOS_INSTALLATION_ID','VISTOS_SHARED_REQUESTS_PER_MINUTE','VISTOS_JOBS_BULK_IMPORT_APPROVED','VISTOS_READ_SYNC_ENABLED','VISTOS_JOBS_RUNNER_ENABLED','VISTOS_JOB_EXECUTION_ENABLED','VISTOS_PAYMENT_WRITE_ENABLED','D1_CAPACITY_BLOCK_BULK_WRITES','VISTOS_STORAGE_MODE','VISTOS_ARCHIVE_MIGRATION_ID'];
    const configuration=Object.fromEntries(names.map(n=>[n,env[n]??null]));
    if(new URL(request.url).searchParams.get('view')==='capacity') {
      const plans=[];
      for(const row of contracts)plans.push({...row,capacity:capacityContractStatus(await loadIntegrationContract(db,row.installation),capacity)});
      return json({testedAt:new Date().toISOString(),readOnly:true,view:'capacity',capacity,contracts:plans,configuration});
    }
    const {results:access=[]}=await db.prepare('SELECT installation,company_id FROM vistos_company_access WHERE user_id=?').bind(auth.user.id).all();
    const {results:records=[]}=await db.prepare('SELECT installation,entity,COUNT(*) AS count FROM vistos_source_records GROUP BY installation,entity').all();
    const {results:rules=[]}=await db.prepare("SELECT id,status FROM module_rules WHERE id IN ('jobs-vistos-read','jobs-tcars-evidence','receivables-vistos-writer')").all();
    const {results:streams=[]}=await db.prepare('SELECT installation,entity,mode,status,offset,expected_count,last_success_at,error_code FROM vistos_sync_checkpoints').all();
    return json({testedAt:new Date().toISOString(),readOnly:true,capacity,contracts,access,records,rules,streams,configuration});
  }catch(error){return json({error:'Kontrola nastavení propojení se nezdařila.',code:/^[a-z0-9_]+$/.test(error.code||'')?error.code:'vistos_readiness_unavailable'},503);}
}
