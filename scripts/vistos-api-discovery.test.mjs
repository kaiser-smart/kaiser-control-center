import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createSessionCookie} from '../functions/_lib/auth.js';
import {onRequestGet} from '../functions/api/integrations/vistos/read-audit.js';
import {auditVistosApiDiscovery,vistosDiscoveryQuery,VISTOS_DISCOVERY_ENTITIES,VISTOS_DISCOVERY_LIMITS} from '../functions/_lib/vistos-api-discovery.js';
import {VISTOS_MODULE_ENTITIES} from '../functions/_lib/vistos-module-registry.js';

const envBase={VISTOS_API_BASE_URL:'https://synthetic.example.test',VISTOS_API_USERNAME:'fixture',VISTOS_API_PASSWORD:'fixture'};
async function fixture(options,run){
 const saved=globalThis.fetch,calls=[],budgets=[];let budget=0;
 const env={...envBase,VISTOS_SHARED_REQUESTS_PER_MINUTE:'60',DB_CORE:{prepare(sql){
  assert.match(sql,/^INSERT INTO vistos_request_budget/); // Only budget accounting may write.
  return {bind(...args){budgets.push(args);return this;},async run(){return {meta:{changes:++budget>(options.budget??Infinity)?0:1}};}};
 }}};
 globalThis.fetch=async(url,init)=>{
  assert.equal(new URL(url).origin,'https://synthetic.example.test');
  const body=JSON.parse(init.body),method=Object.keys(body).find(k=>['LoginParam','GetSchemaEntity','GetPageParam','RefreshAuthTokenParam'].includes(k));
  assert.ok(method,'No business detail or mutation method');calls.push({method,payload:body[method],signal:init.signal});
  if(method==='RefreshAuthTokenParam')return Response.json({status:'OK'});
  if(options.refresh&&method==='GetSchemaEntity'&&(options.refresh==='always'||calls.filter(c=>c.method==='GetSchemaEntity').length===1))return Response.json({status:'Unauthenticated'},{status:214});
  if(options.fail===method)return Response.json({status:'Failed',message:'NEVER_DISCLOSE private@example.test',exception:'NEVER_DISCLOSE'},{status:options.failHttpStatus??220});
  if(method==='LoginParam')return Response.json({status:'OK'},{headers:{'Set-Cookie':'VistosAccessToken=fixture; Path=/'}});
  if(method==='GetSchemaEntity')return Response.json({status:'OK',data:{
   EntityName:options.declared??body[method].EntityName,
   Columns:(options.fields??['Id','Modified','Password','API_TOKEN','Name']).map(ColumnName=>({ColumnName})),
   exampleValue:'NEVER_DISCLOSE'
  }});
  const p=body[method];
  assert.equal(p.EntityName,'DbObject');assert.equal(p.Start,0);assert.equal(p.Length,1000);assert.equal(p.Filter,undefined);
  assert.deepEqual(p.Columns.map(c=>c.ColumnName),['Id','Name','EntityName','TableName']);
  const data={data:options.rows??[{Id:1,Name:'SyntheticEntity',Caption:'NEVER_DISCLOSE',Amount:'999.99',Email:'private@example.test'}]};
  if(!options.omitCounts){data.recordsTotal=options.total??1;data.recordsFiltered=options.filtered??data.recordsTotal;}
  return Response.json({status:'OK',data});
 };
 try{return await run(env,calls,budgets);}finally{globalThis.fetch=saved;}
}
test('schema-only discovers allowlisted fields without reading records or granting import',async()=>{
 await fixture({},async(env,calls,budgets)=>{
  const report=await auditVistosApiDiscovery(env,{view:'schema',entity:'Payment'});
  assert.deepEqual(calls.map(c=>c.method),['LoginParam','GetSchemaEntity']);assert.equal(budgets.length,2);
  assert.equal(report.entityDeclarationVerified,true);assert.equal(report.hasId,true);
  assert.deepEqual(report.fields,['Id','Modified','Name']);assert.equal(report.redactedFields,2);
  for(const key of ['writeReady','sourceDataVerified','completeImport','contractChanged','writesBusinessData','writesVistos'])assert.equal(report[key],false);
  assert.equal(report.metadataOnly,true);assert.ok(!JSON.stringify(report).includes('NEVER_DISCLOSE'));
 });
});
test('all module entities have schema discovery; source metadata names are not aliases',()=>{
 for(const item of VISTOS_MODULE_ENTITIES)assert.ok(VISTOS_DISCOVERY_ENTITIES.includes(item.entity));
 assert.ok(VISTOS_DISCOVERY_ENTITIES.includes('Directory'));assert.ok(VISTOS_DISCOVERY_ENTITIES.includes('c_AnalysesIvo'));
 assert.deepEqual(vistosDiscoveryQuery(new URLSearchParams('view=schema&entity=Directory')),{view:'schema',entity:'Directory'});
});
test('schema mismatch, invalid identifiers and excessive fields fail closed',async()=>{
 for(const options of [{declared:'OtherEntity'},{fields:['Id','bad.field']},{fields:Array.from({length:2001},(_,i)=>'Field'+i)}]){
  await fixture(options,async(env)=>{await assert.rejects(auditVistosApiDiscovery(env,{view:'schema',entity:'Payment'}),e=>e.stage==='schema'&&e.code==='vistos_discovery_source_unavailable');});
 }
 await fixture({fields:[]},async(env)=>{const r=await auditVistosApiDiscovery(env,{view:'schema',entity:'Payment'});assert.equal(r.status,'schema_empty');assert.equal(r.hasId,false);});
});
test('request validation rejects injection, duplicate and business-query parameters before login',async()=>{
 for(const query of ['view=schema','view=schema&entity=Unknown','view=schema&entity=Payment&entity=Vehicle',
  'view=catalog&view=catalog','view=catalog&entity=Payment','view=schema&entity=Payment&start=0',
  'view=schema&entity=Payment&id=1','view=schema&entity=Payment&columns=Amount','view=other',
  'view=schema&entity=Payment%3BDELETE','view=schema&entity=Payment&modifiedFrom=2026-01-01']){
  assert.throws(()=>vistosDiscoveryQuery(new URLSearchParams(query)),e=>e.status===400);
 }
 await fixture({},async(env,calls)=>{
  await assert.rejects(auditVistosApiDiscovery(env,{view:'schema',entity:'Unknown'}),e=>e.status===400);
  assert.equal(calls.length,0);
 });
});
test('catalog reads one bounded metadata page and never returns arbitrary source values',async()=>{
 await fixture({},async(env,calls)=>{
  const r=await auditVistosApiDiscovery(env,{view:'catalog'});
  assert.deepEqual(calls.map(c=>c.method),['LoginParam','GetPageParam']);
  assert.deepEqual(r.objects,[{id:'1',Name:'SyntheticEntity'}]);
  assert.equal(r.catalogComplete,true);assert.equal(r.sourceCatalogCountsVerified,true);
  for(const forbidden of ['NEVER_DISCLOSE','999.99','private@example.test'])assert.ok(!JSON.stringify(r).includes(forbidden));
  assert.equal(r.sourceDataVerified,false);
 });
});
test('catalog cap or missing/inconsistent counts never imply complete discovery',async()=>{
 for(const options of [{total:1001},{omitCounts:true},{total:2,filtered:1}]){
  await fixture(options,async(env,calls)=>{
   const r=await auditVistosApiDiscovery(env,{view:'catalog'});assert.equal(r.catalogComplete,false);
   assert.equal(calls.filter(c=>c.method==='GetPageParam').length,1);
   if(options.omitCounts||options.filtered)assert.equal(r.total,null);
  });
 }
});
test('catalog rejects duplicate IDs, wrong types, leaked values and overlong pages',async()=>{
 for(const rows of [[{Id:1,Name:'Entity'},{Id:1,Name:'Other'}],[{Id:0,Name:'Entity'}],
  [{Id:1,Name:'private@example.test'}],[{Id:1,Name:{nested:'NEVER_DISCLOSE'}}],
  Array.from({length:1001},(_,i)=>({Id:i+1,Name:'Entity'}))]){
  await fixture({rows},async(env)=>{await assert.rejects(auditVistosApiDiscovery(env,{view:'catalog'}),e=>e.stage==='catalog');});
 }
});
test('errors identify login/schema/catalog without disclosing upstream body',async()=>{
 for(const [view,method,stage] of [['schema','LoginParam','login'],['schema','GetSchemaEntity','schema'],['catalog','GetPageParam','catalog']])for(const failHttpStatus of [220,200]){
  await fixture({fail:method,failHttpStatus},async(env,calls)=>{
   await assert.rejects(auditVistosApiDiscovery(env,{view,...(view==='schema'?{entity:'Payment'}:{})}),e=>{
    assert.equal(e.stage,stage);assert.equal(e.upstreamStatus,failHttpStatus);assert.equal(e.code,'vistos_discovery_source_unavailable');
    assert.ok(!JSON.stringify(e).includes('NEVER_DISCLOSE'));assert.ok(!e.message.includes('private@'));return true;
   });
   assert.equal(calls.at(-1).method,method);
  });
 }
});
test('missing budget or exhausted shared budget stops before further source calls',async()=>{
 await fixture({},async(_env,calls)=>{
  await assert.rejects(auditVistosApiDiscovery(envBase,{view:'schema',entity:'Payment'}),e=>e.stage==='login');assert.equal(calls.length,0);
 });
 await fixture({budget:1},async(env,calls)=>{
  await assert.rejects(auditVistosApiDiscovery(env,{view:'schema',entity:'Payment'}),e=>e.stage==='schema'&&e.status===429);
  assert.deepEqual(calls.map(c=>c.method),['LoginParam']);
 });
});
test('an already expired deadline stops before contacting Vistos',async()=>{
 await fixture({},async(env,calls)=>{
  await assert.rejects(auditVistosApiDiscovery({...env,syncRequestDeadline:Date.now()-1},{view:'schema',entity:'Payment'}),e=>e.stage==='login');
  assert.equal(calls.length,0);assert.equal(VISTOS_DISCOVERY_LIMITS.deadlineMs,25000);
 });
});
test('existing admin protection runs before both metadata views',async()=>{
 await fixture({},async(_env,calls)=>{
  for(const view of ['schema&entity=Payment','catalog']){
   const request=new Request('https://app.example.test/api/integrations/vistos/read-audit?view='+view);
   assert.equal((await onRequestGet({request,env:{}})).status,401);
   const user={id:'fixture-denied',role:'ridic',active:true,status:'active'};
   const env={AUTH_SESSION_SECRET:'synthetic-session-secret',AUTH_USERS_JSON:JSON.stringify([user])};
   const cookie=(await createSessionCookie(env,user)).split(';')[0];
   assert.equal((await onRequestGet({env,request:new Request(request.url,{headers:{Cookie:cookie}})})).status,403);
  }
  assert.equal(calls.length,0);
 });
});

test('expired source sessions allow one bounded refresh and preserve shared request accounting',async()=>{
 for(const refresh of ['once','always']){
  await fixture({refresh},async(env,calls,budgets)=>{
   if(refresh==='once')assert.equal((await auditVistosApiDiscovery(env,{view:'schema',entity:'Payment'})).status,'schema_read');
   else await assert.rejects(auditVistosApiDiscovery(env,{view:'schema',entity:'Payment'}),e=>e.stage==='schema'&&e.upstreamStatus===214);
   assert.deepEqual(calls.map(c=>c.method),['LoginParam','GetSchemaEntity','RefreshAuthTokenParam','GetSchemaEntity']);
   assert.equal(budgets.length,4);
  });
 }
});
