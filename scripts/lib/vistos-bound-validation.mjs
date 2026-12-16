import {fingerprint} from '../../functions/_lib/vistos-values.js';

// Private composition reference. Services are trusted server imports, NEVER upload input.
// No env/binding/route lookup, storage write, staging token or authorization grant.
export const BOUND_VALIDATION_LIMITS=Object.freeze({bytes:20000000,inputBytes:100000,
 schemaBytes:65536,scopeBytes:4096,optionsBytes:8192,manifestBytes:16384,reportBytes:262144});
const enc=new TextEncoder(),HASH=/^[a-f0-9]{64}$/,REV=/^[a-f0-9]{40}$/;
const ENTITY=/^[A-Za-z][A-Za-z0-9_]{0,127}$/,CODE=/^[a-z][a-z0-9_]{0,127}$/;
class BindingFailure extends Error {constructor(code){super(code);this.code=code;}}
const fail=code=>{throw new BindingFailure(code);};
const own=(x,k)=>Object.hasOwn(x,k);
const plain=x=>x&&typeof x==='object'&&!Array.isArray(x)&&[Object.prototype,null].includes(Object.getPrototypeOf(x));
const positive=(x,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(x)&&x>0&&x<=max;
const nonnegative=(x,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(x)&&x>=0&&x<=max;
const token=x=>typeof x==='string'&&x.length>0&&enc.encode(x).length<=256&&!/[\u0000-\u001f]/.test(x);
const filename=x=>token(x)&&enc.encode(x).length<=255&&!/[\\/]/.test(x);
const instant=x=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
function snapshot(value,limit,code) {
 const seen=new Set();let nodes=0;
 function visit(v,depth=0){
  if(++nodes>50000||depth>16)fail(code);
  if(v===null||typeof v==='boolean')return;
  if(typeof v==='number'){if(!Number.isFinite(v))fail(code);return;}
  if(typeof v==='string'){if(v.length>100000)fail(code);return;}
  if(!Array.isArray(v)&&!plain(v)||seen.has(v))fail(code);
  const keys=Reflect.ownKeys(v);if(keys.length>1001)fail(code);
  if(Array.isArray(v)&&(keys.length!==v.length+1||keys.some(k=>k!=='length'&&(!/^(0|[1-9][0-9]*)$/.test(String(k))||Number(k)>=v.length))))fail(code);
  seen.add(v);
  for(const key of keys){
   if(Array.isArray(v)&&key==='length')continue;
   if(typeof key!=='string')fail(code);
   const d=Object.getOwnPropertyDescriptor(v,key);
   if(!d.enumerable||!own(d,'value'))fail(code);
   visit(d.value,depth+1);
  }
  seen.delete(v);
 }
 visit(value);const text=JSON.stringify(value);
 if(enc.encode(text).length>limit)fail(code);
 return JSON.parse(text);
}
function jsonScope(v,depth=0){
 if(depth>8)return false;
 if(v===null||typeof v==='string'||typeof v==='boolean')return true;
 if(typeof v==='number')return Number.isSafeInteger(v);
 if(Array.isArray(v))return v.length<=100&&v.every(x=>jsonScope(x,depth+1));
 return plain(v)&&Object.keys(v).length<=100&&Object.values(v).every(x=>jsonScope(x,depth+1));
}
function options(input) {
 if(!plain(input)||Object.keys(input).some(k=>!['context','sha256','byteLength','schema','decoderOptions','validationOptions'].includes(k)))fail('binding_options_invalid');
 const c=input.context,d=input.decoderOptions,v=input.validationOptions,s=input.schema;
 if(!plain(c)||Object.keys(c).length!==8||Object.keys(c).some(k=>!['installation','entity','scopeRevision','scope','originalName','actor','format','sourceExportedAt'].includes(k))
  ||!token(c.installation)||!ENTITY.test(c.entity||'')||!token(c.scopeRevision)||!filename(c.originalName)||!token(c.actor)
  ||!plain(c.scope)||!jsonScope(c.scope)||!Object.keys(c.scope).length||enc.encode(JSON.stringify(c.scope)).length>BOUND_VALIDATION_LIMITS.scopeBytes
  ||!['csv','xlsx'].includes(c.format)||!(c.sourceExportedAt===null||token(c.sourceExportedAt)))fail('binding_context_invalid');
 if(!HASH.test(input.sha256||'')||!positive(input.byteLength,BOUND_VALIDATION_LIMITS.bytes))fail('binding_original_identity_invalid');
 if(!plain(s)||s.verified!==true||s.entity!==c.entity||!token(s.revision)||!Array.isArray(s.fields)||!positive(s.fields.length,250)
  ||enc.encode(JSON.stringify(s)).length>BOUND_VALIDATION_LIMITS.schemaBytes)fail('binding_schema_invalid');
 if(!plain(d)||!plain(v)||enc.encode(JSON.stringify(d)).length>BOUND_VALIDATION_LIMITS.optionsBytes
  ||enc.encode(JSON.stringify(v)).length>BOUND_VALIDATION_LIMITS.optionsBytes||v.format!==c.format||v.entity!==c.entity
  ||Object.keys(v).some(k=>!['format','entity','sheetName','headerRow','limits'].includes(k)))fail('binding_options_invalid');
 if(c.format==='csv'){
  if(d.format!=='csv'||![',',';','\t'].includes(d.delimiter)||!['utf-8','utf-16le','utf-16be','windows-1250'].includes(d.encoding)
   ||Object.keys(d).some(k=>!['format','delimiter','encoding','limits'].includes(k))||v.sheetName!==undefined||v.headerRow!==undefined&&v.headerRow!==1)fail('binding_options_invalid');
 }else if(typeof d.sheetName!=='string'||!d.sheetName||d.sheetName.length>31||d.sheetName!==v.sheetName
   ||Object.keys(d).some(k=>!['sheetName','limits'].includes(k))||v.headerRow!==undefined&&!positive(v.headerRow,1048576))fail('binding_options_invalid');
 for(const cfg of [d,v])if(cfg.limits!==undefined&&(!plain(cfg.limits)||Object.keys(cfg.limits).length>30||Object.values(cfg.limits).some(x=>!positive(x,1000000000))))fail('binding_options_invalid');
 return {c,d,v,s};
}
async function sha256(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');}
function projectReport(raw) {
 const r=snapshot(raw,BOUND_VALIDATION_LIMITS.reportBytes,'binding_report_invalid');
 const fields=['pages','observedRows','sourceRows','preambleRows','emptyRows','dataRows','footerRows','uniqueSourceIds','duplicateOccurrences','duplicateIdentities'];
 if(r.version!=='vistos-file-validation-v1'||!['incomplete','rejected','validated_for_review'].includes(r.status)
  ||['parseComplete','validationPassed','checkedToEOF'].some(k=>typeof r[k]!=='boolean')
  ||r.writeReady!==false||r.canStage!==false||r.fileIdentityVerified!==false||r.sourceCoverageVerified!==false
  ||!plain(r.summary)||fields.some(k=>!nonnegative(r.summary[k],1000000000))||!nonnegative(r.sourceBytes,BOUND_VALIDATION_LIMITS.bytes)
  ||!plain(r.issueCounts)||!nonnegative(r.issueCounts.error,1000000000)||!nonnegative(r.issueCounts.warning,1000000000)
  ||!plain(r.issueCounts.byCode)||Object.keys(r.issueCounts.byCode).length>512
  ||Object.entries(r.issueCounts.byCode).some(([k,n])=>!CODE.test(k)||!positive(n,1000000000))
  ||!Array.isArray(r.issues)||r.issues.length>200)fail('binding_report_invalid');
 if(r.parseComplete&&!r.checkedToEOF||r.validationPassed!==(r.parseComplete&&r.issueCounts.error===0&&r.summary.dataRows>0)
  ||(r.status==='validated_for_review')!==r.validationPassed)fail('binding_report_invalid');
 const positions=['recordNumber','rowNumber','startLine','endLine','columnNumber'];
 const pos=p=>{
  if(!plain(p)||Object.keys(p).some(k=>!positions.includes(k)||!positive(p[k],1000000000)))fail('binding_report_invalid');
  return {...p};
 };
 const issues=r.issues.map(i=>{
  if(!plain(i)||!['error','warning'].includes(i.severity)||!CODE.test(i.code||''))fail('binding_report_invalid');
  const out={severity:i.severity,code:i.code};
  for(const k of positions)if(own(i,k)){if(!positive(i[k],1000000000))fail('binding_report_invalid');out[k]=i[k];}
  if(own(i,'firstPosition'))out.firstPosition=pos(i.firstPosition);
  return out;
 });
 if(Object.values(r.issueCounts.byCode).reduce((a,b)=>a+b,0)!==r.issueCounts.error+r.issueCounts.warning
  ||r.issueCounts.truncated!==(r.issueCounts.error+r.issueCounts.warning>issues.length))fail('binding_report_invalid');
 return {version:r.version,status:r.status,parseComplete:r.parseComplete,validationPassed:r.validationPassed,
  checkedToEOF:r.checkedToEOF,sourceBytes:r.sourceBytes,summary:Object.fromEntries(fields.map(k=>[k,r.summary[k]])),
  issueCounts:{error:r.issueCounts.error,warning:r.issueCounts.warning,byCode:{...r.issueCounts.byCode},truncated:r.issueCounts.truncated},
  issues,writeReady:false,canStage:false,fileIdentityVerified:false,sourceCoverageVerified:false};
}
/**
 * bucket and services MUST be supplied by trusted server composition after auth.
 * Results are private, ephemeral evidence, not signed or durable publish tokens.
 */
export async function validateBoundVistosOriginal(bucket,input,services) {
 const out={version:'vistos-bound-validation-v1',status:'incomplete',bindingComplete:false,originalBytesVerified:false,
  validationPassed:false,importReady:false,writeReady:false,canStage:false,authorizationVerified:false,
  sourceCoverageVerified:false,durable:false,issues:[],original:null,profile:null,validation:null,validationSha256:null,bindingSha256:null};
 let phase='options';
 try{
  const args=snapshot(input,BOUND_VALIDATION_LIMITS.inputBytes,'binding_options_invalid'),{c,d,v,s}=options(args);
  if(!bucket||typeof bucket.get!=='function'||!services||['inspectOriginal','readCsv','readXlsx','validateFile'].some(k=>typeof services[k]!=='function'))fail('binding_services_invalid');
  const revisions=snapshot(services.revisions,2048,'binding_services_invalid');
  if(!plain(revisions)||Object.keys(revisions).length!==4||['original','csv','xlsx','validator'].some(k=>!REV.test(revisions[k]||'')))fail('binding_services_invalid');
  // Capture trusted imports before the first await; caller mutations cannot switch them.
  const inspect=services.inspectOriginal,decode=c.format==='csv'?services.readCsv:services.readXlsx,validate=services.validateFile;
  const namespace=await fingerprint({installation:c.installation,entity:c.entity,scopeRevision:c.scopeRevision,scope:c.scope,format:c.format,sourceExportedAt:c.sourceExportedAt});
  const originalKey='vistos-originals/v1/'+namespace+'/'+args.sha256;
  const expected={version:'vistos-original-v1',namespace,sha256:args.sha256,byteLength:args.byteLength,originalKey,
   installation:c.installation,entity:c.entity,scopeRevision:c.scopeRevision,scope:c.scope,format:c.format,sourceExportedAt:c.sourceExportedAt,
   archiveState:'verified',formatVerified:false,importReady:false,coverageVerified:false};
  const identity={context:structuredClone(c),sha256:args.sha256,byteLength:args.byteLength};
  phase='archive';
  const manifest=snapshot(await inspect(bucket,structuredClone(identity)),BOUND_VALIDATION_LIMITS.manifestBytes,'binding_manifest_mismatch');
  const allowed=[...Object.keys(expected),'firstUpload','recordedAt','recordedBy'];
  if(!plain(manifest)||Object.keys(manifest).length!==allowed.length||Object.keys(manifest).some(k=>!allowed.includes(k))
   ||await fingerprint(Object.fromEntries(Object.keys(expected).map(k=>[k,manifest[k]])))!==await fingerprint(expected)
   ||!plain(manifest.firstUpload)||Object.keys(manifest.firstUpload).length!==3
   ||!filename(manifest.firstUpload.originalName)||!token(manifest.firstUpload.actor)||!instant(manifest.firstUpload.uploadedAt)
   ||!instant(manifest.recordedAt)||!token(manifest.recordedBy))fail('binding_manifest_mismatch');
  const manifestSha256=await fingerprint(manifest);
  phase='bytes';
  const object=await bucket.get(originalKey);
  if(!object||object.size!==args.byteLength||typeof object.arrayBuffer!=='function')fail('binding_original_integrity');
  const body=await object.arrayBuffer();
  if(!(body instanceof ArrayBuffer)||body.byteLength!==args.byteLength)fail('binding_original_integrity');
  const bytes=new Uint8Array(body).slice(),m=object.customMetadata||{},p=manifest.firstUpload;
  if(await sha256(bytes)!==args.sha256||m.version!=='1'||m.sha256!==args.sha256||m.namespace!==namespace
   ||m.byteLength!==String(args.byteLength)||m.originalName!==p.originalName||m.actor!==p.actor||m.uploadedAt!==p.uploadedAt)fail('binding_original_integrity');
  out.originalBytesVerified=true;
  const profile={protocol:out.version,manifestSha256,
   scopeSha256:await fingerprint({installation:c.installation,entity:c.entity,scopeRevision:c.scopeRevision,scope:c.scope,format:c.format,sourceExportedAt:c.sourceExportedAt}),
   schemaSha256:await fingerprint(s),decoderOptionsSha256:await fingerprint(d),validationOptionsSha256:await fingerprint(v),
   revisions:{original:revisions.original,decoder:revisions[c.format],validator:revisions.validator}};
  out.original={namespace,sha256:args.sha256,byteLength:args.byteLength,manifestSha256};
  out.profile={...profile,sha256:await fingerprint(profile)};
  phase='decoder';
  const report=projectReport(await validate(decode(bytes,d),v,s));
  out.validation=report;
  if(!report.validationPassed){
   out.status=report.parseComplete?'rejected':'incomplete';
   out.issues.push({code:report.parseComplete?'binding_validation_rejected':'binding_validation_incomplete'});return out;
  }
  if(report.sourceBytes!==args.byteLength||await sha256(bytes)!==args.sha256)fail('binding_source_count_mismatch');
  if(await fingerprint(s)!==profile.schemaSha256||await fingerprint(d)!==profile.decoderOptionsSha256||await fingerprint(v)!==profile.validationOptionsSha256)fail('binding_profile_changed');
  // A positive result requires archive/manifest continuity through the entire run.
  phase='archive';
  const after=snapshot(await inspect(bucket,structuredClone(identity)),BOUND_VALIDATION_LIMITS.manifestBytes,'binding_manifest_mismatch');
  if(await fingerprint(after)!==manifestSha256)fail('binding_archive_changed');
  const validationSha256=await fingerprint(report);
  out.bindingSha256=await fingerprint({version:out.version,original:out.original,profileSha256:out.profile.sha256,validationSha256});
  out.validationSha256=validationSha256;out.validationPassed=true;out.bindingComplete=true;out.status='validated_for_review';
 }catch(error){
  const code=error instanceof BindingFailure?error.code:
   phase==='archive'?'binding_archive_unverified':phase==='bytes'?'binding_original_unverified':phase==='decoder'?'binding_decoder_failed':'binding_options_invalid';
  out.status=error instanceof BindingFailure?'rejected':'incomplete';
  out.bindingComplete=false;out.validationPassed=false;out.bindingSha256=null;out.issues.push({code});
 }
 return out;
}
