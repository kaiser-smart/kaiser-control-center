// This is an advisory page-size calculation. Every actual request still uses
// the atomic shared limiter in fetchVistosExecute; concurrent consumers can only
// make a page stop safely, never let it exceed the configured budget.
export async function budgetedVistosPageSize(env,{requested,detailOnImport=false,reserveRequests=0,now=new Date().toISOString()}={}) {
  const maximum=Math.max(1,Math.min(detailOnImport?20:100,Math.trunc(requested)||100));
  const budget=Number(env.VISTOS_SHARED_REQUESTS_PER_MINUTE);
  if(!Number.isSafeInteger(budget)||budget<=0)return maximum;
  const fail=code=>{throw Object.assign(new Error(code),{code,status:code==='vistos_request_budget_exhausted'?429:503});};
  if(!env.DB_CORE)fail('vistos_budget_storage_missing');
  const resource=new URL(env.VISTOS_API_BASE_URL).origin,bucket=now.slice(0,16);
  const row=await env.DB_CORE.prepare('SELECT bucket,requests FROM vistos_request_budget WHERE resource=?').bind(resource).first();
  const used=row?.bucket===bucket?Number(row.requests):0;
  if(!Number.isSafeInteger(used)||used<0)fail('vistos_request_budget_unverified');
  const available=Math.max(0,budget-used);
  // One list request, plus a possible history anchor. Login has already consumed
  // its slot before this calculation. A detail page needs one slot per row.
  const overhead=1+Math.max(0,Math.trunc(reserveRequests)||0);
  if(available<overhead+(detailOnImport?1:0))fail('vistos_request_budget_exhausted');
  return detailOnImport?Math.min(maximum,available-overhead):maximum;
}
