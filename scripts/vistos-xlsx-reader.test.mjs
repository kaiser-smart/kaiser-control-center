import assert from 'node:assert/strict';
import {test} from 'node:test';
import {deflateRawSync} from 'node:zlib';
import {readVistosXlsx,VISTOS_XLSX_LIMITS} from '../functions/_lib/vistos-xlsx-reader.js';
import {xlsxCrc32} from '../functions/_lib/vistos-xlsx-zip.js';
const enc=s=>new TextEncoder().encode(s);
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
async function collect(bytes,patch={}){const events=[];for await(const e of readVistosXlsx(bytes,{sheetName:'Company',...patch}))events.push(e);
 return {events,book:events[0],pages:events.filter(e=>e.type==='page'),rows:events.filter(e=>e.type==='page').flatMap(p=>p.rows),complete:events.at(-1)};}
async function reject(bytes,code,patch={}){
 const events=[];await assert.rejects(async()=>{for await(const e of readVistosXlsx(bytes,{sheetName:'Company',...patch}))events.push(e);},e=>{
  if(code)assert.equal(e.code,'vistos_xlsx_'+code);assert.ok(e.code.startsWith('vistos_xlsx_'));
  assert.equal(e.message,e.code);assert.ok(!e.message.includes('PRIVATE'));return true;
 });assert.equal(events.some(e=>e.parseComplete),false);return events;
}
const modify=(p,name,fn)=>{p.set(name,fn(p.get(name)));return p;};
function directoryOffsets(bytes){const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),end=bytes.length-22,out=[];
 let p=v.getUint32(end+16,true);for(let n=0;n<v.getUint16(end+10,true);n++){out.push(p);p+=46+v.getUint16(p+28,true)+v.getUint16(p+30,true)+v.getUint16(p+32,true);}return out;}

test('actual stored and deflated XLSX containers preserve workbook selection and shared Unicode',async()=>{
 for(const method of [0,8])for(const descriptor of [false,true]){
  const r=await collect(zip(parts(),{method,descriptor}));
  assert.equal(r.book.dateSystem,'excel1900');assert.equal(r.book.sheets[1].visibility,'hidden');
  assert.equal(r.rows[1].cells[0].value,'1');assert.equal(r.rows[1].cells[1].value,'Žluťoučký & kůň');
  assert.equal(r.complete.parseComplete,true);assert.equal(r.complete.writeReady,false);
  assert.equal(r.complete.sourceCoverageVerified,false);assert.equal(r.complete.rawFileSha256Verified,false);
 }
});
test('explicit selected hidden sheet is followed through its relationship instead of sheet1 guessing',async()=>{
 const r=await collect(zip(parts()),{sheetName:'Payment'});assert.equal(r.rows[1].cells[0].value,'99');
 await reject(zip(parts()),'selected_sheet_missing',{sheetName:'Missing'});
});
test('exact numeric lexemes, unsafe integers, exponent, signs and leading zeros never pass through Number',async()=>{
 const values=['900719925474099312345','-001.230000','1.200E+04','0','-0.00','+.5'];
 const p=parts({sheetBody:sheet(values.map((s,i)=>row(i+1,number('A'+(i+1),s))).join(''))});
 const r=await collect(zip(p));assert.deepEqual(r.rows.map(x=>x.cells[0].raw),values);
 assert.deepEqual(r.rows.map(x=>x.cells[0].value),values);assert.ok(r.rows.every(x=>x.cells[0].type==='number'));
});
test('date systems, serial 60 and styles are reported without date or time-zone coercion',async()=>{
 for(const date1904 of [false,true]){
  const r=await collect(zip(parts({date1904,sheetBody:sheet(row(1,number('A1','60.5000','s="1"')+number('B1','123.4500','s="2"')))})));
  assert.equal(r.book.dateSystem,date1904?'excel1904':'excel1900');
  assert.equal(r.rows[0].cells[0].value,'60.5000');assert.equal(r.rows[0].cells[0].numberFormatId,14);
  assert.equal(r.rows[0].cells[1].numberFormatCode,'0.0000');
 }
});
test('missing, explicit blank, empty string, false, zero, date and Excel error stay distinct',async()=>{
 const body=row(3,'<c r="B3"/>'+inline('C3','')+'<c r="D3" t="b"><v>0</v></c>'+number('E3','0')+
 '<c r="F3" t="d"><v>2026-12-15T12:00:00Z</v></c><c r="G3" t="e"><v>#N/A</v></c>','hidden="1"');
 const r=await collect(zip(parts({sheetBody:sheet(body)}))),c=r.rows[0].cells;
 assert.equal(r.rows[0].rowNumber,3);assert.equal(r.rows[0].hidden,true);assert.equal(c[0],null);
 assert.equal(c[1].type,'blank');assert.equal(c[1].value,null);assert.equal(c[2].value,'');assert.equal(c[2].type,'string');
 assert.equal(c[3].value,false);assert.equal(c[4].value,'0');assert.equal(c[5].type,'date');assert.equal(c[6].type,'error');
});
test('rich shared/inline text, XML entities, escaped literal patterns and phonetics are preserved correctly',async()=>{
 const shared=xml('sst','<si><r><t>One </t></r><r><t>&lt;&amp;&#x1F600;</t></r><rPh sb="0" eb="1"><t>SKIP</t></rPh></si>'+
 '<si><t>_x005F_x0041_/_x000D_/_xD83D__xDE00_</t></si>');
 const body=row(1,'<c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c>'+
 '<c r="C1" t="inlineStr"><is><r><t>Uhrazeno</t></r><r><t> (1)</t></r></is></c>');
 const r=await collect(zip(parts({shared,sheetBody:sheet(body)})));
 assert.equal(r.rows[0].cells[0].value,'One <&😀');assert.equal(r.rows[0].cells[1].value,'_x0041_/\r/😀');
 assert.equal(r.rows[0].cells[2].value,'Uhrazeno (1)');
});
test('empty sparse rows and duplicate header-like strings are not dropped or renamed',async()=>{
 const body=row(1,inline('A1','Id')+inline('B1','Id'))+row(4,'')+row(10,inline('B10','x'));
 const r=await collect(zip(parts({sheetBody:sheet(body)})));
 assert.deepEqual(r.rows.map(r=>r.rowNumber),[1,4,10]);assert.deepEqual(r.rows[1].cells,[]);
 assert.equal(r.rows[0].cells[0].value,r.rows[0].cells[1].value);assert.equal(r.rows[2].cells[0],null);
});
test('empty sheet completes parsing without claiming source coverage',async()=>{
 const r=await collect(zip(parts({sheetBody:sheet('')})));assert.equal(r.pages.length,0);assert.equal(r.complete.observedRows,0);
});
test('XML namespace prefixes and CDATA text are supported without namespace guessing',async()=>{
 const body='<m:worksheet xmlns:m="'+M+'"><m:sheetData><m:row r="1"><m:c r="A1" t="inlineStr"><m:is><m:t><![CDATA[a<&b]]></m:t></m:is></m:c></m:row></m:sheetData></m:worksheet>';
 const r=await collect(zip(parts({sheetBody:body})));assert.equal(r.rows[0].cells[0].value,'a<&b');
});
for(const [body,code] of [
 [row(1,'<c r="A1"><f>PRIVATE()</f><v>42</v></c>'),'formula_unsupported'],
 [row(1,'<c r="A2"><v>1</v></c>'),'cell_address_invalid'],
 [row(1,number('B1','1')+number('A1','2')),'cell_column_invalid'],
 [row(1,number('A1','1')+number('A1','2')),'cell_column_invalid'],
 [row(2,'')+row(1,''),'row_order_invalid'],
 [row(1,'<c r="A1" t="s"><v>999</v></c>'),'shared_string_missing'],
 [row(1,'<c r="A1" t="b"><v>PRIVATE</v></c>'),'cell_boolean_invalid'],
 [row(1,number('A1','PRIVATE')),'cell_number_invalid'],
 [row(1,'<c r="A1" t="unknown"><v>1</v></c>'),'cell_type_unsupported'],
 [row(1,number('A1','1','s="99"')),'style_missing'],
 [row(1,'<c r="A1" t="s"/>'),'cell_value_missing'],
 [row(1,'<c r="A1" t="inlineStr"/>'),'cell_value_missing'],
 [row(1,'<c r="A1"><v>1</v><v>2</v></c>'),'cell_structure_invalid'],
 [row(1,'<c r="A1"><v><bad>1</bad></v></c>'),'cell_structure_invalid'],
 [row(1,'<c r="A1" t="inlineStr"><is><bad>PRIVATE</bad></is></c>'),'string_structure_invalid'],
 ['<bad>PRIVATE</bad>','row_structure_invalid'],
])test('rejects typed/structural cell defect: '+code+' '+body.slice(0,45),async()=>{
 await reject(zip(parts({sheetBody:sheet(body)})),code);
});
for(const [body,code] of [
 ['<!DOCTYPE worksheet [<!ENTITY x SYSTEM "https://invalid.example/PRIVATE">]><worksheet xmlns="'+M+'"/>','xml_declaration_unsupported'],
 ['<worksheet xmlns="'+M+'"><sheetData></worksheet>','xml_invalid'],
 ['<worksheet xmlns="'+M+'"><sheetData/></worksheet><worksheet/>','xml_invalid'],
 ['<worksheet xmlns="'+M+'"><sheetData/></ worksheet>','xml_invalid'],
 ['<worksheet xmlns="'+M+'"><sheetData/></worksheet>PRIVATE','xml_invalid'],
 ['<worksheet xmlns="'+M+'"><sheetData bad="&unknown;"/></worksheet>','xml_invalid'],
 ['<worksheet xmlns="'+M+'"><sheetData><row r="1">'+inline('A1','&#xD800;')+'</row></sheetData></worksheet>','xml_invalid'],
 ['<worksheet xmlns="'+M+'"><sheetData/><mergeCells><mergeCell ref="A1:B1"/></mergeCells></worksheet>','feature_unsupported'],
 ['<worksheet xmlns="'+M+'"><sheetData/><extLst/></worksheet>','feature_unsupported'],
 ['<worksheet xmlns="wrong"><sheetData/></worksheet>','part_root_invalid'],
 ['<?xml version="1.0" encoding="UTF-16"?><worksheet xmlns="'+M+'"><sheetData/></worksheet>','xml_encoding_unsupported'],
])test('rejects unsafe/malformed XML: '+code+' '+body.slice(0,40),async()=>{
 await reject(zip(parts({sheetBody:body})),code);
});
test('unsupported shared-string structure and invalid surrogate escapes cannot silently become blank',async()=>{
 await reject(zip(parts({shared:xml('sst','<si><bad>PRIVATE</bad></si>')})),'string_structure_invalid');
 await reject(zip(parts({shared:xml('sst','<si><t>_xD800_</t></si>')})),'string_invalid');
});
test('external relationships, macros, unsupported MIME and traversal targets are rejected without network access',async()=>{
 let p=parts();modify(p,'xl/_rels/book.xml.rels',s=>s.replace('Id="shared"','TargetMode="External" Id="shared"'));await reject(zip(p),'relationship_unsupported');
 p=parts();p.set('xl/vbaProject.bin',enc('PRIVATE'));await reject(zip(p),'zip_part_unsupported');
 p=parts();modify(p,'[Content_Types].xml',s=>s.replace('sheet.main+xml','macroEnabled.main+xml'));await reject(zip(p),'content_type_unsupported');
 p=parts();modify(p,'_rels/.rels',s=>s.replace('xl/book.xml','../book.xml'));await reject(zip(p),'relationship_target_invalid');
 p=parts();modify(p,'_rels/.rels',s=>s.replace('xl/book.xml','https://invalid.example/PRIVATE'));await reject(zip(p),'relationship_target_invalid');
});
test('missing/doubled relationships, duplicate names and missing parts do not select a fallback sheet',async()=>{
 let p=parts();p.delete('xl/worksheets/actual.xml');await reject(zip(p),'relationship_unsupported');
 p=parts();modify(p,'xl/book.xml',s=>s.replace('name="Payment"','name="Company"'));await reject(zip(p),'sheet_invalid');
 p=parts();modify(p,'xl/_rels/book.xml.rels',s=>s.replace('Id="other"','Id="main"'));await reject(zip(p),'relationship_unsupported');
 p=parts();p.delete('_rels/.rels');await reject(zip(p),'workbook_relationship_missing');
});
test('CRC has a known independent vector and corrupt selected data fails verification',async()=>{
 assert.equal(xlsxCrc32(enc('123456789')),0xcbf43926);
 const bytes=zip(parts()),v=new DataView(bytes.buffer),offsets=directoryOffsets(bytes),cp=offsets.find(p=>{
  const n=v.getUint16(p+28,true);return new TextDecoder().decode(bytes.subarray(p+46,p+46+n))==='xl/worksheets/actual.xml';});
 const local=v.getUint32(cp+42,true),data=local+30+v.getUint16(local+26,true);bytes[data+2]^=1;
 await reject(bytes,'zip_integrity_conflict');
});
test('central/local mismatch, encryption, descriptor mismatch and duplicate names are rejected',async()=>{
 let b=zip(parts()),v=new DataView(b.buffer),cp=directoryOffsets(b)[0];v.setUint32(cp+16,0,true);await reject(b,'zip_local_mismatch');
 b=zip(parts());v=new DataView(b.buffer);cp=directoryOffsets(b)[0];v.setUint16(cp+8,1,true);await reject(b,'zip_feature_unsupported');
 b=zip(parts(),{descriptor:true});v=new DataView(b.buffer);cp=directoryOffsets(b)[0];const local=v.getUint32(cp+42,true),
  end=local+30+v.getUint16(local+26,true)+v.getUint32(cp+20,true);v.setUint32(end+4,0,true);await reject(b,'zip_descriptor_mismatch');
 const p=[...parts()];p.push(p[0]);await reject(zip(p),'zip_duplicate_part');
});
test('absolute/traversal ZIP part names, gaps, truncated archives and ZIP64 are rejected',async()=>{
 for(const name of ['/evil.xml','../evil.xml','xl/../evil.xml']){const p=parts();p.set(name,'x');await reject(zip(p),'zip_part_unsupported');}
 let b=zip(parts());await reject(b.subarray(0,b.length-1),'zip_invalid');
 const v=new DataView(b.buffer),cp=directoryOffsets(b)[0];v.setUint32(cp+24,0xffffffff,true);await reject(b,'zip_invalid');
});
for(const [limits,code] of [
 [{maxBytes:100},'source_limit'],[{maxEntries:2},'zip_directory_limit'],[{maxPartBytes:100},'zip_expansion_limit'],
 [{maxTotalBytes:1000},'zip_expansion_limit'],[{maxSheets:1},'sheet_limit'],[{maxRows:1},'row_limit'],
 [{maxColumns:1},'cell_column_invalid'],[{maxCellChars:5},'cell_limit'],[{maxXmlDepth:2},'xml_structure_limit'],
 [{maxXmlNodes:2},'xml_structure_limit'],[{maxPageBytes:100},'page_limit'],[{maxSharedChars:2},'shared_strings_limit'],
 [{maxStyles:1},'styles_limit']
])test('hard cap '+JSON.stringify(limits),async()=>{await reject(zip(parts()),code,{limits});});
test('limits only lower hard caps and options are explicit',async()=>{
 await reject(zip(parts()),'options_invalid',{sheetName:undefined});
 await reject(zip(parts()),'options_invalid',{guess:true});
 for(const limits of [{maxRows:0},{maxRows:VISTOS_XLSX_LIMITS.maxRows+1},JSON.parse('{"__proto__":1}')])
  await reject(zip(parts()),'limits_invalid',{limits});
 await reject('PRIVATE','source_invalid');
});
test('actual inflation above a forged declared size is stopped; excessive claimed expansion fails before inflate',async()=>{
 const p=parts();p.set('extra.xml','x'.repeat(100000));
 await reject(zip(p,{method:8}),'zip_expansion_limit');
 const b=zip(parts(),{method:8}),v=new DataView(b.buffer),cp=directoryOffsets(b)[0],local=v.getUint32(cp+42,true),small=Math.floor(v.getUint32(cp+24,true)/2);
 v.setUint32(cp+24,small,true);v.setUint32(local+22,small,true);await reject(b,'zip_expansion_limit');
});
test('pages retain bounded typed rows and a late malformed cell never emits completion',async()=>{
 const body=Array.from({length:20},(_,i)=>row(i+1,inline('A'+(i+1),'č'.repeat(100)))).join('');
 const r=await collect(zip(parts({sheetBody:sheet(body)})),{limits:{maxPageRows:3,maxPageBytes:2048}});
 assert.equal(r.rows.length,20);
 for(const p of r.pages){assert.ok(p.rows.length<=3);assert.ok(enc(JSON.stringify(p)).length<=2048);assert.equal(p.parseComplete,false);}
 const bad=sheet(row(1,number('A1','1'))+row(2,'<c r="A2"><f>PRIVATE()</f><v>2</v></c>'));
 const events=await reject(zip(parts({sheetBody:bad})),'formula_unsupported',{limits:{maxPageRows:1}});
 assert.equal(events.filter(e=>e.type==='page').length,1);
});
test('input snapshot and workbook metadata remain independent of caller mutations',async()=>{
 const bytes=zip(parts()),seen=[];
 for await(const e of readVistosXlsx(bytes,{sheetName:'Company',limits:{maxPageRows:1}})){
  if(e.type==='workbook'){bytes.fill(0);e.sheets[0].name='MUTATED';}
  if(e.type==='page')seen.push(e.sheetName);
 }
 assert.deepEqual(seen,['Company','Company']);
});
test('large sparse dimension cannot force allocation and 1000 synthetic rows stay paged',async()=>{
 const body=Array.from({length:1000},(_,i)=>row(i+1,number('A'+(i+1),String(i)))).join('');
 const content=xml('worksheet','<dimension ref="A1:XFD1048576"/><sheetData>'+body+'</sheetData>');
 const r=await collect(zip(parts({sheetBody:content})));
 assert.equal(r.rows.length,1000);assert.equal(r.pages.length,2);
});

test('unindexed prelude/padding cannot hide extra ZIP payload',async()=>{
 const original=zip(parts()),b=new Uint8Array(original.length+1);b.set(original,1);
 const v=new DataView(b.buffer),end=b.length-22,old=new DataView(original.buffer),oldEnd=original.length-22;
 const dir=old.getUint32(oldEnd+16,true);v.setUint32(end+16,dir+1,true);
 let at=dir+1;for(let i=0;i<old.getUint16(oldEnd+10,true);i++){
  v.setUint32(at+42,v.getUint32(at+42,true)+1,true);at+=46+v.getUint16(at+28,true)+v.getUint16(at+30,true)+v.getUint16(at+32,true);
 }
 await reject(b,'zip_overlap_or_gap');
});

for(const malformed of [
 '<worksheet xmlns="'+M+'"><sheetData/><!--bad---></worksheet>',
 '<?xml encoding="UTF-8" version="1.0"?><worksheet xmlns="'+M+'"><sheetData/></worksheet>',
 '<worksheet xmlns="'+M+'" xmlns:p="http://www.w3.org/XML/1998/namespace"><sheetData/></worksheet>',
 '<worksheet xmlns="'+M+'"><sheetData/><x:foo xmlns:x="http://www.w3.org/2000/xmlns/"/></worksheet>',
 '<worksheet xmlns="'+M+'"><sheetData\u00a0/></worksheet>'
])test('malformed comment, declaration, reserved namespace or markup whitespace is rejected',async()=>{
 await reject(zip(parts({sheetBody:malformed})));
});
test('omitted style uses effective default zero while preserving the original absence',async()=>{
 const p=parts({sheetBody:sheet(row(1,number('A1','60.25'))),
  styles:xml('styleSheet','<cellXfs count="1"><xf numFmtId="14"/></cellXfs>')});
 const r=await collect(zip(p)),cell=r.rows[0].cells[0];
 assert.equal(cell.styleIndex,null);assert.equal(cell.effectiveStyleIndex,0);
 assert.equal(cell.numberFormatId,14);assert.equal(cell.value,'60.25');
});
test('row limit diagnostics identify the offending actual Excel row',async()=>{
 await assert.rejects(collect(zip(parts({sheetBody:sheet(row(2,'')+row(99,''))})),{limits:{maxRows:1}}),
  e=>e.code==='vistos_xlsx_row_limit'&&e.rowNumber===99);
});
test('exact 8 MiB selected XML part parses and one-byte oversize is rejected explicitly',async()=>{
 const prefix='<worksheet xmlns="'+M+'"><sheetData>'+row(1,number('A1','123.4500'))+'</sheetData><!--';
 const suffix='--></worksheet>',target=VISTOS_XLSX_LIMITS.maxPartBytes;
 const padding='X'.repeat(target-enc(prefix).length-enc(suffix).length);
 const sheetBody=prefix+padding+suffix;
 assert.equal(enc(sheetBody).length,8388608);
 const r=await collect(zip(parts({sheetBody})));
 assert.equal(r.rows[0].cells[0].value,'123.4500');assert.equal(r.complete.parseComplete,true);
 await reject(zip(parts({sheetBody:prefix+padding+'X'+suffix})),'zip_expansion_limit');
});
