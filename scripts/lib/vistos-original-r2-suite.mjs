import {archiveVistosOriginal,inspectVistosOriginal,originalBytesSha256,VISTOS_ORIGINAL_LIMITS} from '../../functions/_lib/vistos-original-file-store.js';
export async function runOriginalArchiveSuite(bucket,{backend='memory-ci',large=true}={}) {
 const cases=[],metrics={putCalls:0,getCalls:0,largestSyntheticBytes:0},startedAt=new Date().toISOString();
 const equal=(a,b)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Object.assign(Error('assertion_failed'),{code:'assertion_failed'});};
 const check=v=>equal(Boolean(v),true);
 const rejected=async(fn,code)=>{let actual;try{await fn();}catch(e){actual=e.code;check(!e.message.includes('PRIVATE'));}equal(actual,code);};
 const bytes=()=>new TextEncoder().encode('Id,Amount\n101,12.30\n');
 const wrapper=fault=>({async put(key,body,options){
  metrics.putCalls++;if(fault.beforePut)fault.beforePut();
  const kind=key.startsWith('vistos-originals/')?'original':'manifest';
  if(fault.before===kind){fault.before=null;throw Error('SYNTHETIC_PRIVATE_FAILURE');}
  const out=await bucket.put(key,body,options);
  if(fault.after===kind){fault.after=null;throw Error('SYNTHETIC_PRIVATE_LOST_REPLY');}
  return out;
 },async get(key){metrics.getCalls++;const kind=key.startsWith('vistos-originals/')?'original':'manifest';
  if(fault.read===kind){fault.read=null;throw Error('SYNTHETIC_PRIVATE_READ_FAILURE');}
  return bucket.get(key);
 }});
 const context=()=>({installation:'synthetic-case-'+cases.length,entity:'Payment',scopeRevision:'synthetic-scope-v1',
  scope:{companyIds:['1'],range:{from:'2026-01-01',to:'2027-01-01'}},format:'csv',sourceExportedAt:'2026-12-01T10:00:00',
  originalName:'synthetic.csv',actor:'SYNTHETIC_ACTOR_A'});
 const run=async(name,fn)=>{const at=Date.now(),ctx=context();try{await fn(ctx);cases.push({name,ok:true,elapsedMs:Date.now()-at});}
  catch(e){cases.push({name,ok:false,code:/^[a-z0-9_]+$/.test(e.code||'')?e.code:'isolated_r2_probe_failed',elapsedMs:Date.now()-at});}};
 const store=(ctx,body=bytes(),fault={})=>archiveVistosOriginal(wrapper(fault),{context:ctx,bytes:body});
 const inspect=(ctx,r)=>inspectVistosOriginal(wrapper({}),{context:ctx,sha256:r.sha256,byteLength:r.byteLength});
 await run('original_bytes_checksum_and_manifest',async ctx=>{
  const body=bytes(),r=await store(ctx,body),m=await inspect(ctx,r);
  equal(r.sha256,await originalBytesSha256(body));equal(r.status,'verified');equal(r.importReady,false);
  equal(m.firstUpload.originalName,ctx.originalName);equal(m.firstUpload.actor,ctx.actor);
  equal(m.scope,ctx.scope);equal(m.sourceExportedAt,ctx.sourceExportedAt);equal(m.formatVerified,false);
  const object=await bucket.get(r.originalKey);check(object.checksums?.sha256);
  equal([...new Uint8Array(object.checksums.sha256)].map(v=>v.toString(16).padStart(2,'0')).join(''),r.sha256);
 });
 await run('repeat_preserves_first_name_actor_and_timestamp',async ctx=>{
  const first=await store(ctx),before=await inspect(ctx,first);
  const again=await store({...ctx,originalName:'renamed.csv',actor:'SYNTHETIC_ACTOR_B'});
  equal(again.reused,true);equal(again.manifestKey,first.manifestKey);
  equal(await inspect(ctx,again),before);
 });
 await run('changed_bytes_get_distinct_identity',async ctx=>{
  const a=await store(ctx),b=await store(ctx,new TextEncoder().encode('Id,Amount\n101,99.00\n'));
  check(a.sha256!==b.sha256);check(a.originalKey!==b.originalKey);check(a.manifestKey!==b.manifestKey);
 });
 await run('installation_entity_and_full_scope_are_isolated',async ctx=>{
  const variants=[ctx,{...ctx,installation:ctx.installation+'-other'},{...ctx,entity:'Company'},
   {...ctx,scope:{...ctx.scope,companyIds:['2']}},{...ctx,scope:{...ctx.scope,range:{from:'2025-01-01',to:'2027-01-01'}}}];
  const keys=[];for(const c of variants)keys.push((await store(c)).manifestKey);
  equal(new Set(keys).size,variants.length);
 });
 await run('snapshot_blocks_caller_mutation',async ctx=>{
  const body=bytes(),expected=await originalBytesSha256(body),oldName=ctx.originalName;
  const r=await store(ctx,body,{beforePut:()=>{body.fill(0);ctx.originalName='mutated.csv';}});
  equal(r.sha256,expected);equal((await inspect(ctx,r)).firstUpload.originalName,oldName);
 });
 await run('lost_original_reply_is_resolved_by_restore',async ctx=>{
  const r=await store(ctx,bytes(),{after:'original'});equal(r.status,'verified');equal(r.recoveredByReadback,true);
 });
 await run('lost_manifest_reply_is_resolved_by_readback',async ctx=>{
  const r=await store(ctx,bytes(),{after:'manifest'});equal(r.status,'verified');equal(r.recoveredByReadback,true);
 });
 await run('failed_original_creates_no_verified_manifest',async ctx=>{
  await rejected(()=>store(ctx,bytes(),{before:'original'}),'vistos_original_not_confirmed');
  const r=await store(ctx);equal(r.reused,false);
 });
 await run('manifest_failure_retains_original_provenance_for_retry',async ctx=>{
  await rejected(()=>store(ctx,bytes(),{before:'manifest'}),'vistos_original_manifest_not_confirmed');
  const r=await store({...ctx,originalName:'retry.csv',actor:'SYNTHETIC_ACTOR_B'}),m=await inspect(ctx,r);
  equal(m.firstUpload.originalName,'synthetic.csv');equal(m.firstUpload.actor,'SYNTHETIC_ACTOR_A');
 });
 await run('unavailable_original_read_stays_unverified',async ctx=>{
  await rejected(()=>store(ctx,bytes(),{read:'original'}),'vistos_original_read_unverified');
  equal((await store(ctx)).status,'verified');
 });
 await run('unavailable_manifest_read_stays_unverified',async ctx=>{
  await rejected(()=>store(ctx,bytes(),{read:'manifest'}),'vistos_original_manifest_unverified');
  equal((await store(ctx)).reused,true);
 });
 await run('corrupt_original_is_not_overwritten',async ctx=>{
  const r=await store(ctx),object=await bucket.get(r.originalKey),bad=new Uint8Array(await object.arrayBuffer());bad[0]^=1;
  await bucket.put(r.originalKey,bad,{customMetadata:object.customMetadata});
  await rejected(()=>store(ctx),'vistos_original_integrity_conflict');
  equal(await originalBytesSha256(await (await bucket.get(r.originalKey)).arrayBuffer()),await originalBytesSha256(bad));
 });
 await run('malformed_manifest_is_not_overwritten',async ctx=>{
  const r=await store(ctx);await bucket.put(r.manifestKey,'SYNTHETIC_BAD_JSON');
  await rejected(()=>store(ctx),'vistos_original_manifest_conflict');
  equal(await (await bucket.get(r.manifestKey)).text(),'SYNTHETIC_BAD_JSON');
 });
 await run('manifest_cannot_claim_import_ready_or_extra_authority',async ctx=>{
  const r=await store(ctx),m=await inspect(ctx,r);m.importReady=true;
  await bucket.put(r.manifestKey,JSON.stringify(m));
  await rejected(()=>store(ctx),'vistos_original_manifest_conflict');
 });
 await run('invalid_context_and_oversize_fail_before_storage',async ctx=>{
  const puts=metrics.putCalls,gets=metrics.getCalls;
  for(const patch of [{installation:''},{scope:{companyIds:[undefined]}},{originalName:'../unsafe.csv'},{sourceExportedAt:undefined}])
   await rejected(()=>store({...ctx,...patch}),'vistos_original_context_invalid');
  await rejected(()=>store(ctx,new Uint8Array(VISTOS_ORIGINAL_LIMITS.bytes+1)),'vistos_original_size_limit');
  equal(metrics.putCalls,puts);equal(metrics.getCalls,gets);
 });
 await run('parallel_uploads_share_one_immutable_manifest',async ctx=>{
  const results=await Promise.all([store(ctx),store({...ctx,originalName:'parallel.csv',actor:'SYNTHETIC_ACTOR_B'})]);
  equal(results[0].manifestKey,results[1].manifestKey);
  const a=await inspect(ctx,results[0]),b=await inspect(ctx,results[1]);equal(a,b);
  check(['synthetic.csv','parallel.csv'].includes(a.firstUpload.originalName));
 });
 if(large)await run('bounded_17901556_byte_synthetic_roundtrip',async ctx=>{
  const body=new Uint8Array(17901556);body.fill(90);metrics.largestSyntheticBytes=body.byteLength;
  const r=await store({...ctx,originalName:'synthetic-large.xlsx',format:'xlsx'},body);
  equal(r.byteLength,body.byteLength);equal(r.sha256,await originalBytesSha256(body));
 });
 return {version:'vistos-original-r2-proof-v1',backend,synthetic:true,productionVerified:false,startedAt,
  finishedAt:new Date().toISOString(),passed:cases.filter(c=>c.ok).length,failed:cases.filter(c=>!c.ok).length,cases,metrics,
  limitations:{fileLimitBytes:VISTOS_ORIGINAL_LIMITS.bytes,bufferedUpload:true,formatVerified:false,sourceCoverageVerified:false}};
}
