import {checkJobsImportCapacity} from './vistos-import-capacity.js';
import {getAuditDatabase} from './databases.js';

export const CAPACITY_AUDIT_INTERVAL_MS=15*60*1000;

// Check live capacity before any ARCHIVE lease, parent selection or checkpoint
// creation. A persistent failure is still blocked on every tick; only its
// identical audit entries are coalesced. Recovery is never delayed by a timer.
export async function jobsCapacityPreflight(env,contract,{now=Date.now()}={}) {
  const entity=contract.entities?.ServiceList?.readVerified?'ServiceList':
    contract.entities?.ServiceListItem?.readVerified?'ServiceListItem':null;
  if(!entity)return null;
  try {
    await checkJobsImportCapacity(env,contract,{entity});
    return null;
  }catch(error) {
    const code=/^[a-z0-9_]+$/.test(error.code||'')?error.code:'vistos_capacity_measurement_unavailable';
    const at=new Date(now).toISOString(),since=new Date(now-CAPACITY_AUDIT_INTERVAL_MS).toISOString();
    let auditRecorded=false,auditCode=null;
    try {
      // The INSERT and latest-event comparison are one SQLite statement.
      // Concurrent ticks cannot append duplicate errors. A successful attempt
      // or changed error starts a new incident immediately, even inside 15 min.
      const result=await getAuditDatabase(env).prepare(`INSERT INTO vistos_sync_runs
        (id,installation,entity,mode,status,started_at,finished_at,rows_seen,error_code,scope_json)
        SELECT ?,?,?,'capacity_preflight','error',?,?,0,?,?
        WHERE NOT EXISTS (
          SELECT 1 FROM (
            SELECT mode,status,error_code,started_at FROM vistos_sync_runs
            WHERE installation=? AND entity IN ('ServiceList','ServiceListItem')
            ORDER BY started_at DESC,id DESC LIMIT 1
          ) latest
          WHERE latest.mode='capacity_preflight' AND latest.status='error'
            AND latest.error_code=? AND latest.started_at>=? AND latest.started_at<=?
        )`).bind(crypto.randomUUID(),contract.installation,entity,at,at,code,
          JSON.stringify(contract.companyIds||[]),contract.installation,code,since,at).run();
      auditRecorded=Boolean(result.meta?.changes);
    }catch {
      // An unavailable audit cannot turn a failed capacity probe into an import.
      auditCode='vistos_capacity_audit_unavailable';
    }
    return {status:'blocked',code,preflight:true,auditRecorded,...(auditCode?{auditCode}:{})};
  }
}
