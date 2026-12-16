import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash,webcrypto} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
const bindingPath=join(process.env.VISTOS_BOUND_FIXTURES,'binding/scripts/lib/vistos-bound-validation.mjs');
const bindingBytes=readFileSync(bindingPath);
assert.equal(createHash('sha1').update('blob '+bindingBytes.length+'\0').update(bindingBytes).digest('hex'),'112d5c990ab2b02166dcd21a0310701827807e94');
const bindingValues=readFileSync(join(process.env.VISTOS_BOUND_FIXTURES,'binding/functions/_lib/vistos-values.js'));
assert.equal(createHash('sha1').update('blob '+bindingValues.length+'\0').update(bindingValues).digest('hex'),'2b6fa45f1fc1340ae9fbd609c633c62133319d9d');
const {validateBoundVistosOriginal}=await import(pathToFileURL(bindingPath).href);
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
,{root:'csvspan',path:'scripts/lib/vistos-csv-reader-optimized.mjs',ref:'cc4a705a62e1946a03270aa7e6a9b772942b9677',sha:'df7e3fcaebb9592b5bc0706e04a3485e564f528b'}
];
for(const f of pins){
 const bytes=readFileSync(join(root,f.root,f.path));
 assert.equal(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex'),f.sha,'immutable prepared blob '+f.root+'/'+f.path);
}
const currentValues=readFileSync(new URL('../../functions/_lib/vistos-values.js',import.meta.url));
assert.equal(createHash('sha1').update('blob '+currentValues.length+'\0').update(currentValues).digest('hex'),'2b6fa45f1fc1340ae9fbd609c633c62133319d9d');
const moduleAt=(name,path)=>import(pathToFileURL(join(root,name,'functions/_lib/'+path)).href);
const {archiveVistosOriginal,inspectVistosOriginal,originalBytesSha256}=await moduleAt('original','vistos-original-file-store.js');
const compact=process.env.VISTOS_COMPACT_IDS==='1';
const {readVistosCsv}=await import(pathToFileURL(join(root,'csvspan/scripts/lib/vistos-csv-reader-optimized.mjs')).href);
const {readVistosXlsx}=await moduleAt('xlsx','vistos-xlsx-reader.js');
const {validateVistosFile:originalValidate}=await moduleAt('validator','vistos-file-validator.js');
const {preflightVistosExport,isVistosExportFooter}=await moduleAt('validator','vistos-export-preflight.js');
const {numericId}=await moduleAt('validator','vistos-values.js');
const {createCompactVistosFileValidator}=await import('./vistos-file-validator-compact.mjs');
const validateVistosFile=compact?createCompactVistosFileValidator({preflightVistosExport,isVistosExportFooter,numericId}):originalValidate;
const enc=s=>new TextEncoder().encode(s),clone=structuredClone;
const timestamp='2026-12-15T10:00:00Z';
const schema=()=>({verified:true,entity:'Company',revision:'synthetic-v1',fields:[
 {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Name',type:'text',headers:['Name']},
 {key:'Modified',type:'datetime',role:'modified',headers:['Modified']}]});
const revisions={original:'2d63542f4f24177064554d7ae819cd5ad36a39a6',csv:'cc4a705a62e1946a03270aa7e6a9b772942b9677',
 xlsx:'0dc5efde89cf9d99f61da2e12e045399092faa36',validator:'827412369281befbfa4c2d38435cd07479a72a84'};
if(compact){assert.match(process.env.VISTOS_SOURCE_HEAD||'',/^[a-f0-9]{40}$/);revisions.validator=process.env.VISTOS_SOURCE_HEAD;}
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

export {pins,revisions,fixture,readVistosCsv,readVistosXlsx,validateVistosFile,validateBoundVistosOriginal,zip,parts,sheet,row,inline,number,enc};
