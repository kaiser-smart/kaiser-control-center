import {getVistosPage,getVistosSchemaEntity,loginVistosExecute} from './vistos-execute-client.js';
import {vistosSchemaColumnNames} from './vistos-contacts-audit.js';
import {numericId} from './vistos-values.js';

// Metadata discovery never grants a source contract or reads business records.
export const VISTOS_DISCOVERY_ENTITIES=Object.freeze([
 'Company','DirectoryBranch','Contact','Contract','ContractRow','ServiceList','ServiceListItem',
 'InvoiceIssued','Payment','Vehicle','AnalysesIvo','DirectoryWithBranch',
 'Directory','c_AnalysesIvo','BusinessUnit'
]);
export const VISTOS_DISCOVERY_LIMITS=Object.freeze({catalogRows:1000,schemaFields:2000,deadlineMs:25000});
const EXCLUDE=/password|passwd|secret|token|cookie|authorization|credential/i;
const NAME=/^[A-Za-z0-9_]{1,160}$/;
function invalid(){return Object.assign(new Error('Invalid metadata discovery request'),{code:'vistos_discovery_query_invalid',status:400});}
function failure(stage,error){
 const status=[400,403,409,429,502,503,504].includes(error?.status)?error.status:502;
 return Object.assign(new Error('Vistos metadata discovery failed'),{
  code:'vistos_discovery_source_unavailable',status,stage,
  upstreamStatus:Number.isSafeInteger(error?.upstreamStatus)&&error.upstreamStatus>=100&&error.upstreamStatus<=599?error.upstreamStatus:null
 });
}
export function vistosDiscoveryQuery(params){
 const view=params.get('view');
 if(!['schema','catalog'].includes(view))throw invalid();
 const allowed=view==='schema'?['view','entity']:['view'];
 for(const key of params.keys())if(!allowed.includes(key)||params.getAll(key).length!==1)throw invalid();
 const entity=params.get('entity');
 if(view==='schema'&&!VISTOS_DISCOVERY_ENTITIES.includes(entity))throw invalid();
 return {view,entity:view==='schema'?entity:null};
}
export async function auditVistosApiDiscovery(env,options){
 const {view,entity}=vistosDiscoveryQuery(new URLSearchParams(Object.entries(options||{}).filter(([,v])=>v!==null&&v!==undefined)));
 const readEnv={...env,VISTOS_EXACT_DECIMALS:true,VISTOS_REQUIRE_SHARED_BUDGET:true,
  syncRequestDeadline:Math.min(Date.now()+VISTOS_DISCOVERY_LIMITS.deadlineMs,Number(env.syncRequestDeadline)||Infinity)};
 const call=async(stage,fn)=>{try{return await fn();}catch(error){throw failure(stage,error);}};
 const base={testedAt:new Date().toISOString(),view,entity,readOnly:true,metadataOnly:true,
  writesBusinessData:false,writesVistos:false,writeReady:false,sourceDataVerified:false,completeImport:false,
  contractChanged:false,budgetAccounting:true};
 const session=await call('login',()=>loginVistosExecute(readEnv));
 if(view==='catalog'){
  const page=await call('catalog',()=>getVistosPage(readEnv,session,'DbObject',['Id','Name','EntityName','TableName'],null,0,VISTOS_DISCOVERY_LIMITS.catalogRows));
  if(page.rows.length>VISTOS_DISCOVERY_LIMITS.catalogRows)throw failure('catalog',null);
  const seen=new Set(),objects=[];
  for(const row of page.rows){
   const id=numericId(row.Id);
   if(!id||seen.has(id))throw failure('catalog',null);
   seen.add(id);
   const item={id};
   for(const key of ['Name','EntityName','TableName']){
    const value=row[key];
    if(value===null||value===undefined)continue;
    // Technical identifiers only. No captions or arbitrary provider values leave this endpoint.
    if(typeof value!=='string'||value.length>200||!/^[A-Za-z0-9_.]+$/.test(value))throw failure('catalog',null);
    if(!EXCLUDE.test(value))item[key]=value;
   }
   if(Object.keys(item).length>1)objects.push(item);
  }
  const countsVerified=page.countEvidence?.totalReported===true&&page.countEvidence?.filteredReported===true
   &&Number.isSafeInteger(page.total)&&Number.isSafeInteger(page.filtered)&&page.total>=0&&page.filtered>=0&&page.total===page.filtered;
  return {...base,status:'metadata_read',objects,rowsRead:page.rows.length,
   total:countsVerified?page.total:null,catalogComplete:countsVerified&&page.rows.length===page.filtered,
   sourceCatalogCountsVerified:countsVerified};
 }
 const schema=await call('schema',()=>getVistosSchemaEntity(readEnv,session,entity));
 const declared=schema?.data?.EntityName??schema?.EntityName??null;
 if(declared!==null&&declared!==entity)throw failure('schema',null);
 const names=vistosSchemaColumnNames(schema);
 if(names.length>VISTOS_DISCOVERY_LIMITS.schemaFields||names.some(name=>typeof name!=='string'||!NAME.test(name)))throw failure('schema',null);
 const fields=names.filter(name=>!EXCLUDE.test(name));
 return {...base,status:fields.length?'schema_read':'schema_empty',entityDeclarationVerified:declared===entity,
  fields,fieldCount:fields.length,redactedFields:names.length-fields.length,hasId:fields.includes('Id')};
}
