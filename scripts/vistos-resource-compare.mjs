import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const dir='artifacts/vistos-id-memory/';
const a=JSON.parse(readFileSync(dir+'baseline/measurements.json')),b=JSON.parse(readFileSync(dir+'optimized/measurements.json'));
assert.equal(a.results.length,36);assert.equal(b.results.length,36);
for(const k of ['node','v8','platform','arch','kernel','cpuModel','logicalCpus','totalMemoryBytes','heapLimitFlag'])assert.deepEqual(a.environment[k],b.environment[k],k);
for(let i=0;i<36;i++){
 const x=a.results[i],y=b.results[i];
 for(const k of ['case','mode','repetition','inputBytes','inputSha256','worksheetBytes','expectedRows','observedRows','pages','complete','status','bindingWrites','writeReady'])assert.deepEqual(y[k],x[k],k);
 assert.deepEqual(y.issues,x.issues);
}
const rows=[];
for(const name of [...new Set(a.results.map(x=>x.case))])for(const mode of ['reader','validator','bound']){
 const x=a.results.filter(r=>r.case===name&&r.mode===mode),y=b.results.filter(r=>r.case===name&&r.mode===mode);
 if(!x.length)continue;
 const stats=(r,key)=>({min:Math.min(...r.map(x=>x[key])),max:Math.max(...r.map(x=>x[key]))});
 const baselineRss=stats(x,'processMaxRssMiB'),optimizedRss=stats(y,'processMaxRssMiB');
 rows.push({case:name,mode,inputSha256:x[0].inputSha256,baselineRssMiB:baselineRss,optimizedRssMiB:optimizedRss,
  maximumRssReductionPercent:+(100*(1-optimizedRss.max/baselineRss.max)).toFixed(2),
  baselineWallMs:stats(x,'wallMs'),optimizedWallMs:stats(y,'wallMs')});
}
const report={version:'vistos-identity-memory-comparison-v1',sourceHead:b.sourceHead,synthetic:true,productionAccepted:false,
 correctness:'All 36 matching case/mode/repetition rows have identical input SHA/size, observed rows, pages, EOF, statuses, issues and no-write flags.',
 baselineComponentRevisions:a.componentRevisions,optimizedComponentRevisions:b.componentRevisions,environment:a.environment,rows};
writeFileSync(dir+'comparison.json',JSON.stringify(report,null,2)+'\n');
console.log('IDENTITY_MEMORY_COMPARISON '+JSON.stringify(report));
for(const file of ['baseline/measurements.json','optimized/measurements.json','comparison.json']){
 const hash=createHash('sha256').update(readFileSync(dir+file)).digest('hex');console.log('EVIDENCE_SHA256 '+file+' '+hash);
}
console.log('MATCHED_MEASUREMENTS 36');
