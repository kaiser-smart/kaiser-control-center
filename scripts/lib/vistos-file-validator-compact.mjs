// Private read-only protocol validator. A passed report NEVER grants writes.
export const VISTOS_FILE_LIMITS=Object.freeze({maxRows:200000,maxIdentities:200000,
 maxColumns:250,maxSchemaFields:250,maxCellChars:100000,maxPageRows:500,maxPageBytes:1048576,
 maxBatchRows:500,maxBatchBytes:1048576,maxIssues:200,maxContractBytes:65536,maxSourceBytes:20000000});
const enc=new TextEncoder(),size=v=>enc.encode(JSON.stringify(v)).length;
const positive=(v,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>0&&v<=max;
const nonnegative=(v,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
const blank=v=>v===null||v===undefined||typeof v==='string'&&!v.trim();
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const normal=v=>typeof v==='string'?v.normalize('NFC').trim():'';
class FileFailure extends Error {constructor(code){super(code);this.code=code;}}
function limitsFor(input) {
 const out={...VISTOS_FILE_LIMITS};
 if(input!==undefined){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new FileFailure('file_limits_invalid');
  for(const [k,v] of Object.entries(input)){
   if(!Object.hasOwn(out,k)||!positive(v,out[k]))throw new FileFailure('file_limits_invalid');out[k]=v;
  }
 }
 return out;
}
/**
 * source must be a trusted server decoder's async event iterator, never client
 * JSON. runtimeSchema must be loaded by the server, never upload-supplied.
 * This module performs no authorization, archive lookup, API or storage writes.
 */
// Dependency factory receives pinned trusted server imports, never upload-provided functions.
export function createCompactVistosFileValidator(dependencies) {
 const {preflightVistosExport,isVistosExportFooter,numericId}=dependencies;
 if([preflightVistosExport,isVistosExportFooter,numericId].some(f=>typeof f!=='function'))throw new TypeError('validator_services_invalid');
 return async function validateVistosFile(source,options,runtimeSchema) {
 let limits={...VISTOS_FILE_LIMITS},closed=false,marker=null;
 const result={version:'vistos-file-validation-v1',status:'incomplete',parseComplete:false,
  validationPassed:false,writeReady:false,canStage:false,fileIdentityVerified:false,sourceCoverageVerified:false,
  summary:{pages:0,observedRows:0,sourceRows:0,preambleRows:0,emptyRows:0,dataRows:0,footerRows:0,
   uniqueSourceIds:0,duplicateOccurrences:0,duplicateIdentities:0},
  issueCounts:{error:0,warning:0,byCode:Object.create(null),truncated:false},issues:[],
  reviewRequired:['file_integrity','source_coverage','company_scope','source_relations','delta_cutover']};
 const add=(severity,code,position={})=>{
  result.issueCounts[severity]++;result.issueCounts.byCode[code]=(result.issueCounts.byCode[code]||0)+1;
  if(result.issues.length<limits.maxIssues)result.issues.push({severity,code,...position});
 };
 const fail=code=>{throw new FileFailure(code);};
 let schema,cfg,columns=null,headerPosition=null,mapping=[],idIndex=-1,book=null,configKey=null;
 let pending=null,batch=[],batchBytes=0,lastRecord=1,lastLine=0,lastXlsxRow=0,sourceBytes=0;
 const identities=new Map(),positionBlocks=[],reportedPositions=new Map();
 const csvPositionFields=['recordNumber','rowNumber','startLine','endLine'];
 // A positive slot is first-seen; a negative slot has already been duplicated.
 // numericId accepts only canonical positive safe integers, so Number is injective.
 function rememberPosition(p){
  const slot=identities.size,block=slot>>>10,row=slot&1023;
  const fields=cfg.format==='csv'?csvPositionFields:['rowNumber'];
  if(!positionBlocks[block])positionBlocks[block]=cfg.format==='csv'?new Float64Array(1024*fields.length):new Uint32Array(1024);
  const values=positionBlocks[block],offset=row*fields.length;
  for(let i=0;i<fields.length;i++)values[offset+i]=p[fields[i]]??0;
  return slot+1;
 }
 function reportedPosition(slot){
  slot=Math.abs(slot);
  if(reportedPositions.has(slot))return reportedPositions.get(slot);
  const index=slot-1,fields=cfg.format==='csv'?csvPositionFields:['rowNumber'],values=positionBlocks[index>>>10],offset=(index&1023)*fields.length,out={};
  for(let i=0;i<fields.length;i++)if(values[offset+i]>0)out[fields[i]]=values[offset+i];
  // Called only for a sampled issue: this cache cannot exceed maxIssues.
  reportedPositions.set(slot,out);return out;
 }
 function position(p){
  const out={};for(const k of ['recordNumber','rowNumber','startLine','endLine'])if(positive(p?.[k]))out[k]=p[k];
  return out;
 }
 function merge(report,records=[],excludeDuplicates=false){
  const duplicates=excludeDuplicates?(report.issueCounts.byCode.duplicate_source_identity||0):0;
  result.issueCounts.error+=report.issueCounts.error-duplicates;result.issueCounts.warning+=report.issueCounts.warning;
  for(const [code,n] of Object.entries(report.issueCounts.byCode)){
   if(excludeDuplicates&&code==='duplicate_source_identity')continue;
   result.issueCounts.byCode[code]=(result.issueCounts.byCode[code]||0)+n;
  }
  for(const issue of report.issues){
   if(excludeDuplicates&&issue.code==='duplicate_source_identity')continue;
   if(result.issues.length>=limits.maxIssues)break;
   const sourceRecord=records[issue.rowNumber-2],out={severity:issue.severity,code:issue.code};
   if(sourceRecord)Object.assign(out,position(sourceRecord.position));
   if(issue.columnNumber)out.columnNumber=issue.columnNumber;
   else if(typeof issue.column==='string'){
    const index=columns.findIndex(c=>normal(c)===issue.column);if(index>=0)out.columnNumber=index+1;
   }
   if(issue.firstRowNumber&&records[issue.firstRowNumber-2])out.firstPosition=position(records[issue.firstRowNumber-2].position);
   result.issues.push(out);
  }
 }
 async function header(cells,p){
  if(!Array.isArray(cells)||!cells.length||cells.length>limits.maxColumns||cells.some(c=>typeof c!=='string'||c.length>limits.maxCellChars))fail('file_header_invalid');
  if(columns!==null){if(!same(cells,columns)||!same(position(p),headerPosition))fail('file_header_changed');return;}
  columns=[...cells];headerPosition=position(p);
  const checked=await preflightVistosExport({entity:cfg.entity,columns,rows:[]},schema,{phase:'header',maxIssues:1024,maxColumns:limits.maxColumns});
  merge(checked);
  if(checked.headerValid!==true)fail('file_header_invalid');
  mapping=checked.columns.map(c=>({index:c.columnNumber-1,field:schema.fields.find(f=>f.key===c.apiField)}));
  const ids=mapping.filter(m=>m.field?.role==='id');if(ids.length!==1)fail('file_header_invalid');idIndex=ids[0].index;
 }
 async function flush(){
  if(!batch.length)return;
  const records=batch;batch=[];batchBytes=0;
  const report=await preflightVistosExport({entity:cfg.entity,columns,rows:records.map(r=>r.cells)},schema,
   {phase:'rows',recognizeFooter:false,maxRows:limits.maxBatchRows,maxColumns:limits.maxColumns,
    maxCellChars:limits.maxCellChars,maxIssues:limits.maxIssues});
  merge(report,records,true);
 }
 async function queue(record){
  const bytes=size(record.cells);
  if(bytes>limits.maxBatchBytes)fail('file_batch_limit');
  if(batch.length&&(batch.length>=limits.maxBatchRows||batchBytes+bytes>limits.maxBatchBytes))await flush();
  result.summary.dataRows++;
  const id=numericId(record.cells[idIndex]);
  if(id){
   const key=Number(id),old=identities.get(key);
   if(old){
    if(old>0){result.summary.duplicateIdentities++;identities.set(key,-old);}
    result.summary.duplicateOccurrences++;
    if(result.issues.length<limits.maxIssues)add('error','duplicate_source_identity',{...position(record.position),firstPosition:reportedPosition(old)});
    else add('error','duplicate_source_identity');
   }else{
    if(identities.size>=limits.maxIdentities)fail('file_identity_limit');
    identities.set(key,rememberPosition(record.position));
   }
  }
  batch.push(record);batchBytes+=bytes;
 }
 async function admit(cells,p,footerEligible=true){
  if(++result.summary.sourceRows>limits.maxRows)fail('file_row_limit');
  if(!Array.isArray(cells)||cells.length>limits.maxColumns||cells.some(c=>c!==null&&typeof c!=='string'&&typeof c!=='boolean'||typeof c==='string'&&c.length>limits.maxCellChars))fail('file_cells_invalid');
  if(cells.every(blank)){result.summary.emptyRows++;return;}
  if(pending)await queue(pending);pending={cells,position:p,footerEligible};
 }
 function xlsxCells(row,isHeader){
  if(!row||!positive(row.rowNumber,1048576)||row.rowNumber<=lastXlsxRow||!Array.isArray(row.cells)||row.cells.length>limits.maxColumns)fail('file_xlsx_row_invalid');
  lastXlsxRow=row.rowNumber;const values=[];
  for(let i=0;i<row.cells.length;i++){
   const cell=row.cells[i];if(cell===null){values.push(null);continue;}
   if(!cell||typeof cell!=='object'||!['blank','string','number','boolean','date','error'].includes(cell.type))fail('file_xlsx_cell_invalid');
   let col=i+1,label='';while(col){col--;label=String.fromCharCode(65+col%26)+label;col=Math.floor(col/26);}
   if(cell.address!==label+row.rowNumber)fail('file_xlsx_cell_invalid');
   const value=cell.value;
   if(cell.type==='blank'&&value!==null||cell.type==='boolean'&&typeof value!=='boolean'||
    !['blank','boolean'].includes(cell.type)&&typeof value!=='string'||
    typeof value==='string'&&value.length>limits.maxCellChars)fail('file_xlsx_cell_invalid');
   if(isHeader){
    if(cell.type!=='string'&&cell.type!=='blank')add('error','xlsx_header_cell_type_invalid',{rowNumber:row.rowNumber,columnNumber:i+1});
    values.push(cell.type==='string'?value:'');continue;
   }
   if(cell.type==='error')add('error','xlsx_error_cell',{rowNumber:row.rowNumber,columnNumber:i+1});
   const field=mapping.find(m=>m.index===i)?.field;
   if(field&&['date','datetime'].includes(field.type)&&!blank(value)){
    if(cell.type==='number'&&field.encoding!==book.dateSystem)
     add('error','xlsx_date_serial_contract_required',{rowNumber:row.rowNumber,columnNumber:i+1});
    else if(cell.type!=='number'&&['excel1900','excel1904'].includes(field.encoding))
     add('error','xlsx_date_cell_encoding_mismatch',{rowNumber:row.rowNumber,columnNumber:i+1});
   }
   values.push(value);
  }
  return values;
 }
 function metadata(e){
  const expected=cfg.format==='csv'?'vistos-csv-v1':'vistos-xlsx-v1';
  if(e.version!==expected||e.writeReady!==false)fail('file_decoder_protocol_invalid');
  if(cfg.format==='csv'){
   if(!['utf-8','utf-16le','utf-16be','windows-1250'].includes(e.encoding)||![',',';','\t'].includes(e.delimiter))fail('file_decoder_protocol_invalid');
   const key=JSON.stringify([e.encoding,e.delimiter]);if(configKey&&configKey!==key)fail('file_decoder_config_changed');configKey=key;
   if(!nonnegative(e.sourceBytesRead,limits.maxSourceBytes)||e.sourceBytesRead<sourceBytes)fail('file_source_count_invalid');sourceBytes=e.sourceBytesRead;
  }else{
   if(e.sheetName!==cfg.sheetName||!['excel1900','excel1904'].includes(e.dateSystem))fail('file_decoder_protocol_invalid');
   const key=JSON.stringify([e.sheetName,e.dateSystem]);if(configKey&&configKey!==key)fail('file_decoder_config_changed');configKey=key;
  }
 }
 try{
  limits=limitsFor(options?.limits);
  if(!options||!['csv','xlsx'].includes(options.format)||!/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(options.entity||'')||
   Object.keys(options).some(k=>!['format','entity','sheetName','headerRow','limits'].includes(k)))fail('file_options_invalid');
  const headerRow=options.headerRow??1;
  if(!positive(headerRow,1048576)||options.format==='csv'&&(headerRow!==1||options.sheetName!==undefined)||
   options.format==='xlsx'&&(typeof options.sheetName!=='string'||!options.sheetName||options.sheetName.length>31))fail('file_options_invalid');
  cfg={entity:options.entity,format:options.format,headerRow,sheetName:options.sheetName};
  if(!runtimeSchema||size(runtimeSchema)>limits.maxContractBytes)fail('file_schema_invalid');
  schema=structuredClone(runtimeSchema);
  if(schema.verified!==true||schema.entity!==cfg.entity||!Array.isArray(schema.fields)||schema.fields.length>limits.maxSchemaFields)fail('file_schema_invalid');
  if(!source||typeof source[Symbol.asyncIterator]!=='function')fail('file_source_invalid');
  for await(const received of source){
   if(!received||typeof received!=='object'||size(received)>limits.maxPageBytes)fail('file_page_limit');
   const e=structuredClone(received);
   if(marker)fail('file_events_after_completion');
   metadata(e);
   if(e.type==='workbook'){
    if(cfg.format!=='xlsx'||book||result.summary.pages||e.parseComplete!==false||!positive(e.sourceBytes,limits.maxSourceBytes))fail('file_decoder_protocol_invalid');
    book={sheetName:e.sheetName,dateSystem:e.dateSystem,sourceBytes:e.sourceBytes};sourceBytes=e.sourceBytes;continue;
   }
   if(e.type==='page'){
    if(e.parseComplete!==false||e.pageNumber!==result.summary.pages+1||!Array.isArray(e.rows)||!e.rows.length||e.rows.length>limits.maxPageRows)fail('file_page_sequence_invalid');
    result.summary.pages++;
    if(cfg.format==='csv'){
     if(!e.header||e.header.recordNumber!==1||e.header.startLine!==1||!positive(e.header.endLine)||e.header.endLine<e.header.startLine)fail('file_position_invalid');
     if(columns===null)lastLine=e.header.endLine;
     await header(e.columns,e.header);
     if(!Array.isArray(e.positions)||e.positions.length!==e.rows.length)fail('file_position_invalid');
     for(let i=0;i<e.rows.length;i++){
      const p=e.positions[i];
      if(!p||p.recordNumber!==++lastRecord||!positive(p.startLine)||!positive(p.endLine)||p.startLine!==lastLine+1||p.endLine<p.startLine)fail('file_position_invalid');
      if(!Array.isArray(e.rows[i])||e.rows[i].some(c=>typeof c!=='string'))fail('file_csv_cell_invalid');
      lastLine=p.endLine;result.summary.observedRows++;await admit(e.rows[i],position(p));
     }
    }else{
     if(!book)fail('file_decoder_protocol_invalid');
     for(const row of e.rows){
      result.summary.observedRows++;
      if(result.summary.observedRows>limits.maxRows+1)fail('file_row_limit');
      const isHeader=row?.rowNumber===cfg.headerRow,cells=xlsxCells(row,isHeader),p={rowNumber:row.rowNumber};
      if(row.rowNumber<cfg.headerRow){result.summary.preambleRows++;continue;}
      if(isHeader){await header(cells.map(v=>v??''),p);continue;}
      if(columns===null)fail('file_header_missing');
      await admit(cells,p,row.cells[0]?.type==='string'&&row.cells.slice(1).every(c=>c===null||c.type==='blank'||c.type==='string'&&blank(c.value)));
     }
    }
   }else if(e.type==='complete'){
    if(e.parseComplete!==true||e.sourceCoverageVerified!==false||e.pages!==result.summary.pages)fail('file_completion_count_invalid');
    if(cfg.format==='csv'){
     if(!e.header||e.header.recordNumber!==1||e.header.startLine!==1||!positive(e.header.endLine))fail('file_position_invalid');
     await header(e.columns,e.header);
     if(e.dataRows!==result.summary.sourceRows||e.records!==result.summary.sourceRows+1)fail('file_completion_count_invalid');
    }else if(!book||e.sourceBytes!==book.sourceBytes||e.observedRows!==result.summary.observedRows)fail('file_completion_count_invalid');
    marker=e;
   }else fail('file_decoder_protocol_invalid');
  }
  closed=true;
  if(!marker)fail('file_completion_missing');
  if(columns===null)fail('file_header_missing');
  // The pending last nonempty record becomes a footer only after true source EOF.
  if(pending){if(pending.footerEligible&&isVistosExportFooter(pending.cells))result.summary.footerRows=1;else await queue(pending);pending=null;}
  await flush();
  if(!result.summary.dataRows)add('error','export_has_no_data_rows');
  if(result.summary.preambleRows)add('warning','explicit_header_preamble_skipped');
  result.parseComplete=true;
 }catch(error){
  add('error',error instanceof FileFailure?error.code:'file_decoder_failed');
  if(error instanceof FileFailure&&!['file_completion_missing'].includes(error.code))result.status='rejected';
 }
 result.summary.uniqueSourceIds=identities.size;
 result.issueCounts.truncated=result.issueCounts.error+result.issueCounts.warning>result.issues.length;
 result.checkedToEOF=closed;result.sourceBytes=sourceBytes;
 result.validationPassed=result.parseComplete&&result.issueCounts.error===0&&result.summary.dataRows>0;
 result.status=result.validationPassed?'validated_for_review':result.parseComplete?'rejected':result.status;
 return result;
};
}
