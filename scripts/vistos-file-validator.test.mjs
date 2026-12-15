import assert from 'node:assert/strict';
import {test} from 'node:test';
import {webcrypto} from 'node:crypto';
import {validateVistosFile,VISTOS_FILE_LIMITS} from '../functions/_lib/vistos-file-validator.js';
import {preflightVistosExport,isVistosExportFooter} from '../functions/_lib/vistos-export-preflight.js';
globalThis.crypto ||=webcrypto;
const stamp='2026-12-15T10:00:00Z';
const schema=()=>({verified:true,entity:'Company',revision:'synthetic-v1',fields:[
 {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Name',type:'text',headers:['Name']},
 {key:'Modified',type:'datetime',role:'modified',headers:['Modified']}]});
const context={format:'csv',entity:'Company'};
const data=(id,name='Synthetic')=>[String(id),name,stamp];
const footer=['Vyexportováno z Vistosu dne 15. 12. 2026 v 12:00'];
function csvEvents(rows,{columns=['Id','Name','Modified'],pageRows=2}={}){
 const meta={version:'vistos-csv-v1',encoding:'utf-8',delimiter:';',writeReady:false,sourceBytesRead:1000},
  header={recordNumber:1,startLine:1,endLine:1},events=[];let page=0;
 for(let at=0;at<rows.length;at+=pageRows)events.push({...meta,type:'page',pageNumber:++page,parseComplete:false,
  columns:[...columns],header:{...header},rows:rows.slice(at,at+pageRows).map(r=>[...r]),
  positions:rows.slice(at,at+pageRows).map((_,i)=>({recordNumber:at+i+2,startLine:at+i+2,endLine:at+i+2}))});
 events.push({...meta,type:'complete',parseComplete:true,sourceCoverageVerified:false,columns:[...columns],header,
  dataRows:rows.length,records:rows.length+1,pages:page});return events;
}
async function* stream(events){yield* events;}
const run=(events,patch={},contract=schema())=>validateVistosFile(stream(events),{...context,...patch},contract);
const str=(address,value)=>({address,type:'string',sourceType:'inlineStr',raw:null,value,styleIndex:null});
const num=(address,value)=>({address,type:'number',sourceType:'n',raw:value,value,styleIndex:null});
function xlsxEvents(rows,{dateSystem='excel1900',pageRows=2}={}){
 const meta={version:'vistos-xlsx-v1',sheetName:'Company',dateSystem,writeReady:false};
 const events=[{...meta,type:'workbook',parseComplete:false,sourceBytes:1000,sheets:[{name:'Company',visibility:'visible'}]}];let page=0;
 for(let at=0;at<rows.length;at+=pageRows)events.push({...meta,type:'page',pageNumber:++page,parseComplete:false,rows:rows.slice(at,at+pageRows)});
 events.push({...meta,type:'complete',parseComplete:true,sourceCoverageVerified:false,sourceBytes:1000,observedRows:rows.length,pages:page});
 return events;
}
const xrun=(events,patch={},contract=schema())=>run(events,{format:'xlsx',sheetName:'Company',...patch},contract);
test('valid multi-page file preserves global counts and never grants stage/write authority',async()=>{
 const r=await run(csvEvents([data(1),data(2),data(3)]));
 assert.equal(r.validationPassed,true);assert.equal(r.parseComplete,true);assert.equal(r.checkedToEOF,true);
 assert.equal(r.summary.sourceRows,3);assert.equal(r.summary.dataRows,3);assert.equal(r.summary.uniqueSourceIds,3);
 assert.equal(r.writeReady,false);assert.equal(r.canStage,false);assert.equal(r.fileIdentityVerified,false);assert.equal(r.sourceCoverageVerified,false);
});
test('duplicates crossing both decoder pages and validation batches are detected globally',async()=>{
 const r=await run(csvEvents([data(1),data(2),data(1,'Changed')],{pageRows:1}),{limits:{maxBatchRows:1}});
 assert.equal(r.validationPassed,false);assert.equal(r.summary.duplicateOccurrences,1);assert.equal(r.summary.duplicateIdentities,1);
 assert.equal(r.issueCounts.byCode.duplicate_source_identity,1);
 const issue=r.issues.find(i=>i.code==='duplicate_source_identity');
 assert.equal(issue.recordNumber,4);assert.deepEqual(issue.firstPosition,{recordNumber:2,startLine:2,endLine:2});
});
test('within-batch duplicates are not counted twice by preflight and the global index',async()=>{
 const r=await run(csvEvents([data(1),data(1),data(1)]));
 assert.equal(r.issueCounts.byCode.duplicate_source_identity,2);assert.equal(r.summary.duplicateOccurrences,2);
});
test('only the final nonempty record is a footer, including when empty records follow it',async()=>{
 const r=await run(csvEvents([data(1),footer,[''],['',''] ],{pageRows:1}));
 assert.equal(r.validationPassed,true);assert.equal(r.summary.footerRows,1);assert.equal(r.summary.dataRows,1);assert.equal(r.summary.emptyRows,2);
});
test('footer-looking records in the middle or at a page boundary remain data and fail identity validation',async()=>{
 const r=await run(csvEvents([data(1),footer,data(2),footer],{pageRows:2}));
 assert.equal(r.summary.footerRows,1);assert.equal(r.summary.dataRows,3);
 assert.equal(r.validationPassed,false);assert.ok(r.issueCounts.byCode.invalid_source_id);
 assert.equal(r.issues.find(i=>i.code==='invalid_source_id').recordNumber,3);
});
test('missing completion never hides the pending footer',async()=>{
 const events=csvEvents([data(1),footer]);events.pop();const r=await run(events);
 assert.equal(r.parseComplete,false);assert.equal(r.validationPassed,false);assert.equal(r.summary.footerRows,0);
 assert.equal(r.issueCounts.byCode.file_completion_missing,1);
});
test('header-only, footer-only and empty-only files are rejected as no data',async()=>{
 for(const rows of [[],[footer],[['']]]){
  const r=await run(csvEvents(rows));assert.equal(r.parseComplete,true);assert.equal(r.validationPassed,false);
  assert.equal(r.issueCounts.byCode.export_has_no_data_rows,1);
 }
});
test('header warnings are counted once regardless of the number of row batches',async()=>{
 const contract=schema();contract.fields.pop();
 const r=await run(csvEvents([['1','a'],['2','b'],['3','c']],{columns:['Id','Name'],pageRows:1}),
  {limits:{maxBatchRows:1}},contract);
 assert.equal(r.validationPassed,true);assert.equal(r.issueCounts.byCode.source_modified_column_missing,1);
});
test('duplicate captions, changed headers and missing identity contracts remain blocked',async()=>{
 let e=csvEvents([['1','2']],{columns:['Id','Id']});let r=await run(e);
 assert.equal(r.validationPassed,false);assert.ok(r.issueCounts.byCode.duplicate_column_header);
 e=csvEvents([data(1),data(2)],{pageRows:1});e[1].columns[1]='Changed';r=await run(e);
 assert.equal(r.issueCounts.byCode.file_header_changed,1);
 const c=schema();c.fields.shift();r=await run(csvEvents([data(1)]),{},c);assert.equal(r.validationPassed,false);
});
for(const mutate of [
 e=>{e[0].pageNumber=2;},
 e=>{e[0].positions[0].recordNumber=9;},
 e=>{e[0].positions[0].startLine=0;},
 e=>{e[0].positions=[];},
 e=>{e[0].rows[0][0]=true;},
 e=>{e[0].parseComplete=true;},
 e=>{e[0].writeReady=true;},
 e=>{e.at(-1).dataRows=99;},
 e=>{e.at(-1).pages=99;},
 e=>{e.at(-1).records=99;},
 e=>{e.at(-1).sourceCoverageVerified=true;},
 e=>{e.at(-1).sourceBytesRead=999;},
 e=>{e.at(-1).encoding='utf-16le';},
 e=>{e.at(-1).header=null;},
 e=>{e.push({...e.at(-1)});},
 e=>{e.push({...e[0]});},
])test('malformed decoder protocol cannot produce a passed report',async()=>{
 const e=csvEvents([data(1)]);mutate(e);const r=await run(e);
 assert.equal(r.validationPassed,false);assert.equal(r.parseComplete,false);
});
test('decoder errors, including errors after a marker, are scrubbed and never pass',async()=>{
 for(const after of [false,true]){
  const events=csvEvents([data(1)]);if(!after)events.pop();
  const source=(async function*(){yield* events;throw Error('PRIVATE_TOKEN');})();
  const r=await validateVistosFile(source,context,schema());
  assert.equal(r.validationPassed,false);assert.equal(r.parseComplete,false);assert.equal(r.issueCounts.byCode.file_decoder_failed,1);
  assert.ok(!JSON.stringify(r).includes('PRIVATE'));
 }
});
test('no source values, header captions or identities are copied into issues',async()=>{
 const e=csvEvents([['PRIVATE_ID','PRIVATE_VALUE','PRIVATE_CLOCK']],{columns:['Id','Name','Modified']});
 const r=await run(e);assert.equal(r.validationPassed,false);assert.ok(!JSON.stringify(r).includes('PRIVATE'));
});
test('issue samples are bounded while counts remain complete',async()=>{
 const rows=Array.from({length:10},()=>['PRIVATE','x','bad']);
 const r=await run(csvEvents(rows),{limits:{maxIssues:2}});
 assert.equal(r.issues.length,2);assert.ok(r.issueCounts.error>=20);assert.equal(r.issueCounts.truncated,true);
});
for(const [limits,expected] of [
 [{maxRows:1},'file_row_limit'],[{maxIdentities:1},'file_identity_limit'],
 [{maxColumns:1},'file_header_invalid'],[{maxSchemaFields:1},'file_schema_invalid'],[{maxCellChars:3},'file_header_invalid'],
 [{maxPageRows:1},'file_page_sequence_invalid'],[{maxPageBytes:100},'file_page_limit'],
 [{maxBatchBytes:1},'file_batch_limit'],[{maxContractBytes:10},'file_schema_invalid'],
 [{maxSourceBytes:1},'file_source_count_invalid'],
])test('bounded file validation limit '+JSON.stringify(limits),async()=>{
 const r=await run(csvEvents([data(1),data(2)]),{limits});
 assert.equal(r.validationPassed,false);assert.ok(r.issueCounts.byCode[expected],JSON.stringify(r.issueCounts));
});
test('unknown or elevated limits and invalid schemas fail before touching the decoder',async()=>{
 let touched=false;const source={async *[Symbol.asyncIterator](){touched=true;yield* csvEvents([data(1)]);}};
 for(const limits of [{maxRows:VISTOS_FILE_LIMITS.maxRows+1},{maxRows:0},JSON.parse('{"__proto__":1}')]){
  const r=await validateVistosFile(source,{...context,limits},schema());assert.equal(r.issueCounts.byCode.file_limits_invalid,1);
 }
 for(const contract of [null,{...schema(),verified:false},{...schema(),entity:'Other'}]){
  const r=await validateVistosFile(source,context,contract);assert.equal(r.issueCounts.byCode.file_schema_invalid,1);
 }
 assert.equal(touched,false);
});
test('runtime schema and options are snapshotted before asynchronous source reads',async()=>{
 const c=schema(),o={...context};let start;
 const gate=new Promise(r=>start=r);
 const source=(async function*(){await gate;yield* csvEvents([data(1)]);})();
 const result=validateVistosFile(source,o,c);c.fields=[];o.entity='Other';start();
 assert.equal((await result).validationPassed,true);
});
test('XLSX typed rows preserve exact values and actual sparse row positions',async()=>{
 const rows=[{rowNumber:1,cells:[str('A1','Id'),str('B1','Name'),str('C1','Modified')]},
  {rowNumber:9,cells:[num('A9','1'),str('B9','Synthetic'),str('C9',stamp)]},
  {rowNumber:20,cells:[num('A20','1'),str('B20','Changed'),str('C20',stamp)]}];
 const r=await xrun(xlsxEvents(rows,{pageRows:1}));
 assert.equal(r.summary.sourceRows,2);assert.equal(r.summary.duplicateOccurrences,1);
 const i=r.issues.find(i=>i.code==='duplicate_source_identity');assert.equal(i.rowNumber,20);assert.deepEqual(i.firstPosition,{rowNumber:9});
});
test('XLSX numeric dates require an explicit matching workbook encoding contract',async()=>{
 const c={verified:true,entity:'Company',revision:'date-v1',fields:[
  {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Created',type:'date',role:'created',headers:['Created']}]};
 const rows=[{rowNumber:1,cells:[str('A1','Id'),str('B1','Created')]},{rowNumber:2,cells:[num('A2','1'),num('B2','44000')]}];
 let r=await xrun(xlsxEvents(rows),{},c);assert.equal(r.validationPassed,false);assert.equal(r.issueCounts.byCode.xlsx_date_serial_contract_required,1);
 c.fields[1].encoding='excel1900';r=await xrun(xlsxEvents(rows),{},c);assert.equal(r.validationPassed,true);
 r=await xrun(xlsxEvents(rows,{dateSystem:'excel1904'}),{},c);assert.equal(r.validationPassed,false);
});
test('XLSX explicit text-date cells cannot inherit a numeric serial contract silently',async()=>{
 const c={verified:true,entity:'Company',revision:'date-v1',fields:[
  {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Created',type:'date',headers:['Created'],encoding:'excel1900'}]};
 const rows=[{rowNumber:1,cells:[str('A1','Id'),str('B1','Created')]},{rowNumber:2,cells:[num('A2','1'),str('B2','2026-12-15')]}];
 const r=await xrun(xlsxEvents(rows),{},c);assert.equal(r.issueCounts.byCode.xlsx_date_cell_encoding_mismatch,1);
});
test('Excel error cells stay errors even when the column is unmapped or otherwise blank',async()=>{
 const rows=[{rowNumber:1,cells:[str('A1','Id'),str('B1','Name'),str('C1','Modified'),str('D1','Unknown')]},
  {rowNumber:2,cells:[num('A2','1'),str('B2','a'),str('C2',stamp),{address:'D2',type:'error',value:'PRIVATE',raw:'PRIVATE'}]}];
 const r=await xrun(xlsxEvents(rows));assert.equal(r.validationPassed,false);assert.equal(r.issueCounts.byCode.xlsx_error_cell,1);
 assert.ok(!JSON.stringify(r).includes('PRIVATE'));
});
test('XLSX explicit header row preserves skipped preamble counts and never guesses a missing header',async()=>{
 const rows=[{rowNumber:1,cells:[str('A1','Preamble')]},{rowNumber:3,cells:[str('A3','Id'),str('B3','Name'),str('C3','Modified')]},
  {rowNumber:7,cells:[num('A7','1'),str('B7','a'),str('C7',stamp)]}];
 const r=await xrun(xlsxEvents(rows),{headerRow:3});assert.equal(r.validationPassed,true);assert.equal(r.summary.preambleRows,1);
 assert.equal(r.issueCounts.byCode.explicit_header_preamble_skipped,1);
 const bad=await xrun(xlsxEvents(rows),{headerRow:2});assert.equal(bad.validationPassed,false);assert.equal(bad.issueCounts.byCode.file_header_missing,1);
});
test('XLSX workbook/page continuity and completion counts are mandatory',async()=>{
 const rows=[{rowNumber:1,cells:[str('A1','Id'),str('B1','Name'),str('C1','Modified')]},{rowNumber:2,cells:[num('A2','1'),str('B2','x'),str('C2',stamp)]}];
 for(const mutate of [e=>e.shift(),e=>e.at(-1).observedRows++,e=>e[1].sheetName='Other',e=>e[1].rows[1].cells[0].address='B2']){
  const e=xlsxEvents(rows);mutate(e);const r=await xrun(e);assert.equal(r.validationPassed,false);assert.equal(r.parseComplete,false);
 }
});
test('preflight legacy behavior is retained while file-validation phases cannot grant header-only readiness',async()=>{
 const payload={entity:'Company',columns:['Id','Name','Modified'],rows:[data(1),footer]};
 const legacy=await preflightVistosExport(payload,schema());assert.equal(legacy.summary.footerRowsSkipped,1);
 const disabled=await preflightVistosExport(payload,schema(),{recognizeFooter:false});assert.equal(disabled.summary.footerRowsSkipped,0);assert.equal(disabled.ok,false);
 const head=await preflightVistosExport({...payload,rows:[]},schema(),{phase:'header'});assert.equal(head.headerValid,true);assert.equal(head.canStage,false);
 assert.equal(isVistosExportFooter(footer),true);assert.equal(isVistosExportFooter([...footer,'nonempty']),false);
});
test('source iterator is closed when a structural failure stops validation early',async()=>{
 let closed=false;
 const e=csvEvents([data(1)]);e[0].pageNumber=9;
 const source=(async function*(){try{yield* e;}finally{closed=true;}})();
 const r=await validateVistosFile(source,context,schema());assert.equal(r.validationPassed,false);assert.equal(closed,true);
});

test('a footer-looking XLSX date cell cannot be silently reclassified as a string footer',async()=>{
 const rows=[{rowNumber:1,cells:[str('A1','Id'),str('B1','Name'),str('C1','Modified')]},
  {rowNumber:2,cells:[num('A2','1'),str('B2','x'),str('C2',stamp)]},
  {rowNumber:3,cells:[{address:'A3',type:'date',value:footer[0],raw:footer[0]}]}];
 const r=await xrun(xlsxEvents(rows));assert.equal(r.validationPassed,false);assert.equal(r.summary.footerRows,0);
});

test('equivalent position metadata with reordered keys does not masquerade as a changed header',async()=>{
 const e=csvEvents([data(1),data(2)],{pageRows:1});
 e[1].header={endLine:1,startLine:1,recordNumber:1};
 e.at(-1).header={startLine:1,recordNumber:1,endLine:1};
 const r=await run(e);assert.equal(r.validationPassed,true);
});
test('a narrow source column cap permits a wider trusted optional schema',async()=>{
 const r=await run(csvEvents([['1'],['2']],{columns:['Id'],pageRows:1}),{limits:{maxColumns:1}});
 assert.equal(r.validationPassed,true);assert.equal(r.summary.uniqueSourceIds,2);
});

test('an error-only XLSX row is invalid data, never an empty row',async()=>{
 const rows=[{rowNumber:1,cells:[str('A1','Id'),str('B1','Name'),str('C1','Modified')]},
  {rowNumber:2,cells:[{address:'A2',type:'error',value:'PRIVATE',raw:'PRIVATE'}]}];
 const r=await xrun(xlsxEvents(rows));assert.equal(r.validationPassed,false);
 assert.equal(r.summary.dataRows,1);assert.equal(r.summary.emptyRows,0);
 assert.equal(r.issueCounts.byCode.xlsx_error_cell,1);assert.equal(r.issueCounts.byCode.export_has_no_data_rows,undefined);
 assert.ok(!JSON.stringify(r).includes('PRIVATE'));
});
