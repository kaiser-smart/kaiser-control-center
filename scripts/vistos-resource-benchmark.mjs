// Synthetic cloud measurement harness; never imported by application code.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir,cpus,totalmem,release} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {pins,revisions,fixture,readVistosCsv,readVistosXlsx,validateBoundVistosOriginal,zip,parts,sheet,row,inline,number,enc} from './lib/vistos-resource-fixtures.mjs';
const schema={verified:true,entity:'Company',revision:'synthetic-resource-v1',fields:[
 {key:'Id',type:'id',role:'id',headers:['Id']},{key:'Name',type:'text',headers:['Name']}]};
const hash=b=>createHash('sha256').update(b).digest('hex');
const flags=['writeReady','canStage','importReady','authorizationVerified','sourceCoverageVerified','durable'];
const mib=n=>+(n/1048576).toFixed(2);
function processAddressSpace(){
 const status=readFileSync('/proc/self/status','utf8');
 const field=name=>{const m=new RegExp('^'+name+':\\s+(\\d+) kB
const worker=process.argv[2]==='--case';
if(worker){
 const cfg=JSON.parse(readFileSync(process.argv[3],'utf8')),bytes=new Uint8Array(readFileSync(cfg.file));
 assert.equal(bytes.byteLength,cfg.byteLength);assert.equal(hash(bytes),cfg.sha256);
 let f;
 if(cfg.mode==='bound'){
  f=await fixture({format:cfg.format,bytes,contract:schema});
  if(cfg.encoding)f.input.decoderOptions.encoding=cfg.encoding;
  // Default page and validator limits, not tiny functional-test overrides.
  delete f.input.decoderOptions.limits;delete f.input.validationOptions.limits;
 }
 globalThis.gc?.();
 const addressSpaceBefore=processAddressSpace();
 const before=process.memoryUsage(),peakBefore=process.resourceUsage().maxRSS*1024,cpu=process.cpuUsage(),start=performance.now();
 let observed=0,pages=0,complete=false,status,issues=[],sourceBytes=0,readerHeaderRows=0;
 if(cfg.mode==='bound'){
  const writes=f.bucket.puts,r=await validateBoundVistosOriginal(f.bucket,f.input,f.services);
  assert.equal(f.bucket.puts,writes,'no writes during measured validation');
  for(const k of flags)assert.equal(r[k],false,k);
  observed=r.validation?.summary.dataRows||0;pages=r.validation?.summary.pages||0;
  complete=r.validation?.parseComplete===true;sourceBytes=r.validation?.sourceBytes||0;status=r.status;
  issues=[...r.issues.map(x=>x.code),...Object.keys(r.validation?.issueCounts.byCode||{})];
  assert.equal(r.bindingComplete,cfg.valid);
  assert.equal(r.validationPassed,cfg.valid);
 }else{
  try{
   const source=cfg.format==='csv'?readVistosCsv(bytes,{format:'csv',delimiter:';',encoding:cfg.encoding||'utf-8'}):readVistosXlsx(bytes,{sheetName:'Company'});
   for await(const e of source){
    if(e.type==='page'){
     if(cfg.format==='xlsx'&&pages===0){
      assert.equal(e.rows[0].rowNumber,1);
      assert.deepEqual(e.rows[0].cells.map(c=>c.value),['Id','Name']);readerHeaderRows=1;
     }
     observed+=e.rows.length;pages++;
    }
    if(e.type==='complete'){complete=e.parseComplete===true;sourceBytes=e.sourceBytesRead??e.sourceBytes;}
   }
   status=complete?'complete':'incomplete';
  }catch(e){issues.push(e.code||'unexpected');status='rejected';}
 }
 if(cfg.mode==='reader')observed-=readerHeaderRows;
 const wallMs=performance.now()-start,used=process.cpuUsage(cpu),after=process.memoryUsage(),maxRSS=process.resourceUsage().maxRSS*1024;
 if(cfg.valid){assert.equal(complete,true);assert.equal(observed,cfg.rows);assert.equal(sourceBytes,cfg.byteLength);}
 else{
  assert.equal(complete,false);assert.notEqual(status,'validated_for_review');
  assert.ok(issues.includes(cfg.reason),'expected rejection '+cfg.reason+'; actual '+issues.join(','));
 }
 const addressSpaceAfter=processAddressSpace();
 assert.ok(addressSpaceAfter.peakRssBytes>=addressSpaceAfter.rssBytes);
 const result={case:cfg.name,mode:cfg.mode,repetition:cfg.repetition,inputBytes:bytes.length,inputSha256:cfg.sha256,
  worksheetBytes:cfg.worksheetBytes??null,expectedRows:cfg.rows,observedRows:observed,readerHeaderRowsExcluded:readerHeaderRows,pages,complete,status,issues,
  wallMs:+wallMs.toFixed(2),cpuUserMs:+(used.user/1000).toFixed(2),cpuSystemMs:+(used.system/1000).toFixed(2),
  beforeBytes:before,afterBytes:after,processMaxRssBytes:maxRSS,processPeakBeforeValidationBytes:peakBefore,
  addressSpaceBefore,addressSpaceAfter,processMaxRssMiB:mib(addressSpaceAfter.peakRssBytes),bindingWrites:cfg.mode==='bound'?0:null,writeReady:false};
 console.log(JSON.stringify(result));
}else{
 const temp=mkdtempSync(join(tmpdir(),'vistos-resource-')),results=[];
 const output=resolve(process.env.VISTOS_RESOURCE_OUTPUT||'artifacts/vistos-resources');
 mkdirSync(output,{recursive:true});
 function csvAt(target,encoding){
  const targetChars=encoding==='utf-16le'?target/2:target;
  const lines=['Id;Name\n'];let size=lines[0].length,id=1;
  while(size+100000<targetChars){const line=(id++)+';'+'x'.repeat(99900)+'\n';lines.push(line);size+=line.length;}
  const lead=(id++)+';',remaining=targetChars-size-lead.length-1;
  assert.ok(remaining>=0&&remaining<=100000);
  lines.push(lead+'y'.repeat(remaining)+'\n');
  const bytes=new Uint8Array(Buffer.from(lines.join(''),encoding==='utf-16le'?'utf16le':'utf8'));
  assert.equal(bytes.length,target);return {bytes,rows:id-1};
 }
 function manyCsv(count){return enc('Id;Name\n'+Array.from({length:count},(_,i)=>(i+1)+';Synthetic\n').join(''));}
 function xlsxAt(partBytes,method){
  const rows=30000,values=[row(1,inline('A1','Id')+inline('B1','Name'))];
  for(let i=1;i<=rows;i++)values.push(row(i+1,number('A'+(i+1),String(i))+inline('B'+(i+1),hash(String(i)).slice(0,40))));
  let xml=sheet(values.join('')),gap=partBytes-enc(xml).length;
  assert.ok(gap>=7);
  const fillLength=gap-7,seed=Array.from({length:10000},(_,i)=>hash('padding-'+i)).join('');
  const padding=(seed.repeat(Math.ceil(fillLength/seed.length))).slice(0,fillLength);
  xml=xml.replace('</worksheet>','<!--'+padding+'--></worksheet>');
  assert.equal(enc(xml).length,partBytes);
  const bytes=zip(parts({sheetBody:xml}),{method});
  return {bytes,rows,worksheetBytes:partBytes};
 }
 try{
  const c8=csvAt(20000000,'utf-8'),c16=csvAt(20000000,'utf-16le');
  const xs=xlsxAt(8388608,0),xd=xlsxAt(8388608,8),xo=xlsxAt(8388609,8);
  const cases=[
   {name:'csv-20mb-long-cells-utf8',format:'csv',encoding:'utf-8',...c8,valid:true},
   {name:'csv-20mb-long-cells-utf16le',format:'csv',encoding:'utf-16le',...c16,valid:true},
   {name:'csv-200000-identities',format:'csv',bytes:manyCsv(200000),rows:200000,valid:true},
   {name:'xlsx-8mib-worksheet-stored',format:'xlsx',...xs,valid:true},
   {name:'xlsx-8mib-worksheet-deflated',format:'xlsx',...xd,valid:true},
   {name:'csv-over-20mb',format:'csv',bytes:new Uint8Array(20000001),rows:0,valid:false,reason:'vistos_csv_byte_limit',modes:['reader']},
   {name:'csv-over-identity-count',format:'csv',bytes:manyCsv(200001),rows:200001,valid:false,reason:'file_row_limit',modes:['bound']},
   {name:'xlsx-over-8mib-part',format:'xlsx',...xo,valid:false,reason:'file_decoder_failed',modes:['bound']}
  ];
  for(const c of cases){
   const file=join(temp,c.name+'.bin');writeFileSync(file,c.bytes);
   const spec={...c,file,byteLength:c.bytes.length,sha256:hash(c.bytes)};delete spec.bytes;delete spec.modes;
   for(const mode of c.modes||['reader','bound'])for(let repetition=1;repetition<=2;repetition++){
    const config=join(temp,'case.json');writeFileSync(config,JSON.stringify({...spec,mode,repetition}));
    const run=spawnSync(process.execPath,['--expose-gc','--max-old-space-size=512',fileURLToPath(import.meta.url),'--case',config],
     {encoding:'utf8',timeout:120000,maxBuffer:1048576,env:process.env});
    if(run.error||run.status!==0)throw Error(c.name+'/'+mode+': '+(run.error?.message||run.stderr||run.stdout));
    const r=JSON.parse(run.stdout.trim());results.push(r);console.log('MEASUREMENT '+JSON.stringify(r));
   }
  }
  const report={version:'vistos-resource-measurement-v1',sourceHead:process.env.VISTOS_SOURCE_HEAD||null,
   measuredAt:new Date().toISOString(),synthetic:true,productionAccepted:false,
   environment:{node:process.version,v8:process.versions.v8,platform:process.platform,arch:process.arch,
    kernel:release(),cpuModel:cpus()[0]?.model,logicalCpus:cpus().length,totalMemoryBytes:totalmem(),
    heapLimitFlag:'--max-old-space-size=512',gcBeforeMeasurement:true,runner:process.env.RUNNER_ENVIRONMENT||null},
   componentRevisions:{...revisions,binding:'42958aa5a0b5a11a1f95ef6542a7b1ebec2d3f60'},componentGitBlobs:pins,
   methodology:{processMaxRss:'Primary summary uses /proc/self/status VmHWM, current process address-space peak in KiB multiplied by 1024. process.resourceUsage maxRSS is also retained separately; identical launcher-era floors can appear across child processes. Both include setup/imports and input loading. Never subtract peaks to estimate validation memory.',
    duration:'Measured decode/validation only; archive fixture setup and explicit GC excluded. Bound memory bucket copies are synthetic, not an R2 model.',
    cpu:'process.cpuUsage delta; user/system milliseconds; not Worker CPU billing',
    repetition:'Two fresh processes per case/mode; serial execution; no warmup or statistical SLO',
    memory:'512 MiB V8 old-space cap is not an RSS cap. Timers are not used to estimate synchronous peaks.',
    exclusions:['Cloudflare workerd','real R2/network','concurrency','actual delivered exports','production SLO or capacity acceptance']},
   results};
  writeFileSync(join(output,'measurements.json'),JSON.stringify(report,null,2)+'\n');
  const lines=['# Synthetic Vistos resource measurements','','Linux/Node CI only; **not production capacity acceptance**.','','| Case | Mode | Repeat | Input B | Rows | Wall ms | CPU ms | Peak RSS MiB | Status |','| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |'];
  for(const r of results)lines.push('| '+[r.case,r.mode,r.repetition,r.inputBytes,r.observedRows,r.wallMs,+(r.cpuUserMs+r.cpuSystemMs).toFixed(2),r.processMaxRssMiB,r.status].join(' | ')+' |');
  lines.push('','Full input SHA-256, component Git blobs, environment and measurement limits are in measurements.json.');
  writeFileSync(join(output,'summary.md'),lines.join('\n')+'\n');
  if(process.env.GITHUB_STEP_SUMMARY)writeFileSync(process.env.GITHUB_STEP_SUMMARY,lines.join('\n')+'\n',{flag:'a'});
  console.log('REPORT_SHA256 '+hash(readFileSync(join(output,'measurements.json'))));
  console.log('VERIFIED_MEASUREMENTS '+results.length);
 }catch(error){
  writeFileSync(join(output,'failed-measurements.json'),JSON.stringify({version:'vistos-resource-partial-v1',complete:false,
   sourceHead:process.env.VISTOS_SOURCE_HEAD||null,error:String(error.message),results},null,2)+'\n');
  throw error;
 }finally{rmSync(temp,{recursive:true,force:true});}
}
,'m').exec(status);assert.ok(m,'Linux '+name+' required');return Number(m[1])*1024;};
 return {peakRssBytes:field('VmHWM'),rssBytes:field('VmRSS')};
}
const worker=process.argv[2]==='--case';
if(worker){
 const cfg=JSON.parse(readFileSync(process.argv[3],'utf8')),bytes=new Uint8Array(readFileSync(cfg.file));
 assert.equal(bytes.byteLength,cfg.byteLength);assert.equal(hash(bytes),cfg.sha256);
 let f;
 if(cfg.mode==='bound'){
  f=await fixture({format:cfg.format,bytes,contract:schema});
  if(cfg.encoding)f.input.decoderOptions.encoding=cfg.encoding;
  // Default page and validator limits, not tiny functional-test overrides.
  delete f.input.decoderOptions.limits;delete f.input.validationOptions.limits;
 }
 globalThis.gc?.();
 const before=process.memoryUsage(),peakBefore=process.resourceUsage().maxRSS*1024,cpu=process.cpuUsage(),start=performance.now();
 let observed=0,pages=0,complete=false,status,issues=[],sourceBytes=0,readerHeaderRows=0;
 if(cfg.mode==='bound'){
  const writes=f.bucket.puts,r=await validateBoundVistosOriginal(f.bucket,f.input,f.services);
  assert.equal(f.bucket.puts,writes,'no writes during measured validation');
  for(const k of flags)assert.equal(r[k],false,k);
  observed=r.validation?.summary.dataRows||0;pages=r.validation?.summary.pages||0;
  complete=r.validation?.parseComplete===true;sourceBytes=r.validation?.sourceBytes||0;status=r.status;
  issues=[...r.issues.map(x=>x.code),...Object.keys(r.validation?.issueCounts.byCode||{})];
  assert.equal(r.bindingComplete,cfg.valid);
  assert.equal(r.validationPassed,cfg.valid);
 }else{
  try{
   const source=cfg.format==='csv'?readVistosCsv(bytes,{format:'csv',delimiter:';',encoding:cfg.encoding||'utf-8'}):readVistosXlsx(bytes,{sheetName:'Company'});
   for await(const e of source){
    if(e.type==='page'){
     if(cfg.format==='xlsx'&&pages===0){
      assert.equal(e.rows[0].rowNumber,1);
      assert.deepEqual(e.rows[0].cells.map(c=>c.value),['Id','Name']);readerHeaderRows=1;
     }
     observed+=e.rows.length;pages++;
    }
    if(e.type==='complete'){complete=e.parseComplete===true;sourceBytes=e.sourceBytesRead??e.sourceBytes;}
   }
   status=complete?'complete':'incomplete';
  }catch(e){issues.push(e.code||'unexpected');status='rejected';}
 }
 if(cfg.mode==='reader')observed-=readerHeaderRows;
 const wallMs=performance.now()-start,used=process.cpuUsage(cpu),after=process.memoryUsage(),maxRSS=process.resourceUsage().maxRSS*1024;
 if(cfg.valid){assert.equal(complete,true);assert.equal(observed,cfg.rows);assert.equal(sourceBytes,cfg.byteLength);}
 else{
  assert.equal(complete,false);assert.notEqual(status,'validated_for_review');
  assert.ok(issues.includes(cfg.reason),'expected rejection '+cfg.reason+'; actual '+issues.join(','));
 }
 const result={case:cfg.name,mode:cfg.mode,repetition:cfg.repetition,inputBytes:bytes.length,inputSha256:cfg.sha256,
  worksheetBytes:cfg.worksheetBytes??null,expectedRows:cfg.rows,observedRows:observed,readerHeaderRowsExcluded:readerHeaderRows,pages,complete,status,issues,
  wallMs:+wallMs.toFixed(2),cpuUserMs:+(used.user/1000).toFixed(2),cpuSystemMs:+(used.system/1000).toFixed(2),
  beforeBytes:before,afterBytes:after,processMaxRssBytes:maxRSS,processPeakBeforeValidationBytes:peakBefore,
  processMaxRssMiB:mib(maxRSS),bindingWrites:cfg.mode==='bound'?0:null,writeReady:false};
 console.log(JSON.stringify(result));
}else{
 const temp=mkdtempSync(join(tmpdir(),'vistos-resource-')),results=[];
 const output=resolve(process.env.VISTOS_RESOURCE_OUTPUT||'artifacts/vistos-resources');
 mkdirSync(output,{recursive:true});
 function csvAt(target,encoding){
  const targetChars=encoding==='utf-16le'?target/2:target;
  const lines=['Id;Name\n'];let size=lines[0].length,id=1;
  while(size+100000<targetChars){const line=(id++)+';'+'x'.repeat(99900)+'\n';lines.push(line);size+=line.length;}
  const lead=(id++)+';',remaining=targetChars-size-lead.length-1;
  assert.ok(remaining>=0&&remaining<=100000);
  lines.push(lead+'y'.repeat(remaining)+'\n');
  const bytes=new Uint8Array(Buffer.from(lines.join(''),encoding==='utf-16le'?'utf16le':'utf8'));
  assert.equal(bytes.length,target);return {bytes,rows:id-1};
 }
 function manyCsv(count){return enc('Id;Name\n'+Array.from({length:count},(_,i)=>(i+1)+';Synthetic\n').join(''));}
 function xlsxAt(partBytes,method){
  const rows=30000,values=[row(1,inline('A1','Id')+inline('B1','Name'))];
  for(let i=1;i<=rows;i++)values.push(row(i+1,number('A'+(i+1),String(i))+inline('B'+(i+1),hash(String(i)).slice(0,40))));
  let xml=sheet(values.join('')),gap=partBytes-enc(xml).length;
  assert.ok(gap>=7);
  const fillLength=gap-7,seed=Array.from({length:10000},(_,i)=>hash('padding-'+i)).join('');
  const padding=(seed.repeat(Math.ceil(fillLength/seed.length))).slice(0,fillLength);
  xml=xml.replace('</worksheet>','<!--'+padding+'--></worksheet>');
  assert.equal(enc(xml).length,partBytes);
  const bytes=zip(parts({sheetBody:xml}),{method});
  return {bytes,rows,worksheetBytes:partBytes};
 }
 try{
  const c8=csvAt(20000000,'utf-8'),c16=csvAt(20000000,'utf-16le');
  const xs=xlsxAt(8388608,0),xd=xlsxAt(8388608,8),xo=xlsxAt(8388609,8);
  const cases=[
   {name:'csv-20mb-long-cells-utf8',format:'csv',encoding:'utf-8',...c8,valid:true},
   {name:'csv-20mb-long-cells-utf16le',format:'csv',encoding:'utf-16le',...c16,valid:true},
   {name:'csv-200000-identities',format:'csv',bytes:manyCsv(200000),rows:200000,valid:true},
   {name:'xlsx-8mib-worksheet-stored',format:'xlsx',...xs,valid:true},
   {name:'xlsx-8mib-worksheet-deflated',format:'xlsx',...xd,valid:true},
   {name:'csv-over-20mb',format:'csv',bytes:new Uint8Array(20000001),rows:0,valid:false,reason:'vistos_csv_byte_limit',modes:['reader']},
   {name:'csv-over-identity-count',format:'csv',bytes:manyCsv(200001),rows:200001,valid:false,reason:'file_row_limit',modes:['bound']},
   {name:'xlsx-over-8mib-part',format:'xlsx',...xo,valid:false,reason:'file_decoder_failed',modes:['bound']}
  ];
  for(const c of cases){
   const file=join(temp,c.name+'.bin');writeFileSync(file,c.bytes);
   const spec={...c,file,byteLength:c.bytes.length,sha256:hash(c.bytes)};delete spec.bytes;delete spec.modes;
   for(const mode of c.modes||['reader','bound'])for(let repetition=1;repetition<=2;repetition++){
    const config=join(temp,'case.json');writeFileSync(config,JSON.stringify({...spec,mode,repetition}));
    const run=spawnSync(process.execPath,['--expose-gc','--max-old-space-size=512',fileURLToPath(import.meta.url),'--case',config],
     {encoding:'utf8',timeout:120000,maxBuffer:1048576,env:process.env});
    if(run.error||run.status!==0)throw Error(c.name+'/'+mode+': '+(run.error?.message||run.stderr||run.stdout));
    const r=JSON.parse(run.stdout.trim());results.push(r);console.log('MEASUREMENT '+JSON.stringify(r));
   }
  }
  const report={version:'vistos-resource-measurement-v1',sourceHead:process.env.VISTOS_SOURCE_HEAD||null,
   measuredAt:new Date().toISOString(),synthetic:true,productionAccepted:false,
   environment:{node:process.version,v8:process.versions.v8,platform:process.platform,arch:process.arch,
    kernel:release(),cpuModel:cpus()[0]?.model,logicalCpus:cpus().length,totalMemoryBytes:totalmem(),
    heapLimitFlag:'--max-old-space-size=512',gcBeforeMeasurement:true,runner:process.env.RUNNER_ENVIRONMENT||null},
   componentRevisions:{...revisions,binding:'42958aa5a0b5a11a1f95ef6542a7b1ebec2d3f60'},componentGitBlobs:pins,
   methodology:{processMaxRss:'Linux process.resourceUsage().maxRSS in KiB multiplied by 1024; lifetime high-water includes setup/imports and fixture loading. Never subtract peaks to estimate validation memory.',
    duration:'Measured decode/validation only; archive fixture setup and explicit GC excluded. Bound memory bucket copies are synthetic, not an R2 model.',
    cpu:'process.cpuUsage delta; user/system milliseconds; not Worker CPU billing',
    repetition:'Two fresh processes per case/mode; serial execution; no warmup or statistical SLO',
    memory:'512 MiB V8 old-space cap is not an RSS cap. Timers are not used to estimate synchronous peaks.',
    exclusions:['Cloudflare workerd','real R2/network','concurrency','actual delivered exports','production SLO or capacity acceptance']},
   results};
  writeFileSync(join(output,'measurements.json'),JSON.stringify(report,null,2)+'\n');
  const lines=['# Synthetic Vistos resource measurements','','Linux/Node CI only; **not production capacity acceptance**.','','| Case | Mode | Repeat | Input B | Rows | Wall ms | CPU ms | Peak RSS MiB | Status |','| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |'];
  for(const r of results)lines.push('| '+[r.case,r.mode,r.repetition,r.inputBytes,r.observedRows,r.wallMs,+(r.cpuUserMs+r.cpuSystemMs).toFixed(2),r.processMaxRssMiB,r.status].join(' | ')+' |');
  lines.push('','Full input SHA-256, component Git blobs, environment and measurement limits are in measurements.json.');
  writeFileSync(join(output,'summary.md'),lines.join('\n')+'\n');
  if(process.env.GITHUB_STEP_SUMMARY)writeFileSync(process.env.GITHUB_STEP_SUMMARY,lines.join('\n')+'\n',{flag:'a'});
  console.log('REPORT_SHA256 '+hash(readFileSync(join(output,'measurements.json'))));
  console.log('VERIFIED_MEASUREMENTS '+results.length);
 }catch(error){
  writeFileSync(join(output,'failed-measurements.json'),JSON.stringify({version:'vistos-resource-partial-v1',complete:false,
   sourceHead:process.env.VISTOS_SOURCE_HEAD||null,error:String(error.message),results},null,2)+'\n');
  throw error;
 }finally{rmSync(temp,{recursive:true,force:true});}
}
