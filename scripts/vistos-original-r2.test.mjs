import assert from 'node:assert/strict';
import {test} from 'node:test';
import {webcrypto} from 'node:crypto';
import {archiveVistosOriginal,originalBytesSha256} from '../functions/_lib/vistos-original-file-store.js';
import {runOriginalArchiveSuite} from './lib/vistos-original-r2-suite.mjs';
import worker,{runOriginalR2Cloud,TEST_SCOPE} from './cloud/vistos-original-r2-worker.mjs';
globalThis.crypto ||=webcrypto;
function memoryBucket() {
 const objects=new Map(),api={puts:0,gets:0,objects,
  async put(key,value,options={}) {
   api.puts++;const bytes=typeof value==='string'?new TextEncoder().encode(value):new Uint8Array(value instanceof ArrayBuffer?value.slice(0):value);
   const hash=await originalBytesSha256(bytes);
   if(options.sha256)assert.equal(hash,[...new Uint8Array(options.sha256)].map(v=>v.toString(16).padStart(2,'0')).join(''));
   const old=objects.get(key);
   if(options.onlyIf?.etagDoesNotMatch==='*'&&old)return null;
   if(options.onlyIf?.etagMatches&&old?.etag!==options.onlyIf.etagMatches)return null;
   const o={key,bytes,etag:hash,size:bytes.byteLength,customMetadata:structuredClone(options.customMetadata||{}),
    checksums:{sha256:Uint8Array.from(hash.match(/../g),v=>parseInt(v,16)).buffer}};
   objects.set(key,o);return{...o};
  },
  async get(key) {
   api.gets++;const o=objects.get(key);if(!o)return null;const copy=o.bytes.slice();
   return{key,etag:o.etag,size:o.size,customMetadata:structuredClone(o.customMetadata),checksums:o.checksums,
    async arrayBuffer(){return copy.buffer;},async text(){return new TextDecoder().decode(copy);},
    async json(){return JSON.parse(await this.text());}};
  }
 };return api;
}
test('portable archive suite passes all 17 synthetic cases including the 17.9 MB roundtrip',async()=>{
 const bucket=memoryBucket(),r=await runOriginalArchiveSuite(bucket);
 assert.equal(r.failed,0,JSON.stringify(r.cases.filter(c=>!c.ok)));assert.equal(r.passed,17);
 assert.equal(r.metrics.largestSyntheticBytes,17901556);assert.equal(r.productionVerified,false);
});
test('isolated Worker rejects wrong scope before touching R2 and exposes no HTTP action',async()=>{
 await assert.rejects(runOriginalR2Cloud({TEST_SCOPE:'wrong',RUN_ID:'kai-32-ci'}),/isolated_scope_required/);
 assert.equal((await worker.fetch()).status,404);
});
test('isolated controller uses a conditional claim and never replays a completed report',async()=>{
 const bucket=memoryBucket(),id='kai-32-ci',key='isolated-control/'+id+'.json';
 await bucket.put(key,JSON.stringify({id,scope:TEST_SCOPE,status:'armed'}));
 const env={SYNTHETIC_R2:bucket,TEST_SCOPE,RUN_ID:id};
 await runOriginalR2Cloud(env);
 const report=await (await bucket.get(key)).json();assert.equal(report.status,'complete');assert.equal(report.report.passed,17);
 const puts=bucket.puts;await runOriginalR2Cloud(env);assert.equal(bucket.puts,puts);
});
test('invalid request fails before bucket access and supplied subarray hashes only its actual bytes',async()=>{
 const bucket=memoryBucket(),context={installation:'synthetic',entity:'Payment',scopeRevision:'test',scope:{companyIds:['1']},
  originalName:'file.csv',actor:'SYNTHETIC',format:'csv',sourceExportedAt:null};
 await assert.rejects(archiveVistosOriginal(bucket,{bytes:new Uint8Array([1]),context:{...context,scope:{n:NaN}}}),
  e=>e.code==='vistos_original_context_invalid');
 assert.equal(bucket.puts,0);
 const full=new Uint8Array([9,1,2,9]),r=await archiveVistosOriginal(bucket,{context,bytes:full.subarray(1,3)});
 assert.equal(r.sha256,await originalBytesSha256(new Uint8Array([1,2])));assert.equal(r.byteLength,2);
});
