import {praguePlanningDay,plannedJobsEnabled,plannedJobsDue} from './vistos-job-planning-window.js';
import {syncVistosBatch,VISTOS_DETAIL_PAGE_LIMIT} from './vistos-integration-store.js';
import {jobsCapacityPreflight} from './vistos-jobs-capacity-guard.js';
import {recentJobsRefreshEnabled,recentJobsRefreshDue} from './vistos-job-refresh-window.js';

export const VISTOS_JOBS_CRON='* * * * *';
export const JOBS_RUN_BUDGET_MS=80000;
const ITEM_BACKLOG_LIMIT=80;
const STOP_CODES=new Set(['vistos_request_budget_exhausted','writer_deadline_exceeded','vistos_target_capacity_exceeded','d1_bulk_capacity_blocked']);

// A single installation lease also protects overlapping minute ticks. Individual
// pages retain their entity lease, atomic checkpoint and shared provider budget.
export async function runJobsReadQueue(env,db,contract,{maxBatches=12,deadline=Date.now()+JOBS_RUN_BUDGET_MS,clock=Date.now,syncBatch=syncVistosBatch}={}) {
  if(!contract.companyIds?.length)return [];
  const blocked=await jobsCapacityPreflight(env,contract,{now:clock()});
  if(blocked)return [{name:'jobs:capacity',...blocked}];
  const installation=contract.installation,resource=installation+':jobs-runner',owner=crypto.randomUUID();
  const now=new Date(clock()).toISOString(),expires=new Date(deadline+20000).toISOString();
  const claim=await db.prepare(`INSERT INTO vistos_sync_entity_locks(resource,owner,expires_at) VALUES(?,?,?)
    ON CONFLICT(resource) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE expires_at<?`).bind(resource,owner,expires,now).run();
  if(!claim.meta?.changes)return [];
  const readEnv={...env,syncRequestDeadline:deadline,vistosJobReadSessions:new Map()};
  const reads=[],limit=Math.max(1,Math.min(12,Math.trunc(maxBatches)||1));
  const canStart=()=>reads.length<limit&&clock()+10000<deadline;
  const read=async(entity,mode)=>{
    let result;
    try{result=await syncBatch(readEnv,{installation,entity,mode});}
    catch(error){result={status:'blocked',code:/^[a-z0-9_]+$/.test(error.code||'')?error.code:'vistos_operation_unavailable'};}
    reads.push({name:entity+':'+mode,...result});
    return !STOP_CODES.has(result.code)&&!result.joined;
  };
  try {
    const items=contract.entities?.ServiceListItem;
    const parentReads=items?.readVerified&&items.parentFilterVerified;
    const companies=contract.companyIds||[];
    if(!companies.length)return reads;
    const scope=companies.map(()=>'?').join(',');
    const pending=`(c.status IS NULL OR c.status<>'compared' OR COALESCE(json_extract(c.comparison_json,'$.parentFingerprint'),'')<>r.fingerprint)`;
    const join=`FROM vistos_source_records r LEFT JOIN vistos_sync_checkpoints c ON c.installation=r.installation AND c.entity='ServiceListItem' AND c.mode='parent:'||r.source_id
      WHERE r.installation=? AND r.entity='ServiceList' AND r.company_id IN (${scope})`;
    // Only the threshold controls whether another header page may be added.
    // Stop reading once that threshold is reached; the UI still calculates the
    // exact pending count independently for its progress display.
    const backlog=parentReads?await db.prepare(`SELECT COUNT(*) AS count FROM (SELECT 1 ${join} AND ${pending} LIMIT ${ITEM_BACKLOG_LIMIT})`).bind(installation,...companies).first():null;
    let recentRead=false;
    // Stop adding headers when their items fall behind; resume automatically once
    // the queue drains. This bounds the visible gap instead of growing it forever.
    if(contract.entities?.ServiceList?.readVerified&&Number(backlog?.count||0)<ITEM_BACKLOG_LIMIT&&canStart()) {
      const rules=contract.entities.ServiceList;
      const cp=await db.prepare("SELECT status,window_from,window_to FROM vistos_sync_checkpoints WHERE installation=? AND entity='ServiceList' AND mode='priority_backfill'").bind(installation).first();
      const refresh=recentJobsRefreshEnabled(rules)?await db.prepare("SELECT status,last_success_at FROM vistos_sync_checkpoints WHERE installation=? AND entity='ServiceList' AND mode='recent_refresh'").bind(installation).first():null;
      const planned=plannedJobsEnabled(rules)?await db.prepare("SELECT status,window_from,window_to FROM vistos_sync_checkpoints WHERE installation=? AND entity='ServiceList' AND mode='current_planned'").bind(installation).first():null;
      const currentDue=plannedJobsEnabled(rules)&&plannedJobsDue(planned,praguePlanningDay(now));
      const priorityDue=rules.priorityFilterVerified&&(cp?.status!=='compared'||cp.window_from!==rules.priorityWindow?.from||cp.window_to!==rules.priorityWindow?.to);
      const mode=recentJobsRefreshEnabled(rules)&&recentJobsRefreshDue(refresh,now)?'recent_refresh':currentDue?'current_planned':priorityDue?'priority_backfill':'initial_backfill';
      if(!await read('ServiceList',mode))return reads;
      recentRead=mode==='recent_refresh';
    }
    if(parentReads&&canStart()) {
      const staleBefore=new Date(clock()-86400000).toISOString();
      const history=await db.prepare("SELECT status FROM vistos_sync_checkpoints WHERE installation=? AND entity='ServiceList' AND mode='initial_backfill'").bind(installation).first();
      // While history is explicitly unfinished, keep daily refresh for current
      // jobs only. Pending/changed parents always retain the same age queue.
      const historyPending=history&&history.status!=='compared';
      // A changing recent window must not monopolize every header turn. Reserve
      // at most one existing batch slot, after items, without expanding any limit.
      const reserveHistory=recentRead&&historyPending&&reads.length+1<limit
        &&Number(backlog?.count||0)+VISTOS_DETAIL_PAGE_LIMIT<ITEM_BACKLOG_LIMIT;
      const day=praguePlanningDay(now);
      const staleScope=historyPending?' AND r.planned_start<=? AND r.planned_end>=?':'';
      // All unfinished parents, including changed fingerprints, share an age queue.
      // New parents use their import time; failed attempts rotate on updated_at.
      const {results:parents=[]}=await db.prepare(`SELECT r.source_id ${join} AND (${pending} OR (c.last_success_at<?${staleScope}))
        ORDER BY CASE WHEN ${pending} THEN 0 ELSE 1 END,COALESCE(NULLIF(c.updated_at,''),r.received_at,''),r.planned_day DESC,r.source_id DESC LIMIT ?`)
        .bind(installation,...companies,staleBefore,...(historyPending?[day,day]:[]),limit-reads.length-(reserveHistory?1:0)).all();
      for(const parent of parents) {
        if(!canStart())break;
        if(!await read('ServiceListItem','parent:'+parent.source_id))return reads;
      }
      // The initial backlog plus the maximum recent page is a conservative
      // bound even if every recent header changed. Item work can only drain it;
      // avoid another potentially long pending-parent join just to count again.
      if(reserveHistory&&canStart())await read('ServiceList','initial_backfill');
    } else if(items?.readVerified&&canStart())await read('ServiceListItem','initial_backfill');
    return reads;
  } finally {
    readEnv.vistosJobReadSessions.clear();
    await db.prepare('DELETE FROM vistos_sync_entity_locks WHERE resource=? AND owner=?').bind(resource,owner).run();
  }
}
