import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash,webcrypto} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {validateBoundVistosOriginal,BOUND_VALIDATION_LIMITS} from './lib/vistos-bound-validation.mjs';
globalThis.crypto ||=webcrypto;
const root=process.env.VISTOS_BOUND_FIXTURES;
assert.ok(root,'Pinned prepared-component fixtures are required in cloud CI.');
const pins=[
  {
    "root": "original",
    "path": "functions/_lib/vistos-original-file-store.js",
    "ref": "2d63542f4f24177064554d7ae819cd5ad36a39a6",
    "sha": "b101bce7ae78f5873e60f0bc1b9e6f916197ebbb"
  },
  {
    "root": "validator",
    "path": "functions/_lib/vistos-file-validator.js",
    "ref": "827412369281befbfa4c2d38435cd07479a72a84",
    "sha": "37cd21428ae0387bc3b0aba1c455e16ddaefad2c"
  },
  {
    "root": "validator",
    "path": "functions/_lib/vistos-export-preflight.js",
    "ref": "827412369281befbfa4c2d38435cd07479a72a84",
    "sha": "c96395793cc10b71e3f56a92a0cbc211980c9df9"
  },
  {
    "root": "validator",
    "path": "functions/_lib/vistos-values.js",
    "ref": "827412369281befbfa4c2d38435cd07479a72a84",
    "sha": "2b6fa45f1fc1340ae9fbd609c633c62133319d9d"
  },
  {
    "root": "original",
    "path": "functions/_lib/vistos-values.js",
    "ref": "2d63542f4f24177064554d7ae819cd5ad36a39a6",
    "sha": "2b6fa45f1fc1340ae9fbd609c633c62133319d9d"
  },
  {
    "root": "csv",
    "path": "functions/_lib/vistos-csv-reader.js",
    "ref": "b6b0de6e7f92bba0b86bd429b9d8978943e68a7f",
    "sha": "4624cbd94c34315d865fd73838697b80baffea42"
  },
  {
    "root": "xlsx",
    "path": "functions/_lib/vistos-xlsx-reader.js",
    "ref": "0dc5efde89cf9d99f61da2e12e045399092faa36",
    "sha": "72c1da259733839a6f730c3cdfd3223173bbc9ad"
  },
  {
    "root": "xlsx",
    "path": "functions/_lib/vistos-xlsx-xml.js",
    "ref": "0dc5efde89cf9d99f61da2e12e045399092faa36",
    "sha": "dd1bd3b3d9d453983b6bdb43e9d87663105455ae"
  },
  {
    "root": "xlsx",
    "path": "functions/_lib/vistos-xlsx-zip.js",
    "ref": "0dc5efde89cf9d99f61da2e12e045399092faa36",
    "sha": "359b59701f79af61f09aa374e0b2919efe015913"
  }
];
for(const f of pins){
 const bytes=readFileSync(join(root,f.root,f.path));
 assert.equal(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex'),f.sha,'immutable prepared blob '+f.root+'/'+f.path);
}
const currentValues=readFileSync(new URL('../functions/_lib/vistos-values.js',import.meta.url));
assert.equal(createHash('sha1').update('blob '+currentValues.length+'\0').update(currentValues).digest('hex'),'2b6fa45f1fc1340ae9fbd609c633c62133319d9d');
const moduleAt=(name,path)=>import(pathToFileURL(join(root,name,'functions/_lib/'+path)).href);
const {archiveVistosOriginal,inspectVistosOriginal,originalBytesSha256}=await moduleAt('original','vistos-original-file-store.js');
const {readVistosCsv}=await moduleAt('csv','vistos-csv-reader.js');
const {readVistosXlsx}=await moduleAt('xlsx','vistos-xlsx-reader.js');
const {validateVistosFile}=await moduleAt('validator','vistos-file-validator.js');
const enc=s=>new TextEncoder().encode(s),clone=structuredClone;
const timestamp='2026-12-15T10:00:00Z';
const schema=()=>({verified:true,entity:'Company',revision:'synthetic-v1',fields:[
 {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Name',type:'text',headers:['Name']},
 {key:'Modified',type:'datetime',role:'modified',headers:['Modified']}]});
const revisions={original:'2d63542f4f24177064554d7ae819cd5ad36a39a6',csv:'b6b0de6e7f92bba0b86bd429b9d8978943e68a7f',
 xlsx:'0dc5efde89cf9d99f61da2e12e045399092faa36',validator:'827412369281befbfa4c2d38435cd07479a72a84'};
function memoryBucket(){
 const objects=new Map(),api={objects,gets:0,puts:0,onGet:null,
  async put(key,value,opts={}){
   api.puts++;const bytes=typeof value==='string'?enc(value):new Uint8Array(value instanceof ArrayBuffer?value.slice(0):value);
   const hash=await originalBytesSha256(bytes);
   if(opts.onlyIf?.etagDoesNotMatch==='*'&&objects.has(key))return null;
   objects.set(key,{bytes,metadata:clone(opts.customMetadata||{}),etag:hash});return {etag:hash};
  },
  async get(key){
   api.gets++;if(api.onGet)await api.onGet(key,api.gets);
   const o=objects.get(key);if(!o)return null;const bytes=o.bytes.slice();
   return {size:bytes.length,customMetadata:clone(o.metadata),async arrayBuffer(){return bytes.buffer;}};
  }};
 return api;
}
async function fixture({format='csv',bytes,context:override={},contract}={}){
 const bucket=memoryBucket(),context={installation:'synthetic-case',entity:'Company',scopeRevision:'scope-v1',
  scope:{companyIds:['1'],range:{from:'2026-01-01',to:'2027-01-01'}},originalName:'PRIVATE_ORIGINAL.'+format,
  actor:'PRIVATE_ACTOR',format,sourceExportedAt:null,...override};
 bytes ||= format==='csv'?enc('Id;Name;Modified\n1;PRIVATE_CELL;'+timestamp+'\n2;Synthetic;'+timestamp+'\n'):
  zip(parts({sheetBody:sheet(headers(1)+item(2,1)+item(3,2))}),{method:8,descriptor:true});
 const archived=await archiveVistosOriginal(bucket,{bytes,context});
 const input={context,sha256:archived.sha256,byteLength:archived.byteLength,schema:contract||schema(),
  decoderOptions:format==='csv'?{format:'csv',delimiter:';',encoding:'utf-8',limits:{maxPageRows:1}}:{sheetName:'Company',limits:{maxPageRows:1}},
  validationOptions:format==='csv'?{format:'csv',entity:'Company',limits:{maxBatchRows:1}}:{format:'xlsx',entity:'Company',sheetName:'Company',limits:{maxBatchRows:1}}};
 const services={inspectOriginal:inspectVistosOriginal,readCsv:readVistosCsv,readXlsx:readVistosXlsx,validateFile:validateVistosFile,revisions:clone(revisions)};
 bucket.gets=0;return {bucket,input,services,archived,bytes};
}
async function run(f){
 const writes=f.bucket.puts,r=await validateBoundVistosOriginal(f.bucket,f.input,f.services);
 assert.equal(f.bucket.puts,writes,'bound validation performs no archive/staging writes');
 for(const k of ['writeReady','canStage','importReady','authorizationVerified','sourceCoverageVerified','durable'])assert.equal(r[k],false,k);
 assert.ok(!JSON.stringify(r).includes('PRIVATE'),'no original names, actors, cells or arbitrary errors');
 return r;
}
function passed(r){assert.equal(r.status,'validated_for_review',JSON.stringify(r.issues));assert.equal(r.bindingComplete,true);assert.equal(r.validationPassed,true);assert.match(r.bindingSha256,/^[a-f0-9]{64}$/);}
function rejected(r,code){assert.equal(r.bindingComplete,false);assert.equal(r.validationPassed,false);assert.equal(r.bindingSha256,null);if(code)assert.equal(r.issues[0]?.code,code);}
const M='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const P='http://schemas.openxmlformats.org/package/2006/relationships';
const C='http://schemas.openxmlformats.org/package/2006/content-types';
const T='application/vnd.openxmlformats-officedocument.spreadsheetml.';
const xml=(root,body,attrs='')=>'<?xml version="1.0" encoding="UTF-8"?><'+root+' xmlns="'+M+'" '+attrs+'>'+body+'</'+root+'>';
const inline=(ref,value)=>'<c r="'+ref+'" t="inlineStr"><is><t xml:space="preserve">'+value+'</t></is></c>';
const number=(ref,value,attrs='')=>'<c r="'+ref+'" '+attrs+'><v>'+value+'</v></c>';
const row=(r,body,attrs='')=>'<row r="'+r+'" '+attrs+'>'+body+'</row>';
const sheet=body=>xml('worksheet','<sheetData>'+body+'</sheetData>');
function parts({sheetBody=sheet(row(1,inline('A1','Id')+inline('B1','Name'))+row(2,number('A2','1')+'<c r="B2" t="s"><v>0</v></c>')),
 date1904=false,shared=xml('sst','<si><t>Žluťoučký &amp; kůň</t></si>'),book,styles}={}){
 return new Map([
 ['[Content_Types].xml','<Types xmlns="'+C+'"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
 '<Default Extension="xml" ContentType="application/xml"/>'+
 [['/xl/book.xml','sheet.main+xml'],['/xl/worksheets/actual.xml','worksheet+xml'],['/xl/worksheets/other.xml','worksheet+xml'],
 ['/xl/shared.xml','sharedStrings+xml'],['/xl/styles.xml','styles+xml']].map(([n,t])=>'<Override PartName="'+n+'" ContentType="'+T+t+'"/>').join('')+'</Types>'],
 ['_rels/.rels','<Relationships xmlns="'+P+'"><Relationship Id="root" Type="'+R+'/officeDocument" Target="xl/book.xml"/></Relationships>'],
 ['xl/book.xml',book||xml('workbook','<workbookPr date1904="'+(date1904?'1':'0')+'"/><sheets>'+
 '<sheet name="Company" sheetId="1" r:id="main"/><sheet name="Payment" sheetId="2" state="hidden" r:id="other"/></sheets>','xmlns:r="'+R+'"')],
 ['xl/_rels/book.xml.rels','<Relationships xmlns="'+P+'">'+[['main','worksheet','worksheets/actual.xml'],['other','worksheet','worksheets/other.xml'],
 ['shared','sharedStrings','shared.xml'],['styles','styles','styles.xml']].map(([id,t,target])=>'<Relationship Id="'+id+'" Type="'+R+'/'+t+'" Target="'+target+'"/>').join('')+'</Relationships>'],
 ['xl/shared.xml',shared],
 ['xl/styles.xml',styles||xml('styleSheet','<numFmts count="1"><numFmt numFmtId="164" formatCode="0.0000"/></numFmts>'+
 '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs>')],
 ['xl/worksheets/actual.xml',sheetBody],
 ['xl/worksheets/other.xml',sheet(row(1,inline('A1','Payment'))+row(2,number('A2','99')))]
 ]);
}
function crc(bytes){let n=0xffffffff;for(const b of bytes){n^=b;for(let i=0;i<8;i++)n=n&1?(n>>>1)^0xedb88320:n>>>1;}return (~n)>>>0;}
function zip(source,{method=0,descriptor=false}={}){
 const locals=[],central=[];let offset=0;
 for(const [name,value] of source){
  const body=value instanceof Uint8Array?value:enc(value),data=method===8?new Uint8Array(deflateRawSync(body)):body,
   filename=enc(name),checksum=crc(body),flags=0x800+(descriptor?8:0);
  const local=new Uint8Array(30+filename.length+data.length+(descriptor?16:0)),lv=new DataView(local.buffer);
  lv.setUint32(0,0x04034b50,true);lv.setUint16(4,20,true);lv.setUint16(6,flags,true);lv.setUint16(8,method,true);
  if(!descriptor){lv.setUint32(14,checksum,true);lv.setUint32(18,data.length,true);lv.setUint32(22,body.length,true);}
  lv.setUint16(26,filename.length,true);local.set(filename,30);local.set(data,30+filename.length);
  if(descriptor){const at=30+filename.length+data.length;lv.setUint32(at,0x08074b50,true);lv.setUint32(at+4,checksum,true);
   lv.setUint32(at+8,data.length,true);lv.setUint32(at+12,body.length,true);}
  const c=new Uint8Array(46+filename.length),cv=new DataView(c.buffer);
  cv.setUint32(0,0x02014b50,true);cv.setUint16(4,20,true);cv.setUint16(6,20,true);cv.setUint16(8,flags,true);cv.setUint16(10,method,true);
  cv.setUint32(16,checksum,true);cv.setUint32(20,data.length,true);cv.setUint32(24,body.length,true);cv.setUint16(28,filename.length,true);
  cv.setUint32(42,offset,true);c.set(filename,46);locals.push(local);central.push(c);offset+=local.length;
 }
 const directorySize=central.reduce((n,c)=>n+c.length,0),out=new Uint8Array(offset+directorySize+22);let at=0;
 for(const c of [...locals,...central]){out.set(c,at);at+=c.length;}
 const ev=new DataView(out.buffer,at,22);ev.setUint32(0,0x06054b50,true);ev.setUint16(8,central.length,true);ev.setUint16(10,central.length,true);
 ev.setUint32(12,directorySize,true);ev.setUint32(16,offset,true);return out;
}

const headers=r=>row(r,inline('A'+r,'Id')+inline('B'+r,'Name')+inline('C'+r,'Modified'));
const item=(r,id)=>row(r,number('A'+r,String(id))+inline('B'+r,'Synthetic')+inline('C'+r,timestamp));

for(const format of ['csv','xlsx'])test('real pinned '+format+' archive + decoder + whole-file validation are bound read-only',async()=>{
 const f=await fixture({format}),r=await run(f);passed(r);
 assert.equal(r.originalBytesVerified,true);assert.equal(r.original.sha256,f.archived.sha256);
 assert.equal(r.validation.sourceBytes,f.bytes.length);assert.equal(r.validation.checkedToEOF,true);
 assert.equal(r.validation.summary.dataRows,2);assert.equal(r.profile.revisions.decoder,revisions[format]);
 const again=await run(f);passed(again);assert.equal(again.bindingSha256,r.bindingSha256,'identical archived profile is deterministic');
 assert.equal(again.profile.sha256,r.profile.sha256);
});

test('same schema revision with changed full schema cannot reuse its profile',async()=>{
 const f=await fixture(),a=await run(f);passed(a);
 f.input.schema.fields[1].headers.push('Title');
 const b=await run(f);passed(b);assert.notEqual(a.profile.schemaSha256,b.profile.schemaSha256);
 assert.notEqual(a.profile.sha256,b.profile.sha256);assert.notEqual(a.bindingSha256,b.bindingSha256);
});

test('canonical object key order is stable, while schema field order remains bound',async()=>{
 const f=await fixture(),a=await run(f);passed(a);
 const s=f.input.schema;f.input.schema={fields:s.fields,revision:s.revision,entity:s.entity,verified:s.verified};
 f.input.context.scope={range:f.input.context.scope.range,companyIds:['1']};
 const b=await run(f);passed(b);assert.equal(a.profile.sha256,b.profile.sha256);assert.equal(a.bindingSha256,b.bindingSha256);
 f.input.schema.fields.reverse();const c=await run(f);passed(c);assert.notEqual(b.profile.schemaSha256,c.profile.schemaSha256);
});

for(const mode of ['encoding','delimiter','decoderLimits','validationLimits','codeRevision'])test('exact '+mode+' affects binding even with a reusable revision name',async()=>{
 const f=await fixture(),a=await run(f);passed(a);
 if(mode==='encoding')f.input.decoderOptions.encoding='windows-1250';
 if(mode==='delimiter')f.input.decoderOptions.delimiter=',';
 if(mode==='decoderLimits')f.input.decoderOptions.limits.maxPageRows=2;
 if(mode==='validationLimits')f.input.validationOptions.limits.maxBatchRows=2;
 if(mode==='codeRevision')f.services.revisions.validator='a'.repeat(40);
 const b=await run(f);
 if(mode==='delimiter')rejected(b);else passed(b);
 assert.notEqual(a.profile.sha256,b.profile.sha256);
 if(b.bindingComplete)assert.notEqual(a.bindingSha256,b.bindingSha256);
});

for(const kind of ['company','range','installation','scopeRevision','exportClock'])test('full '+kind+' scope cannot alias equal original bytes',async()=>{
 const a=await fixture(),ra=await run(a);passed(ra);
 const c=clone(a.input.context);
 if(kind==='company')c.scope.companyIds=['2'];
 if(kind==='range')c.scope.range.from='2025-01-01';
 if(kind==='installation')c.installation='other-synthetic-installation';
 if(kind==='scopeRevision')c.scopeRevision='scope-v2';
 if(kind==='exportClock')c.sourceExportedAt='2026-12-01T10:00:00';
 const b=await fixture({bytes:a.bytes,context:c}),rb=await run(b);passed(rb);
 assert.equal(ra.original.sha256,rb.original.sha256);assert.notEqual(ra.original.namespace,rb.original.namespace);
 assert.notEqual(ra.profile.scopeSha256,rb.profile.scopeSha256);
});

test('repeated upload aliases retain first provenance and the same bound result',async()=>{
 const f=await fixture(),a=await run(f);passed(a);
 f.input.context.actor='PRIVATE_SECOND_ACTOR';f.input.context.originalName='PRIVATE_RENAMED.csv';
 await archiveVistosOriginal(f.bucket,{context:f.input.context,bytes:f.bytes});
 const b=await run(f);passed(b);assert.equal(b.bindingSha256,a.bindingSha256);
});

for(const key of ['sha256','byteLength','namespace','scope','schemaReady','version','firstUpload'])test('untrusted or inconsistent manifest '+key+' never produces a positive binding',async()=>{
 const f=await fixture(),inspect=f.services.inspectOriginal;
 f.services.inspectOriginal=async(...args)=>{
  const m=await inspect(...args);
  if(key==='sha256')m.sha256='b'.repeat(64);
  if(key==='byteLength')m.byteLength++;
  if(key==='namespace')m.namespace='c'.repeat(64);
  if(key==='scope')m.scope.companyIds=['2'];
  if(key==='schemaReady')m.importReady=true;
  if(key==='version')m.version='other';
  if(key==='firstUpload')m.firstUpload.uploadedAt='not-a-date';
  return m;
 };
 rejected(await run(f),'binding_manifest_mismatch');
});

test('corrupt actual stored original is caught by the pinned archive inspector',async()=>{
 const f=await fixture();f.bucket.objects.get(f.archived.originalKey).bytes[0]^=1;
 rejected(await run(f),'binding_archive_unverified');
});

test('replacement after manifest inspection is detected by independent byte readback',async()=>{
 const f=await fixture();
 f.bucket.onGet=(key,n)=>{if(n===3&&key===f.archived.originalKey)f.bucket.objects.get(key).bytes[0]^=1;};
 rejected(await run(f),'binding_original_integrity');
});

test('changed provenance after inspection fails independent original metadata checks',async()=>{
 const f=await fixture();
 f.bucket.onGet=(key,n)=>{if(n===3&&key===f.archived.originalKey)f.bucket.objects.get(key).metadata.actor='PRIVATE_OTHER';};
 rejected(await run(f),'binding_original_integrity');
});

for(const kind of ['original','manifest','unavailable'])test('final archive continuity rejects '+kind+' changes during validation',async()=>{
 const f=await fixture(),validate=f.services.validateFile;
 f.services.validateFile=async(...args)=>{
  const r=await validate(...args);
  if(kind==='original')f.bucket.objects.get(f.archived.originalKey).bytes[0]^=1;
  if(kind==='manifest'){
   const o=f.bucket.objects.get(f.archived.manifestKey),m=JSON.parse(new TextDecoder().decode(o.bytes));
   m.recordedAt=new Date(Date.parse(m.recordedAt)+1).toISOString();o.bytes=enc(JSON.stringify(m));
  }
  if(kind==='unavailable'){
   const inspect=f.services.inspectOriginal; // captured service itself stays the original function
   f.bucket.onGet=()=>{throw Error('PRIVATE_BACKEND_ERROR');};assert.ok(inspect);
  }
  return r;
 };
 const r=await run(f);rejected(r,kind==='manifest'?'binding_archive_changed':'binding_archive_unverified');
});

test('snapshot before first await prevents caller schema/scope/options/service mutation',async()=>{
 const f=await fixture(),a=await run(f);passed(a);
 const promise=run(f);
 f.input.context.scope.companyIds=['2'];f.input.schema.fields[0].headers=['Changed'];
 f.input.decoderOptions.delimiter=',';f.services.revisions.validator='f'.repeat(40);
 f.services.readCsv=()=>{throw Error('PRIVATE_REPLACED_SERVICE');};
 const b=await promise;passed(b);assert.equal(b.bindingSha256,a.bindingSha256);
});

test('global duplicate IDs stay rejected after original-byte verification',async()=>{
 const f=await fixture({bytes:enc('Id;Name;Modified\n1;PRIVATE_A;'+timestamp+'\n1;PRIVATE_B;'+timestamp+'\n')});
 const r=await run(f);rejected(r,'binding_validation_rejected');
 assert.equal(r.originalBytesVerified,true);assert.equal(r.validation.issueCounts.byCode.duplicate_source_identity,1);
});

for(const format of ['csv','xlsx'])test('real '+format+' late decoding failure cannot promote earlier pages',async()=>{
 const bytes=format==='csv'?enc('Id;Name;Modified\n1;PRIVATE_X;'+timestamp+'\n2;"PRIVATE_UNCLOSED'):
  zip(parts({sheetBody:sheet(headers(1)+item(2,1)).replace('</worksheet>','')}));
 const f=await fixture({format,bytes}),r=await run(f);rejected(r,'binding_validation_incomplete');
 assert.equal(r.validation.parseComplete,false);
});

test('exception after a decoder completion marker cannot become a passed binding',async()=>{
 const f=await fixture(),read=f.services.readCsv;
 f.services.readCsv=async function*(...args){yield* read(...args);throw Error('PRIVATE_LATE_ERROR');};
 rejected(await run(f),'binding_validation_incomplete');
});

for(const kind of ['writeReady','canStage','fileIdentityVerified','sourceCoverageVerified','falseEOF','byteCount'])test('invalid validation claim '+kind+' is never trusted',async()=>{
 const f=await fixture(),validate=f.services.validateFile;
 f.services.validateFile=async(...args)=>{
  const r=await validate(...args);
  if(['writeReady','canStage','fileIdentityVerified','sourceCoverageVerified'].includes(kind))r[kind]=true;
  if(kind==='falseEOF')r.checkedToEOF=false;
  if(kind==='byteCount')r.sourceBytes--;
  return r;
 };
 rejected(await run(f),kind==='byteCount'?'binding_source_count_mismatch':'binding_report_invalid');
});

test('decoder byte mutation is rejected even if a trusted validator reports pass',async()=>{
 const f=await fixture(),read=f.services.readCsv;
 f.services.readCsv=async function*(bytes,opts){yield* read(bytes,opts);bytes[0]^=1;};
 rejected(await run(f),'binding_source_count_mismatch');
});

test('schema/entity and unsupported decoding configuration are rejected before archive access',async()=>{
 for(const kind of ['schema','entity','sheet','byteLimit','sparseScope','undefined','unknownOption','getter']){
  const f=await fixture();
  if(kind==='schema')f.input.schema.verified=false;
  if(kind==='entity')f.input.validationOptions.entity='Payment';
  if(kind==='sheet')f.input.validationOptions.sheetName='Company';
  if(kind==='byteLimit')f.input.byteLength=BOUND_VALIDATION_LIMITS.bytes+1;
  if(kind==='sparseScope')f.input.context.scope.companyIds=new Array(2);
  if(kind==='undefined')f.input.schema.extra=undefined;
  if(kind==='unknownOption')f.input.decoderOptions.clientReady=true;
  if(kind==='getter')Object.defineProperty(f.input.schema,'revision',{enumerable:true,get(){throw Error('PRIVATE_GETTER');}});
  const r=await run(f);rejected(r);assert.equal(f.bucket.gets,0,kind+' must not read archive');
 }
});

test('wrong selected XLSX sheet cannot reuse a passed result',async()=>{
 const f=await fixture({format:'xlsx'}),a=await run(f);passed(a);
 f.input.decoderOptions.sheetName='Payment';f.input.validationOptions.sheetName='Payment';
 const b=await run(f);rejected(b);assert.notEqual(a.profile.decoderOptionsSha256,b.profile.decoderOptionsSha256);
});

test('actual XLSX workbook dates remain bound to the exact schema encoding',async()=>{
 const bytes=zip(parts({date1904:true,sheetBody:sheet(row(1,inline('A1','Id')+inline('B1','Realized'))+
  row(2,number('A2','1')+number('B2','44000.0000','s="1"')))}));
 const c={verified:true,entity:'Company',revision:'date-v1',fields:[
  {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Realized',type:'date',headers:['Realized'],encoding:'excel1904'}]};
 const f=await fixture({format:'xlsx',bytes,contract:c}),a=await run(f);passed(a);
 f.input.schema.fields[1].encoding='excel1900';const b=await run(f);rejected(b,'binding_validation_rejected');
 assert.notEqual(a.profile.schemaSha256,b.profile.schemaSha256);
});

test('arbitrary transport/decoder messages never escape the private error boundary',async()=>{
 for(const kind of ['inspect','bytes','decode']){
  const f=await fixture();
  if(kind==='inspect')f.services.inspectOriginal=()=>{throw Error('PRIVATE_INSPECT https://private.invalid/?token=PRIVATE');};
  if(kind==='bytes')f.bucket.onGet=(_key,n)=>{if(n===3)throw Error('PRIVATE_BYTES');};
  if(kind==='decode')f.services.readCsv=()=>{throw Error('PRIVATE_DECODE');};
  rejected(await run(f),kind==='inspect'?'binding_archive_unverified':kind==='bytes'?'binding_original_unverified':'binding_decoder_failed');
 }
});

for(const kind of ['schema','decoder','validation'])test('trusted component cannot silently mutate its bound '+kind+' profile',async()=>{
 const f=await fixture();
 if(kind==='decoder'){
  const read=f.services.readCsv;
  f.services.readCsv=async function*(bytes,opts){yield* read(bytes,opts);opts.encoding='windows-1250';};
 }else{
  const validate=f.services.validateFile;
  f.services.validateFile=async(source,opts,schema)=>{
   const r=await validate(source,opts,schema);
   if(kind==='schema')schema.revision='same-fields-but-mutated';
   else opts.limits.maxBatchRows=2;
   return r;
  };
 }
 rejected(await run(f),'binding_profile_changed');
});
