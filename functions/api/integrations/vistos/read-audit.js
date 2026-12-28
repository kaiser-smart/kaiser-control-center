import {json,requireAdmin} from '../../../_lib/auth.js';
import {auditVistosRead} from '../../../_lib/vistos-read-audit.js';
import {auditVistosApiDiscovery,vistosDiscoveryQuery} from '../../../_lib/vistos-api-discovery.js';
export async function onRequestGet({request,env}) {
  const auth=await requireAdmin(env,request);if(auth.response)return auth.response;
  const url=new URL(request.url);
  try {
    if(url.searchParams.has('view'))return json(await auditVistosApiDiscovery(env,vistosDiscoveryQuery(url.searchParams)));
    return json(await auditVistosRead(env,{entity:url.searchParams.get('entity')||'ServiceList',id:url.searchParams.get('id'),start:Number(url.searchParams.get('start')||0),
      modifiedFrom:url.searchParams.get('modifiedFrom'),modifiedTo:url.searchParams.get('modifiedTo'),parentId:url.searchParams.get('parentId'),planningDay:url.searchParams.get('planningDay')}));
  }catch(error){return json({error:'Čtecí kontrola Vistosu se nezdařila.',code:/^[a-z0-9_]+$/.test(error.code||'')?error.code:'read_audit_unavailable',upstreamStatus:error.upstreamStatus||null,...(['login','schema','catalog'].includes(error.stage)?{stage:error.stage}:{})},error.status||503);}
}
