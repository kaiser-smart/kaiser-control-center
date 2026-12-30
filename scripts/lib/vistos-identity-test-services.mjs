import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash,webcrypto} from 'node:crypto';
import {createCompactVistosFileValidator,VISTOS_FILE_LIMITS} from './vistos-file-validator-compact.mjs';
globalThis.crypto ||=webcrypto;
const root=process.env.VISTOS_BOUND_FIXTURES;
assert.ok(root,'Pinned cloud fixtures required');
const entries=[
 ['vistos-file-validator.js','37cd21428ae0387bc3b0aba1c455e16ddaefad2c'],
 ['vistos-export-preflight.js','c96395793cc10b71e3f56a92a0cbc211980c9df9'],
 ['vistos-values.js','2b6fa45f1fc1340ae9fbd609c633c62133319d9d']
];
for(const [file,sha] of entries){
 const b=readFileSync(join(root,'validator/functions/_lib',file));
 assert.equal(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'),sha);
}
const at=file=>import(pathToFileURL(join(root,'validator/functions/_lib',file)).href);
const {validateVistosFile:baseline,VISTOS_FILE_LIMITS:originalLimits}=await at('vistos-file-validator.js');
const {preflightVistosExport,isVistosExportFooter}=await at('vistos-export-preflight.js');
const {numericId}=await at('vistos-values.js');
const candidate=createCompactVistosFileValidator({preflightVistosExport,isVistosExportFooter,numericId});
assert.deepEqual(VISTOS_FILE_LIMITS,originalLimits);
export {baseline,candidate,VISTOS_FILE_LIMITS,preflightVistosExport,isVistosExportFooter};
