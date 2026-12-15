import {runOriginalArchiveSuite} from '../lib/vistos-original-r2-suite.mjs';
export const TEST_SCOPE='kai-32-synthetic-only';
export async function runOriginalR2Cloud(env) {
 if(env.TEST_SCOPE!==TEST_SCOPE||!env.RUN_ID?.startsWith('kai-32-'))throw Error('isolated_scope_required');
 const bucket=env.SYNTHETIC_R2,key='isolated-control/'+env.RUN_ID+'.json',old=await bucket.get(key);
 if(!old||old.size>16384)return;
 const control=await old.json();if(control.scope!==TEST_SCOPE||control.id!==env.RUN_ID||control.status!=='armed')return;
 const claimed=await bucket.put(key,JSON.stringify({...control,status:'running',startedAt:new Date().toISOString()}),
  {onlyIf:{etagMatches:old.etag},httpMetadata:{contentType:'application/json'}});
 if(!claimed)return;
 let report;try{report=await runOriginalArchiveSuite(bucket,{backend:'cloudflare-r2-worker'});}
 catch{report={failed:1,code:'isolated_suite_unavailable'};}
 await bucket.put(key,JSON.stringify({...control,status:report.failed?'failed':'complete',report,finishedAt:new Date().toISOString()}),
  {onlyIf:{etagMatches:claimed.etag},httpMetadata:{contentType:'application/json'}});
}
export default {async scheduled(_c,env,ctx){ctx.waitUntil(runOriginalR2Cloud(env));},
 async fetch(){return new Response('Not found',{status:404});}};
