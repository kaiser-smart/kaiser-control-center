import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {baseline,candidate} from './lib/vistos-identity-test-services.mjs';
const schema={verified:true,entity:'Company',revision:'synthetic-identity-v1',fields:[
 {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Name',type:'text',headers:['Name']}]};
let comparisons=0;
function csv(rows,{pageRows=100,firstLine=1,extraRowNumber=false}={}){
 const meta={version:'vistos-csv-v1',encoding:'utf-8',delimiter:';',writeReady:false,sourceBytesRead:1000},
 header={recordNumber:1,startLine:1,endLine:firstLine},events=[];let pages=0,line=firstLine;
 for(let at=0;at<rows.length;at+=pageRows){
  const values=rows.slice(at,at+pageRows),positions=values.map((_,i)=>{
   const p={recordNumber:at+i+2,startLine:line+1,endLine:line+1+(i%3)};line=p.endLine;
   if(extraRowNumber)p.rowNumber=Number.MAX_SAFE_INTEGER-i;return p;
  });
  events.push({...meta,type:'page',pageNumber:++pages,parseComplete:false,header,columns:['Id','Name'],rows:values,positions});
 }
 events.push({...meta,type:'complete',parseComplete:true,sourceCoverageVerified:false,header,columns:['Id','Name'],
 dataRows:rows.length,records:rows.length+1,pages});return events;
}
function xlsx(ids){
 const meta={version:'vistos-xlsx-v1',sheetName:'Company',dateSystem:'excel1900',writeReady:false},
 string=(address,value)=>({address,type:'string',sourceType:'inlineStr',raw:null,value,styleIndex:null});
 const rows=[{rowNumber:1,cells:[string('A1','Id'),string('B1','Name')]}];
 for(let i=0;i<ids.length;i++){const r=2+i*3;rows.push({rowNumber:r,cells:[string('A'+r,ids[i]),string('B'+r,'Synthetic')]});}
 const events=[{...meta,type:'workbook',parseComplete:false,sourceBytes:1000,sheets:[{name:'Company',visibility:'visible'}]}];let pages=0;
 for(let at=0;at<rows.length;at+=500)events.push({...meta,type:'page',pageNumber:++pages,parseComplete:false,rows:rows.slice(at,at+500)});
 events.push({...meta,type:'complete',parseComplete:true,sourceCoverageVerified:false,sourceBytes:1000,observedRows:rows.length,pages});
 return events;
}
async function run(fn,events,options={},fault=false){
 let closed=false;
 const source=(async function*(){try{yield* structuredClone(events);if(fault)throw Error('PRIVATE_SOURCE');}finally{closed=true;}})();
 const report=await fn(source,{format:'csv',entity:'Company',...options},schema);
 assert.equal(closed,true);
 for(const key of ['writeReady','canStage','fileIdentityVerified','sourceCoverageVerified'])assert.equal(report[key],false,key);
 return report;
}
async function same(events,options={},fault=false){
 const a=await run(baseline,events,options,fault),b=await run(candidate,events,options,fault);
 assert.deepEqual(b,a,'complete report, counts, positions and generated errors unchanged');comparisons++;return b;
}
test('exact canonical safe IDs preserve boundaries without number collisions',async()=>{
 const ids=['1','2147483647','2147483648','4294967295','4294967296','9007199254740990','9007199254740991',
 '9007199254740992','9007199254740993','01','0','-1','1.0','1e3',' 1','+1','', '999999999999999999999999999'];
 const e=csv([...ids,...ids,...ids].map(id=>[id,'Synthetic']),{pageRows:1});
 const r=await same(e,{limits:{maxBatchRows:1}});
 assert.equal(r.summary.uniqueSourceIds,7);assert.equal(r.summary.duplicateIdentities,7);
 assert.equal(r.summary.duplicateOccurrences,14);
});
test('chunk and page transitions retain global first positions and repeated duplicate counts',async()=>{
 const rows=Array.from({length:4099},(_,i)=>[String(i+1),'Synthetic']);
 rows.push(...[1,1024,1025,2048,2049,4096,4097,4099,1,1025].map(x=>[String(x),'Duplicate']));
 for(const maxBatchRows of [1,37,500])for(const pageRows of [1,127,500])
 await same(csv(rows,{pageRows}),{limits:{maxBatchRows}});
});
test('CSV positions retain optional rowNumber and safe-integer line coordinates beyond 32 bits',async()=>{
 for(const firstLine of [4294967296,Number.MAX_SAFE_INTEGER-1000]){
  const r=await same(csv([['1','a'],['2','b'],['1','c'],['1','d']],{firstLine,extraRowNumber:true,pageRows:1}));
  const issue=r.issues.find(i=>i.code==='duplicate_source_identity');
  assert.equal(issue.firstPosition.startLine,firstLine+1);
  assert.equal(issue.firstPosition.rowNumber,Number.MAX_SAFE_INTEGER);
 }
});
test('XLSX sparse positions and block transitions retain exact first row',async()=>{
 const ids=Array.from({length:2050},(_,i)=>String(i+1));ids.push('1','1024','1025','2048','2049','1');
 const r=await same(xlsx(ids),{format:'xlsx',sheetName:'Company',limits:{maxBatchRows:17}});
 assert.equal(r.summary.duplicateOccurrences,6);
 assert.equal(r.issues.find(i=>i.code==='duplicate_source_identity').firstPosition.rowNumber,2);
});
test('reported duplicates retain shared firstPosition alias and bounded samples',async()=>{
 const e=csv([['1','a'],['1','b'],['1','c'],['2','d'],['2','e'],['2','f']]);
 for(const maxIssues of [1,2,3,200]){
  const r=await same(e,{limits:{maxIssues}});
  const duplicates=r.issues.filter(i=>i.code==='duplicate_source_identity');
  if(duplicates.length>=2)assert.equal(duplicates[0].firstPosition,duplicates[1].firstPosition);
 }
 const rows=Array.from({length:3000},(_,i)=>[String(i+1),'a']);rows.push(...rows.map(([id])=>[id,'b']));
 const r=await same(csv(rows),{limits:{maxIssues:2}});
 assert.equal(r.summary.duplicateIdentities,3000);assert.equal(r.summary.duplicateOccurrences,3000);
 assert.equal(r.issues.length,2);assert.equal(r.issueCounts.truncated,true);
});
test('deterministic mixed identities, empty/footer rows and lowered limits keep full reports equal',async()=>{
 let seed=0x1de17;
 const rnd=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
 const ids=['1','2','3','999','4294967296','9007199254740991','9007199254740992','01','PRIVATE','','0'];
 for(let i=0;i<800;i++){
  const rows=[];for(let n=1+rnd(70);n>0;n--)rows.push([ids[rnd(ids.length)],rnd(10)?'Synthetic':'']);
  if(i%5===0)rows.push(['Vyexportováno z Vistosu dne 16. 12. 2026 v 12:00','']);
  if(i%7===0)rows.push(['','']);
  const limits={maxBatchRows:1+rnd(20),maxIssues:1+rnd(20)};
  if(i%3===0)limits.maxIdentities=1+rnd(5);
  if(i%11===0)limits.maxRows=1+rnd(15);
  await same(csv(rows,{pageRows:1+rnd(30),firstLine:i%2?1:4294967296}),{limits});
 }
});
test('structural failures, missing EOF and late source faults cannot promote reports',async()=>{
 const base=csv([['1','a'],['2','b'],['1','c']],{pageRows:1});
 for(const mutate of [e=>e.pop(),e=>e[1].pageNumber=9,e=>e[0].positions[0].startLine=0,
  e=>e.at(-1).dataRows++,e=>e.push({...e.at(-1)}),e=>e[1].sourceBytesRead=999]){
  const e=structuredClone(base);mutate(e);await same(e);
 }
 await same(base,{},true);
});
after(()=>console.log('IDENTITY_DIFFERENTIAL_COMPARISONS '+comparisons));
