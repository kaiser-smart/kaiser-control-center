import {json,requireAdmin} from '../../../_lib/auth.js';
import {integrationDb,loadIntegrationContract} from '../../../_lib/vistos-integration-store.js';
import {capacityContractStatus,measureVistosCapacity,readVistosCheckpointSummary,readVistosCheckpointPage} from '../../../_lib/vistos-sync-diagnostics.js';
export {capacityContractStatus} from '../../../_lib/vistos-sync-diagnostics.js';

export async function onRequestGet({request,env}) {
  const auth=await requireAdmin(env,request);if(auth.response)return auth.response;
  try {
    const db=integrationDb(env),params=new URL(request.url).searchParams;
    if(params.get('view')==='checkpoints')return json(await readVistosCheckpointPage(db,{},params));
    const capacity=await measureVistosCapacity(env);
    const {results:contractRows=[]}=await db.prepare('SELECT installation,revision,approved_at,COUNT(*) OVER() AS total_count FROM vistos_integration_contracts ORDER BY installation LIMIT 100').all();
    const contracts=contractRows.map(({total_count,...row})=>row),contractsTotal=Number(contractRows[0]?.total_count||0);
    const names=['VISTOS_INSTALLATION_ID','VISTOS_SHARED_REQUESTS_PER_MINUTE','VISTOS_JOBS_BULK_IMPORT_APPROVED','VISTOS_READ_SYNC_ENABLED','VISTOS_JOBS_RUNNER_ENABLED','VISTOS_JOB_EXECUTION_ENABLED','VISTOS_PAYMENT_WRITE_ENABLED','D1_CAPACITY_BLOCK_BULK_WRITES','VISTOS_STORAGE_MODE','VISTOS_ARCHIVE_MIGRATION_ID'];
    const configuration=Object.fromEntries(names.map(n=>[n,env[n]??null]));
    if(params.get('view')==='capacity') {
      const plans=[];
      for(const row of contracts)plans.push({...row,capacity:capacityContractStatus(await loadIntegrationContract(db,row.installation),capacity)});
      return json({testedAt:new Date().toISOString(),readOnly:true,view:'capacity',capacity,contracts:plans,contractsTotal,contractsTruncated:contractsTotal>contracts.length,configuration});
    }
    const {results:accessRows=[]}=await db.prepare('SELECT installation,company_id FROM vistos_company_access WHERE user_id=? ORDER BY installation,company_id LIMIT 201').bind(auth.user.id).all();
    const {results:recordRows=[]}=await db.prepare('SELECT installation,entity,COUNT(*) AS count FROM vistos_source_records GROUP BY installation,entity ORDER BY installation,entity LIMIT 101').all();
    const {results:rules=[]}=await db.prepare("SELECT id,status FROM module_rules WHERE id IN ('jobs-vistos-read','jobs-tcars-evidence','receivables-vistos-writer')").all();
    const diagnostics=await readVistosCheckpointSummary(db);
    return json({testedAt:new Date().toISOString(),readOnly:true,capacity,contracts,contractsTotal,contractsTruncated:contractsTotal>contracts.length,
      access:accessRows.slice(0,200),accessTruncated:accessRows.length>200,records:recordRows.slice(0,100),recordsTruncated:recordRows.length>100,
      rules,...diagnostics,configuration});
  }catch(error){return json({error:'Kontrola nastavení propojení se nezdařila.',code:/^[a-z0-9_]+$/.test(error.code||'')?error.code:'vistos_readiness_unavailable'},error.status||503);}
}
