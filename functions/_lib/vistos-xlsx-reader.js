import {openXlsxZip,xlsxLimits,XLSX_ZIP_LIMITS} from './vistos-xlsx-zip.js';
import {xlsxXml} from './vistos-xlsx-xml.js';

export const VISTOS_XLSX_LIMITS=Object.freeze({...XLSX_ZIP_LIMITS,maxSheets:32,maxRows:100000,
 maxColumns:250,maxCellChars:100000,maxRowChars:1000000,maxSharedStrings:100000,
 maxSharedChars:4000000,maxStyles:4096,maxXmlNodes:1000000,maxXmlDepth:32,
 maxXmlTextChars:200000,maxPageRows:500,maxPageBytes:1048576});
const MAIN='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG='http://schemas.openxmlformats.org/package/2006/relationships';
const CT='http://schemas.openxmlformats.org/package/2006/content-types';
const MIME='application/vnd.openxmlformats-officedocument.spreadsheetml.';
const enc=new TextEncoder(),jsonSize=x=>enc.encode(JSON.stringify(x)).length;
const attr=(e,k,ns='')=>e.attributes[ns+'|'+k];
const integer=(s,max,fail)=>{if(!/^(?:0|[1-9]\d*)$/.test(s||'')||!Number.isSafeInteger(Number(s))||Number(s)>max)fail('integer_invalid');return Number(s);};
const boolean=(s,fail)=>{if(s===undefined||s==='0'||s==='false')return false;if(s==='1'||s==='true')return true;fail('boolean_invalid');};
class XlsxFailure extends Error {constructor(code,location){super('vistos_xlsx_'+code);this.code=this.message;this.xlsxSafe=true;Object.assign(this,location);}}
function stringValue(text,limits,fail){
 const value=text.replace(/_x([0-9a-fA-F]{4})_/g,(_,hex)=>String.fromCharCode(parseInt(hex,16)));
 if(value.length>limits.maxCellChars)fail('cell_limit');
 for(let i=0;i<value.length;i++){
  const n=value.charCodeAt(i);
  if(n>=0xd800&&n<=0xdbff){const next=value.charCodeAt(++i);if(!(next>=0xdc00&&next<=0xdfff))fail('string_invalid');}
  else if(n>=0xdc00&&n<=0xdfff)fail('string_invalid');
 }
 return value;
}
function partTarget(owner,target,fail){
 if(typeof target!=='string'||!target||/[:\\%?#\s]/.test(target))fail('relationship_target_invalid');
 const segments=target.startsWith('/')?[]:owner.split('/').slice(0,-1);
 for(const s of target.split('/')){if(!s||s==='.')continue;if(s==='..'){if(!segments.length)fail('relationship_target_invalid');segments.pop();}else segments.push(s);}
 const out=segments.join('/');if(!out)fail('relationship_target_invalid');return out;
}
function* events(bytes,root,uri,limits,fail){
 let first=true;
 for(const e of xlsxXml(bytes,limits,fail)){
  if(first){if(e.type!=='start'||e.name!==root||e.uri!==uri)fail('part_root_invalid');first=false;}
  if(e.uri!==uri)fail('namespace_unsupported');
  if(e.type==='start'&&['extLst','AlternateContent','f','mergeCell','hyperlinks','oleObjects','controls'].includes(e.name))
   fail(e.name==='f'?'formula_unsupported':'feature_unsupported');
  yield e;
 }
}
function relationships(bytes,owner,zip,limits,fail){
 const map=new Map();
 for(const e of events(bytes,'Relationships',PKG,limits,fail))if(e.type==='start'&&e.name==='Relationship'){
  if(e.path!=='Relationships/Relationship'||map.size>=limits.maxEntries)fail('relationships_invalid');
  const id=attr(e,'Id'),type=attr(e,'Type'),mode=attr(e,'TargetMode');
  if(!id||!type||map.has(id)||mode&&mode!=='Internal')fail('relationship_unsupported');
  const target=partTarget(owner,attr(e,'Target'),fail);
  if(!zip.entries.has(target)||/vba|externalLink|oleObject|activeX|attachedTemplate|connections/i.test(type))fail('relationship_unsupported');
  map.set(id,{type,target});
 }
 return map;
}
function contentTypes(bytes,limits,fail){
 const overrides=new Map(),defaults=new Map();
 for(const e of events(bytes,'Types',CT,limits,fail))if(e.type==='start'&&['Override','Default'].includes(e.name)){
  const type=attr(e,'ContentType');if(!type||/macroEnabled|vba|activeX|oleObject/i.test(type))fail('content_type_unsupported');
  if(e.name==='Override'){const name=partTarget('',attr(e,'PartName'),fail);if(overrides.has(name))fail('content_types_invalid');overrides.set(name,type);}
  else{const name=attr(e,'Extension');if(!name||defaults.has(name))fail('content_types_invalid');defaults.set(name,type);}
 }
 return name=>overrides.get(name)||defaults.get(name.split('.').at(-1));
}
function workbook(bytes,relations,limits,fail){
 const sheets=[],names=new Set(),ids=new Set(),targets=new Set();let dateSystem='excel1900',properties=0;
 for(const e of events(bytes,'workbook',MAIN,limits,fail))if(e.type==='start'){
  if(e.name==='workbookPr'){
   if(++properties>1||e.path!=='workbook/workbookPr')fail('workbook_invalid');
   dateSystem=boolean(attr(e,'date1904'),fail)?'excel1904':'excel1900';
  }
  if(e.name==='sheet'){
   if(e.path!=='workbook/sheets/sheet'||sheets.length>=limits.maxSheets)fail('sheet_limit');
   const name=stringValue(attr(e,'name')||'',limits,fail),id=attr(e,'sheetId'),rid=attr(e,'id',REL),r=relations.get(rid);
   if(!name||name.length>31||/[\[\]:*?\/\\]/.test(name)||names.has(name)||!id||ids.has(id)||!r||r.type!==REL+'/worksheet'||targets.has(r.target))
    fail('sheet_invalid');
   const visibility=attr(e,'state')||'visible';if(!['visible','hidden','veryHidden'].includes(visibility))fail('sheet_invalid');
   sheets.push({name,sheetId:id,visibility,part:r.target});names.add(name);ids.add(id);targets.add(r.target);
  }
 }
 if(!sheets.length)fail('sheet_missing');return {sheets,dateSystem};
}
function strings(bytes,limits,fail){
 const out=[];let current=null,total=0,inText=false;
 for(const e of events(bytes,'sst',MAIN,limits,fail)){
  if(e.type==='start'){
   if(inText)fail('string_structure_invalid');
   if(e.path.startsWith('sst/si/')&&!['sst/si/t','sst/si/r','sst/si/r/t','sst/si/r/rPr','sst/si/rPh','sst/si/rPh/t','sst/si/phoneticPr'].includes(e.path)&&!e.path.startsWith('sst/si/r/rPr/'))fail('string_structure_invalid');
   if(e.name==='si'){if(e.path!=='sst/si'||current!==null)fail('string_structure_invalid');current='';}
   if(e.name==='t'&&current!==null&&!e.path.split('/').includes('rPh')){
    if(!['sst/si/t','sst/si/r/t'].includes(e.path))fail('string_structure_invalid');inText=true;
   }
  }else if(e.type==='text'&&inText){
   current+=e.value;if(current.length>limits.maxCellChars)fail('cell_limit');
  }else if(e.type==='text'&&current!==null&&e.value.trim()&&!e.path.includes('/rPh/'))fail('string_structure_invalid');
  else if(e.type==='end'){
   if(e.name==='t')inText=false;
   if(e.name==='si'){
    const value=stringValue(current??'',limits,fail);total+=value.length;
    if(out.length>=limits.maxSharedStrings||total>limits.maxSharedChars)fail('shared_strings_limit');
    out.push(value);current=null;
   }
  }
 }
 return out;
}
function styles(bytes,limits,fail){
 const formats=new Map(),cellStyles=[];let cellXfs=0;
 for(const e of events(bytes,'styleSheet',MAIN,limits,fail))if(e.type==='start'){
  if(e.name==='numFmt'){
   if(e.path!=='styleSheet/numFmts/numFmt'||formats.size>=limits.maxStyles)fail('styles_invalid');
   const id=integer(attr(e,'numFmtId'),65535,fail),code=attr(e,'formatCode');
   if(formats.has(id)||typeof code!=='string'||code.length>4096)fail('styles_invalid');formats.set(id,code);
  }
  if(e.name==='cellXfs'&&++cellXfs>1)fail('styles_invalid');
  if(e.name==='xf'&&e.path==='styleSheet/cellXfs/xf'){
   if(cellStyles.length>=limits.maxStyles)fail('styles_limit');
   cellStyles.push({numberFormatId:integer(attr(e,'numFmtId')||'0',65535,fail)});
  }
 }
 return cellStyles.map(s=>({...s,numberFormatCode:formats.get(s.numberFormatId)??null}));
}
function* worksheet(bytes,shared,cellStyles,limits,fail,location){
 let row=null,cell=null,lastRow=0,lastColumn=0,rowChars=0,rows=0,sheetData=0;
 let capture=null,textRun=false;
 const cellValue=()=>{
  const type=cell.sourceType,raw=cell.raw;
  let kind,value;
  if(cell.inline&&type!=='inlineStr'||cell.hasValue&&type==='inlineStr')fail('cell_structure_invalid');
  if(type==='inlineStr'){if(!cell.inline)fail('cell_value_missing');kind='string';value=stringValue(cell.text,limits,fail);}
  else if(!cell.hasValue){if(type==='s'||type==='b'||type==='e'||type==='d')fail('cell_value_missing');kind='blank';value=null;}
  else if(type==='s'){
   const at=integer(raw.trim(),limits.maxSharedStrings-1,fail);if(at>=shared.length)fail('shared_string_missing');
   kind='string';value=shared[at];
  }else if(type==='str'){kind='string';value=stringValue(raw,limits,fail);}
  else if(type==='b'){if(!['0','1'].includes(raw.trim()))fail('cell_boolean_invalid');kind='boolean';value=raw.trim()==='1';}
  else if(type==='e'){kind='error';value=raw;}
  else if(type==='d'){kind='date';value=raw;}
  else{
   if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw.trim()))fail('cell_number_invalid');
   kind='number';value=raw;
  }
  const effectiveStyleIndex=cell.styleIndex??(cellStyles.length?0:null);
  return {address:cell.address,type:kind,sourceType:type||'n',raw:cell.hasValue?raw:null,value,
   styleIndex:cell.styleIndex,effectiveStyleIndex,...(effectiveStyleIndex!==null?cellStyles[effectiveStyleIndex]:{})};
 };
 for(const e of events(bytes,'worksheet',MAIN,limits,fail)){
  if(e.type==='start'){
   if(capture||textRun)fail('cell_structure_invalid');
   if(e.path.startsWith('worksheet/sheetData/')&&e.depth===3&&e.name!=='row')fail('row_structure_invalid');
   if(row&&e.depth===4&&e.name!=='c')fail('cell_structure_invalid');
   if(!cell&&['v','is','t'].includes(e.name))fail('cell_structure_invalid');
   if(cell&&e.path.startsWith('worksheet/sheetData/row/c/is/')&&!['worksheet/sheetData/row/c/is/t','worksheet/sheetData/row/c/is/r','worksheet/sheetData/row/c/is/r/t','worksheet/sheetData/row/c/is/r/rPr','worksheet/sheetData/row/c/is/rPh','worksheet/sheetData/row/c/is/rPh/t','worksheet/sheetData/row/c/is/phoneticPr'].includes(e.path)&&!e.path.startsWith('worksheet/sheetData/row/c/is/r/rPr/'))fail('string_structure_invalid');
   if(e.name==='sheetData'){if(e.path!=='worksheet/sheetData'||++sheetData>1)fail('sheet_structure_invalid');}
   if(e.name==='col'&&attr(e,'style')!==undefined)fail('column_style_unsupported');
   if(e.name==='row'){
    if(e.path!=='worksheet/sheetData/row'||row)fail('row_structure_invalid');
    const number=integer(attr(e,'r'),1048576,fail);if(number<=lastRow)fail('row_order_invalid');
    location.rowNumber=number;delete location.cellAddress;
    if(++rows>limits.maxRows)fail('row_limit');
    row={rowNumber:number,hidden:boolean(attr(e,'hidden'),fail),cells:[]};rowChars=0;lastColumn=0;lastRow=number;
    if(attr(e,'s')!==undefined)fail('row_style_unsupported');
   }
   if(e.name==='c'){
    if(e.path!=='worksheet/sheetData/row/c'||!row||cell)fail('cell_structure_invalid');
    const address=attr(e,'r'),match=/^([A-Z]{1,3})([1-9]\d*)$/.exec(address||'');
    if(!match||Number(match[2])!==row.rowNumber)fail('cell_address_invalid');
    location.cellAddress=address;
    let column=0;for(const c of match[1])column=column*26+c.charCodeAt(0)-64;
    if(column<=lastColumn||column>limits.maxColumns)fail('cell_column_invalid');lastColumn=column;
    const sourceType=attr(e,'t')||'n';if(!['n','s','inlineStr','str','b','e','d'].includes(sourceType))fail('cell_type_unsupported');
    const styleIndex=attr(e,'s')===undefined?null:integer(attr(e,'s'),limits.maxStyles-1,fail);
    if(styleIndex!==null&&!cellStyles[styleIndex])fail('style_missing');
    location.cellAddress=address;
    cell={address,column,sourceType,styleIndex,hasValue:false,raw:'',text:'',inline:false};
   }
   if(cell&&e.name==='v'){
    if(e.path!=='worksheet/sheetData/row/c/v'||cell.hasValue)fail('cell_structure_invalid');cell.hasValue=true;capture='v';
   }
   if(cell&&e.name==='is'){
    if(e.path!=='worksheet/sheetData/row/c/is'||cell.inline)fail('cell_structure_invalid');cell.inline=true;
   }
   if(cell&&e.name==='t'&&!e.path.split('/').includes('rPh')){
    if(!['worksheet/sheetData/row/c/is/t','worksheet/sheetData/row/c/is/r/t'].includes(e.path))fail('cell_structure_invalid');textRun=true;
   }
   if(cell&&e.depth===5&&!['v','is'].includes(e.name))fail('cell_structure_invalid');
  }else if(e.type==='text'){
   if(cell&&(capture||textRun)){
    if(capture)cell.raw+=e.value;else cell.text+=e.value;
    if(cell.raw.length+cell.text.length>limits.maxCellChars)fail('cell_limit');
   }else if(!cell&&e.path.startsWith('worksheet/sheetData')&&e.value.trim())fail('row_structure_invalid');
   else if(cell&&e.value.trim()&&!e.path.includes('/rPr/')&&!e.path.includes('/rPh/'))fail('cell_structure_invalid');
  }else{
   if(e.name==='v')capture=null;if(e.name==='t')textRun=false;
   if(e.name==='c'){
    const value=cellValue();rowChars+=(value.raw?.length||0)+(typeof value.value==='string'?value.value.length:0);
    if(rowChars>limits.maxRowChars)fail('row_limit');
    while(row.cells.length<cell.column-1)row.cells.push(null);row.cells.push(value);cell=null;
   }
   if(e.name==='row'){yield row;row=null;}
  }
 }
 if(sheetData!==1)fail('sheet_structure_invalid');
}
export async function* readVistosXlsx(input,options){
 const location={};const fail=(code,more={})=>{throw new XlsxFailure(code,{...location,...more});};
 if(!options||typeof options.sheetName!=='string'||!options.sheetName||options.sheetName.length>31
  ||Object.keys(options).some(k=>!['sheetName','limits'].includes(k)))fail('options_invalid');
 const sheetName=options.sheetName,limits=xlsxLimits(VISTOS_XLSX_LIMITS,options.limits,fail);
 try{
  const zip=openXlsxZip(input,limits,fail);
  const parsePart=async name=>{location.part=name;return zip.read(name);};
  const getType=contentTypes(await parsePart('[Content_Types].xml'),limits,fail);
  const relations=new Map();
  for(const name of zip.entries.keys())if(name.endsWith('.rels')){
   let owner;if(name==='_rels/.rels')owner='';else{
    const match=/^(.*\/)?_rels\/([^/]+)\.rels$/.exec(name);if(!match)fail('relationships_invalid');owner=(match[1]||'')+match[2];
   }
   relations.set(owner,relationships(await parsePart(name),owner,zip,limits,fail));
  }
  const roots=[...(relations.get('')?.values()||[])].filter(r=>r.type===REL+'/officeDocument');
  if(roots.length!==1)fail('workbook_relationship_missing');
  const bookPart=roots[0].target,bookRels=relations.get(bookPart);if(!bookRels||getType(bookPart)!==MIME+'sheet.main+xml')fail('workbook_type_unsupported');
  const book=workbook(await parsePart(bookPart),bookRels,limits,fail),selected=book.sheets.find(s=>s.name===sheetName);
  if(!selected)fail('selected_sheet_missing');
  for(const s of book.sheets)if(getType(s.part)!==MIME+'worksheet+xml')fail('sheet_type_unsupported');
  const uniqueRel=type=>{const out=[...bookRels.values()].filter(r=>r.type===REL+'/'+type);if(out.length>1)fail('relationships_invalid');return out[0]?.target;};
  const sharedPart=uniqueRel('sharedStrings'),stylesPart=uniqueRel('styles');
  if(sharedPart&&getType(sharedPart)!==MIME+'sharedStrings+xml'||stylesPart&&getType(stylesPart)!==MIME+'styles+xml')fail('part_type_unsupported');
  const shared=sharedPart?strings(await parsePart(sharedPart),limits,fail):[];
  const formats=stylesPart?styles(await parsePart(stylesPart),limits,fail):[];
  const sheetBytes=await parsePart(selected.part);
  const meta={version:'vistos-xlsx-v1',sheetName,dateSystem:book.dateSystem,parseComplete:false,writeReady:false};
  const header={...meta,type:'workbook',sourceBytes:zip.sourceBytes,sheets:book.sheets.map(s=>({...s})),
   sharedStringCount:shared.length,styleCount:formats.length};
  if(jsonSize(header)>limits.maxPageBytes)fail('page_limit');yield header;
  let rows=[],pageCount=0,count=0,pageBytes=0;
  const makePage=(number,values)=>({...meta,type:'page',pageNumber:number,rows:values});
  const base=jsonSize(makePage(limits.maxRows+1,[]));pageBytes=base;
  const flush=()=>{const p=makePage(++pageCount,rows);rows=[];pageBytes=base;
   if(jsonSize(p)>limits.maxPageBytes)fail('page_limit');return p;};
  location.part=selected.part;
  for(const row of worksheet(sheetBytes,shared,formats,limits,fail,location)){
   const size=jsonSize(row);if(base+size>limits.maxPageBytes)fail('page_limit');
   if(rows.length&&pageBytes+size+1>limits.maxPageBytes)yield flush();
   pageBytes+=size+(rows.length?1:0);rows.push(row);count++;
   if(rows.length===limits.maxPageRows)yield flush();
  }
  if(rows.length)yield flush();
  const complete={...meta,type:'complete',parseComplete:true,writeReady:false,sourceCoverageVerified:false,
   sourceBytes:zip.sourceBytes,observedRows:count,pages:pageCount,verifiedParts:zip.readParts.size,
   integrityScope:'directory_and_read_parts',rawFileSha256Verified:false};
  if(jsonSize(complete)>limits.maxPageBytes)fail('page_limit');yield complete;
 }catch(error){if(error instanceof XlsxFailure)throw error;fail('read_unavailable');}
}
