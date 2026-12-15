import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {createHash,webcrypto} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {deflateRawSync} from 'node:zlib';
import {validateVistosFile} from '../functions/_lib/vistos-file-validator.js';
globalThis.crypto ||=webcrypto;
const roots={csv:process.env.VISTOS_CSV_FIXTURE_ROOT,xlsx:process.env.VISTOS_XLSX_FIXTURE_ROOT};
assert.ok(roots.csv&&roots.xlsx,'Pinned decoder checkouts are required; this integration suite runs in cloud CI.');
const pinned=[
  {
    "path": "functions/_lib/vistos-csv-reader.js",
    "ref": "b6b0de6e7f92bba0b86bd429b9d8978943e68a7f",
    "sha": "4624cbd94c34315d865fd73838697b80baffea42",
    "root": "csv"
  },
  {
    "path": "functions/_lib/vistos-xlsx-reader.js",
    "ref": "0dc5efde89cf9d99f61da2e12e045399092faa36",
    "sha": "72c1da259733839a6f730c3cdfd3223173bbc9ad",
    "root": "xlsx"
  },
  {
    "path": "functions/_lib/vistos-xlsx-xml.js",
    "ref": "0dc5efde89cf9d99f61da2e12e045399092faa36",
    "sha": "dd1bd3b3d9d453983b6bdb43e9d87663105455ae",
    "root": "xlsx"
  },
  {
    "path": "functions/_lib/vistos-xlsx-zip.js",
    "ref": "0dc5efde89cf9d99f61da2e12e045399092faa36",
    "sha": "359b59701f79af61f09aa374e0b2919efe015913",
    "root": "xlsx"
  }
];
for(const f of pinned){
 const bytes=readFileSync(join(roots[f.root],f.path));
 const sha=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
 assert.equal(sha,f.sha,'immutable decoder blob '+f.path);
}
const {readVistosCsv}=await import(pathToFileURL(join(roots.csv,'functions/_lib/vistos-csv-reader.js')).href);
const {readVistosXlsx}=await import(pathToFileURL(join(roots.xlsx,'functions/_lib/vistos-xlsx-reader.js')).href);
const enc=s=>new TextEncoder().encode(s);
const contract={verified:true,entity:'Company',revision:'synthetic-v1',fields:[
 {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Name',type:'text',headers:['Name']},
 {key:'Modified',type:'datetime',role:'modified',headers:['Modified']}]};
const timestamp='2026-12-15T10:00:00Z';
const footerText='Vyexportováno z Vistosu dne 15. 12. 2026 v 12:00';
const csvOptions={format:'csv',delimiter:';',encoding:'utf-8',limits:{maxPageRows:1}};
const csvValidation={format:'csv',entity:'Company',limits:{maxBatchRows:1}};
const xOptions={sheetName:'Company',limits:{maxPageRows:1}};
const xValidation={format:'xlsx',entity:'Company',sheetName:'Company',limits:{maxBatchRows:1}};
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
test('pinned real CSV reader plus whole-file validation handle multiline positions and a footer across pages',async()=>{
 const text='Id;Name;Modified\r\n1;"Synthetic\r\nLine";'+timestamp+'\r\n2;x;'+timestamp+'\r\n'+footerText+'\r\n\r\n';
 const r=await validateVistosFile(readVistosCsv(enc(text),csvOptions),csvValidation,contract);
 assert.equal(r.validationPassed,true);assert.equal(r.summary.dataRows,2);assert.equal(r.summary.footerRows,1);assert.equal(r.summary.emptyRows,1);
});
test('pinned CSV reader detects cross-page duplicates and a misplaced footer instead of dropping rows',async()=>{
 const text='Id;Name;Modified\n1;x;'+timestamp+'\n'+footerText+'\n1;y;'+timestamp+'\n';
 const r=await validateVistosFile(readVistosCsv(enc(text),csvOptions),csvValidation,contract);
 assert.equal(r.validationPassed,false);assert.equal(r.summary.footerRows,0);
 assert.equal(r.summary.duplicateOccurrences,1);assert.ok(r.issueCounts.byCode.invalid_source_id);
 assert.equal(r.issues.find(i=>i.code==='duplicate_source_identity').recordNumber,4);
});
test('pinned CSV decoder late failure remains incomplete in the file report',async()=>{
 const text='Id;Name;Modified\n1;x;'+timestamp+'\n2;"PRIVATE';
 const r=await validateVistosFile(readVistosCsv(enc(text),csvOptions),csvValidation,contract);
 assert.equal(r.parseComplete,false);assert.equal(r.validationPassed,false);assert.equal(r.issueCounts.byCode.file_decoder_failed,1);
 assert.ok(!JSON.stringify(r).includes('PRIVATE'));
});
test('pinned real XLSX reader plus validation retain sparse rows, final footer and empty rows',async()=>{
 const bytes=zip(parts({sheetBody:sheet(headers(1)+item(2,1)+row(4,inline('A4',footerText))+row(5,''))}),{method:8,descriptor:true});
 const r=await validateVistosFile(readVistosXlsx(bytes,xOptions),xValidation,contract);
 assert.equal(r.validationPassed,true);assert.equal(r.summary.dataRows,1);assert.equal(r.summary.footerRows,1);
 assert.equal(r.summary.observedRows,4);assert.equal(r.summary.emptyRows,1);
});
test('pinned XLSX reader carries actual addresses into global duplicate diagnostics',async()=>{
 const bytes=zip(parts({sheetBody:sheet(headers(1)+item(2,1)+item(9,1))}));
 const r=await validateVistosFile(readVistosXlsx(bytes,xOptions),xValidation,contract);
 assert.equal(r.validationPassed,false);const i=r.issues.find(i=>i.code==='duplicate_source_identity');
 assert.equal(i.rowNumber,9);assert.equal(i.firstPosition.rowNumber,2);
});
test('pinned XLSX date1904 metadata is checked against an explicit numeric-date schema contract',async()=>{
 const bytes=zip(parts({date1904:true,sheetBody:sheet(row(1,inline('A1','Id')+inline('B1','Realized'))+
  row(2,number('A2','1')+number('B2','44000.0000','s="1"')))}));
 const c={verified:true,entity:'Company',revision:'date-v1',fields:[
  {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Realized',type:'date',headers:['Realized'],encoding:'excel1904'}]};
 let r=await validateVistosFile(readVistosXlsx(bytes,xOptions),xValidation,c);assert.equal(r.validationPassed,true);
 c.fields[1].encoding='excel1900';r=await validateVistosFile(readVistosXlsx(bytes,xOptions),xValidation,c);
 assert.equal(r.validationPassed,false);assert.equal(r.issueCounts.byCode.xlsx_date_serial_contract_required,1);
});
test('pinned XLSX late malformed XML cannot promote previously emitted pages',async()=>{
 const body=sheet(headers(1)+item(2,1)).replace('</worksheet>','');
 const bytes=zip(parts({sheetBody:body}));const r=await validateVistosFile(readVistosXlsx(bytes,xOptions),xValidation,contract);
 assert.equal(r.parseComplete,false);assert.equal(r.validationPassed,false);assert.equal(r.issueCounts.byCode.file_decoder_failed,1);
});
test('pinned XLSX reader and explicit header row agree without implicit header guessing',async()=>{
 const bytes=zip(parts({sheetBody:sheet(row(1,inline('A1','Preamble'))+headers(3)+item(7,1))}));
 const r=await validateVistosFile(readVistosXlsx(bytes,xOptions),{...xValidation,headerRow:3},contract);
 assert.equal(r.validationPassed,true);assert.equal(r.summary.preambleRows,1);assert.equal(r.summary.dataRows,1);
});
