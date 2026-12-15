import { fingerprint } from './vistos-values.js';

// Server-side component only. No env lookup, upload route, source decoding,
// authorization grant, import writer or production bucket is selected here.
export const VISTOS_ORIGINAL_LIMITS=Object.freeze({bytes:20000000,manifestBytes:16384,scopeBytes:4096});
const HASH=/^[a-f0-9]{64}$/,ENTITY=/^[A-Za-z][A-Za-z0-9_]{0,127}$/;
const enc=new TextEncoder();
const fail=code=>{throw Object.assign(new Error(code),{code});};
const token=v=>typeof v==='string'&&v.length>0&&enc.encode(v).length<=256&&!/[\u0000-\u001f]/.test(v);
const filename=v=>token(v)&&enc.encode(v).length<=255&&!/[\\/]/.test(v);
const instant=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
export async function originalBytesSha256(bytes) {
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
}
function jsonScope(value,depth=0) {
 if(depth>8)return false;
 if(value===null||typeof value==='boolean'||typeof value==='string')return true;
 if(typeof value==='number')return Number.isSafeInteger(value);
 if(Array.isArray(value))return value.length<=100&&value.every(v=>jsonScope(v,depth+1));
 return value&&typeof value==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(value))
  &&Object.keys(value).length<=100&&Object.values(value).every(v=>jsonScope(v,depth+1));
}
function normalize(context) {
 if(!context||!token(context.installation)||!ENTITY.test(context.entity||'')||!token(context.scopeRevision)
  ||!filename(context.originalName)||!token(context.actor)||!['csv','xlsx'].includes(context.format)
  ||!context.scope||Array.isArray(context.scope)||!jsonScope(context.scope)
  ||!Object.keys(context.scope).length||enc.encode(JSON.stringify(context.scope)).length>VISTOS_ORIGINAL_LIMITS.scopeBytes
  ||!(context.sourceExportedAt===null||token(context.sourceExportedAt)))fail('vistos_original_context_invalid');
 return structuredClone(Object.fromEntries(['installation','entity','scopeRevision','scope','originalName','actor','format','sourceExportedAt'].map(k=>[k,context[k]])));
}
async function location(context,sha256,byteLength) {
 if(!HASH.test(sha256||'')||!Number.isSafeInteger(byteLength)||byteLength<1||byteLength>VISTOS_ORIGINAL_LIMITS.bytes)
  fail('vistos_original_identity_invalid');
 // Include full scope and provenance semantics, not just a reusable revision
 // label. Equal bytes never alias different installations/entities/scopes.
 const namespace=await fingerprint({installation:context.installation,entity:context.entity,
  scopeRevision:context.scopeRevision,scope:context.scope,format:context.format,sourceExportedAt:context.sourceExportedAt});
 return {namespace,sha256,byteLength,
  originalKey:'vistos-originals/v1/'+namespace+'/'+sha256,
  manifestKey:'vistos-manifests/v1/'+namespace+'/'+sha256+'.json'};
}
async function restored(bucket,loc) {
 let object,bytes;
 try{object=await bucket.get(loc.originalKey);}catch{fail('vistos_original_read_unverified');}
 if(!object)fail('vistos_original_not_confirmed');
 if(object.size!==loc.byteLength||object.size>VISTOS_ORIGINAL_LIMITS.bytes)fail('vistos_original_integrity_conflict');
 try{bytes=await object.arrayBuffer();}catch{fail('vistos_original_read_unverified');}
 if(bytes.byteLength!==loc.byteLength||await originalBytesSha256(bytes)!==loc.sha256)fail('vistos_original_integrity_conflict');
 const m=object.customMetadata||{};
 if(m.version!=='1'||m.sha256!==loc.sha256||m.namespace!==loc.namespace||m.byteLength!==String(loc.byteLength)
  ||!filename(m.originalName)||!token(m.actor)||!instant(m.uploadedAt))fail('vistos_original_integrity_conflict');
 return {originalName:m.originalName,actor:m.actor,uploadedAt:m.uploadedAt};
}
async function manifestRead(bucket,loc,context,provenance) {
 let object,bytes;
 try{object=await bucket.get(loc.manifestKey);}catch{fail('vistos_original_manifest_unverified');}
 if(!object)fail('vistos_original_manifest_not_confirmed');
 if(!Number.isSafeInteger(object.size)||object.size<1||object.size>VISTOS_ORIGINAL_LIMITS.manifestBytes)
  fail('vistos_original_manifest_conflict');
 try{bytes=await object.arrayBuffer();}catch{fail('vistos_original_manifest_unverified');}
 if(bytes.byteLength!==object.size)fail('vistos_original_manifest_conflict');
 let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{fail('vistos_original_manifest_conflict');}
 const expected={version:'vistos-original-v1',namespace:loc.namespace,sha256:loc.sha256,byteLength:loc.byteLength,
  originalKey:loc.originalKey,installation:context.installation,entity:context.entity,scopeRevision:context.scopeRevision,
  scope:context.scope,format:context.format,sourceExportedAt:context.sourceExportedAt,firstUpload:provenance,
  archiveState:'verified',formatVerified:false,importReady:false,coverageVerified:false};
 if(!value||typeof value!=='object'||Object.keys(value).length!==Object.keys(expected).length+2||!instant(value.recordedAt)||!token(value.recordedBy)
  ||await fingerprint(Object.fromEntries(Object.keys(expected).map(k=>[k,value[k]])))!==await fingerprint(expected))
  fail('vistos_original_manifest_conflict');
 return value;
}
export async function archiveVistosOriginal(bucket,{bytes,context}={}) {
 const c=normalize(context);
 if(!(bytes instanceof Uint8Array)&&!(bytes instanceof ArrayBuffer))fail('vistos_original_bytes_required');
 if(bytes.byteLength<1||bytes.byteLength>VISTOS_ORIGINAL_LIMITS.bytes)fail('vistos_original_size_limit');
 // Bounded snapshot before the first await protects validated bytes and context.
 // This initial component deliberately rejects larger files; streaming/multipart
 // upload and decoding are separate work, not claimed by this API.
 const snapshot=new Uint8Array(bytes instanceof ArrayBuffer?bytes.slice(0):bytes);
 const sha256=await originalBytesSha256(snapshot),loc=await location(c,sha256,snapshot.byteLength);
 const digest=await crypto.subtle.digest('SHA-256',snapshot);
 let originalResult,manifestResult,recovered=false;
 try{originalResult=await bucket.put(loc.originalKey,snapshot,{onlyIf:{etagDoesNotMatch:'*'},sha256:digest,
  httpMetadata:{contentType:'application/octet-stream'},customMetadata:{version:'1',namespace:loc.namespace,sha256,
   byteLength:String(loc.byteLength),originalName:c.originalName,actor:c.actor,uploadedAt:new Date().toISOString()}});}
 catch{recovered=true;}
 // Always verify actual restored bytes, even after a conditional miss or a
 // transport error. Metadata alone does not establish a successful upload.
 const provenance=await restored(bucket,loc);
 const candidate={version:'vistos-original-v1',namespace:loc.namespace,sha256,byteLength:loc.byteLength,
  originalKey:loc.originalKey,installation:c.installation,entity:c.entity,scopeRevision:c.scopeRevision,scope:c.scope,
  format:c.format,sourceExportedAt:c.sourceExportedAt,firstUpload:provenance,recordedAt:new Date().toISOString(),
  recordedBy:c.actor,archiveState:'verified',formatVerified:false,importReady:false,coverageVerified:false};
 const body=enc.encode(JSON.stringify(candidate));
 if(body.byteLength>VISTOS_ORIGINAL_LIMITS.manifestBytes)fail('vistos_original_manifest_size_limit');
 try{manifestResult=await bucket.put(loc.manifestKey,body,{onlyIf:{etagDoesNotMatch:'*'},
  sha256:await crypto.subtle.digest('SHA-256',body),httpMetadata:{contentType:'application/json'}});}
 catch{recovered=true;}
 await manifestRead(bucket,loc,c,provenance);
 // No cross-object atomicity is claimed: a failed manifest can leave a retained
 // original. Retry with the same bytes/context safely publishes its manifest.
 return {status:'verified',sha256,byteLength:loc.byteLength,originalKey:loc.originalKey,manifestKey:loc.manifestKey,
  reused:manifestResult===null?true:manifestResult?false:null,recoveredByReadback:recovered,importReady:false};
}
export async function inspectVistosOriginal(bucket,{context,sha256,byteLength}={}) {
 const c=normalize(context),loc=await location(c,sha256,byteLength),provenance=await restored(bucket,loc);
 return manifestRead(bucket,loc,c,provenance);
}
