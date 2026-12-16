import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mergeSourceFields,encodeSourceFields,decodeSourceFields,normalizeSourceRecord,discloseFields,fieldValues} from '../functions/_lib/vistos-source-model.js';
import {publicSourceRecord} from '../functions/_lib/vistos-integration-store.js';
import {capacityContractStatus,onRequestGet as capacityReadiness} from '../functions/api/integrations/vistos/readiness.js';
import {bindSmartConnectorActor} from '../functions/_lib/smart-connector-actor.js';
import {DatabaseSync} from 'node:sqlite';
import {readVistosCheckpointSummary,readVistosCheckpointPage} from '../functions/_lib/vistos-sync-diagnostics.js';
import {handleVistosRequest} from '../functions/_lib/vistos-jobs-api.js';
import {renderVistosSyncLog,renderVistosCapacity} from '../src/components/VistosSyncStatus.js';
import {readFileSync} from 'node:fs';

test('compact storage preserves all values, missing values and per-field provenance across list/detail reads',async()=>{
  let fields=mergeSourceFields({}, {Id:1,Number:'Z-1',Description:'<b>text</b>',PriceWithTax:'123456789012345.678901',CustomUnknown:{Id:27,nested:[null,'',0,false]},DateStart:'2026-10-25T02:30:00'}, {entity:'ServiceList',kind:'detail',observedAt:'2026-10-25T10:00:00Z',verifiedFields:['Number']});
  fields=mergeSourceFields(fields,{Id:1,Number:'Z-1',Description:null},{entity:'ServiceList',kind:'list',observedAt:'2026-10-25T11:00:00Z',verifiedFields:['Number']});
  fields.Extra={label:'Custom label',section:'custom',disclosure:'unclassified',availability:'error',stale:true};
  const compact=encodeSourceFields(fields,'ServiceList'),decoded=decodeSourceFields(compact);
  assert.deepEqual(decoded,fields);assert.deepEqual(decodeSourceFields(JSON.stringify(fields)),fields);
  assert.ok(compact.length<JSON.stringify(fields).length*0.45,`${compact.length} vs ${JSON.stringify(fields).length}`);
  assert.equal(decoded.Description.value,'<b>text</b>');assert.equal(decoded.Description.source,'detail');assert.equal(decoded.Description.stale,true);
  assert.equal(Object.hasOwn(decoded.Extra,'value'),false);
  assert.equal(decoded.CustomUnknown.disclosure,'unclassified');assert.equal(discloseFields(decoded,{finance:true,personal:true}).CustomUnknown,undefined);
  assert.equal(fieldValues(decoded).DateStart,'2026-10-25T02:30:00');
  const cleared=mergeSourceFields(decoded,{Id:1,Description:null},{entity:'ServiceList',kind:'detail',observedAt:'2026-10-25T12:00:00Z'});
  assert.equal(decodeSourceFields(encodeSourceFields(cleared,'ServiceList')).Description.value,null);
});

test('new and legacy stored records merge identically and produce the same public API',async()=>{
  const contract={revision:'test',companyIds:['1'],entities:{ServiceList:{fixedCompanyId:'1',verifiedFields:['Number'],numberField:'Number'}}};
  const options={installation:'test',entity:'ServiceList',contract,kind:'detail',now:'2026-10-25T10:00:00Z'};
  const first=await normalizeSourceRecord({Id:1,Number:'Z-1',Modified:'2026-10-25T09:00:00Z',Description:'evidence'},options);
  const legacy={...first,fields_json:JSON.stringify(decodeSourceFields(first.fields_json))};
  const next={Id:1,Number:'Z-1',Modified:'2026-10-25T10:30:00Z'};
  const a=await normalizeSourceRecord(next,{...options,kind:'list',now:'2026-10-25T11:00:00Z',previous:first});
  const b=await normalizeSourceRecord(next,{...options,kind:'list',now:'2026-10-25T11:00:00Z',previous:legacy});
  assert.deepEqual(a,b);assert.deepEqual(publicSourceRecord(first,{}),publicSourceRecord(legacy,{}));
  assert.throws(()=>decodeSourceFields({$vistosFields:2}),/storage_invalid/);
});

test('job bulk opt-in requires measured capacity in every domain and does not enable finance flows',async()=>{
 const {checkJobsImportCapacity}=await import('../functions/_lib/vistos-import-capacity.js');
 const binding=size=>({prepare:()=>({all:async()=>({meta:{size_after:size}})})});
 const env={D1_CAPACITY_BLOCK_BULK_WRITES:'true',DB_CORE:binding(2000000),DB_ARCHIVE:binding(2000000000),DB_AUDIT:binding(1000000)};
 const contract={capacityEvidence:{approvedAt:'2026-10-25',estimateEvidenceId:'measured-sample',domains:Object.fromEntries(['core','archive','audit'].map(d=>[d,{maxSizeBytes:8000000000}]))}};
 await assert.rejects(checkJobsImportCapacity({...env,RECEIVABLES_INVOICE_SYNC_ENABLED:'true'},contract,{entity:'ServiceList'}),e=>e.code==='d1_bulk_capacity_blocked');
 const approved={...env,VISTOS_JOBS_BULK_IMPORT_APPROVED:'true'};
 assert.equal((await checkJobsImportCapacity(approved,contract,{entity:'ServiceList'})).archive.sizeBytes,2000000000);
 await assert.rejects(checkJobsImportCapacity(approved,contract,{entity:'Payment'}),e=>e.code==='d1_bulk_capacity_blocked');
 await assert.rejects(checkJobsImportCapacity({...approved,DB_AUDIT:binding(null)},contract,{entity:'ServiceList'}),e=>e.code==='vistos_capacity_measurement_unavailable');
 await assert.rejects(checkJobsImportCapacity({...approved,DB_ARCHIVE:binding(7999500000)},contract,{entity:'ServiceList'}),e=>e.code==='vistos_target_capacity_exceeded');
 await assert.rejects(checkJobsImportCapacity(approved,{capacityEvidence:{approvedAt:'x'}},{entity:'ServiceList'}),e=>e.code==='vistos_capacity_plan_unverified');
});

test('fixed mixed-domain approval keeps readiness and live import reserves bounded without recovery or finance writes',async()=>{
 const {checkJobsImportCapacity}=await import('../functions/_lib/vistos-import-capacity.js');
 const limits={core:500000000,archive:8000000000,audit:4000000000};
 const contract={revision:'mapping-unchanged',capacityEvidence:{approvedAt:'2026-12-05T19:00:00Z',estimateEvidenceId:'fixture-fixed-capacity',
   domains:Object.fromEntries(Object.entries(limits).map(([domain,maxSizeBytes])=>[domain,{maxSizeBytes}]))}};
 const before=JSON.stringify(contract),sizes={core:350000000,archive:7100000000,audit:3200000000},probes=[];
 const binding=domain=>({prepare:()=>({all:async()=>{probes.push(domain);return {meta:{size_after:sizes[domain]}};}})});
 const env={VISTOS_STORAGE_MODE:'shared',D1_CAPACITY_BLOCK_BULK_WRITES:'true',VISTOS_JOBS_BULK_IMPORT_APPROVED:'true',
   DB_CORE:binding('core'),DB_ARCHIVE:binding('archive'),DB_AUDIT:binding('audit'),
   DB_VISTOS_ARCHIVE:{prepare(){throw Error('Shared capacity must not measure the partial migration target');}}};
 const readiness=(plan=contract)=>capacityContractStatus(plan,Object.fromEntries(Object.entries(sizes).map(([domain,sizeBytes])=>[domain,{sizeBytes}])));
 const status=readiness(),measured=await checkJobsImportCapacity(env,contract,{entity:'ServiceList'});
 assert.equal(status.allowed,true);assert.equal(Object.hasOwn(contract.capacityEvidence,'autoRecovery'),false);
 assert.equal(status.autoRecoveryApprovedAt,null);assert.equal(status.autoRecoveryEvidenceId,null);
 assert.deepEqual(probes,['core','archive','audit']);
 for(const [domain,limit]of Object.entries(limits)){
   assert.equal(status.domains[domain].recoveryMaxSizeBytes,null);
   assert.equal(status.domains[domain].maxSizeBytes,limit);
   assert.equal(measured[domain].maxSizeBytes,limit);
   assert.equal(status.domains[domain].headroomBytes,limit-sizes[domain]-1000000);
   const original=sizes[domain];
   sizes[domain]=limit-1000001;
   assert.equal(readiness().allowed,true);
   await checkJobsImportCapacity(env,contract,{entity:'ServiceListItem'});
   sizes[domain]=limit-1000000;
   assert.equal(readiness().domains[domain].code,'vistos_target_capacity_exceeded');
   await assert.rejects(checkJobsImportCapacity(env,contract,{entity:'ServiceListItem'}),e=>e.code==='vistos_target_capacity_exceeded',domain);
   sizes[domain]=original;
 }
 // Readiness uses a 1 MB minimum; a concrete pending write must reserve its
 // larger measured size and recheck the same fixed ceiling before committing.
 sizes.archive=limits.archive-5000000;
 assert.equal(readiness().allowed,true);
 await checkJobsImportCapacity(env,contract,{entity:'ServiceList',reserveBytes:4999999});
 await assert.rejects(checkJobsImportCapacity(env,contract,{entity:'ServiceList',reserveBytes:5000000}),e=>e.code==='vistos_target_capacity_exceeded');
 const tooLarge=structuredClone(contract);tooLarge.capacityEvidence.domains.archive.maxSizeBytes=9000000000;
 assert.equal(readiness(tooLarge).domains.archive.code,'vistos_capacity_plan_unverified');
 await assert.rejects(checkJobsImportCapacity(env,tooLarge,{entity:'ServiceList'}),e=>e.code==='vistos_capacity_plan_unverified');
 await assert.rejects(checkJobsImportCapacity(env,contract,{entity:'Payment'}),e=>e.code==='d1_bulk_capacity_blocked');
 assert.equal(JSON.stringify(contract),before,'Capacity checks must not rewrite the approval or mapping revision');
});

test('capacity recovery resumes the 806-job incident within explicit hard ceilings',async()=>{
 const {checkJobsImportCapacity}=await import('../functions/_lib/vistos-import-capacity.js');
 const binding=size=>({prepare:()=>({all:async()=>({meta:{size_after:size}})})});
 const env={D1_CAPACITY_BLOCK_BULK_WRITES:'true',VISTOS_JOBS_BULK_IMPORT_APPROVED:'true',DB_CORE:binding(268607488),DB_ARCHIVE:binding(2407587840),DB_AUDIT:binding(1273753600)};
 const evidence={approvedAt:'2026-10-26',estimateEvidenceId:'pilot',domains:{core:{maxSizeBytes:300000000},archive:{maxSizeBytes:2400000000},audit:{maxSizeBytes:1270000000}}};
 const contract={capacityEvidence:evidence};
 await assert.rejects(checkJobsImportCapacity(env,contract,{entity:'ServiceList'}),e=>e.code==='vistos_target_capacity_exceeded');
 evidence.autoRecovery={approvedAt:'2026-10-27',evidenceId:'incident-806',maxSizeBytes:{core:500000000,archive:7000000000,audit:3000000000}};
 const recovered=await checkJobsImportCapacity(env,contract,{entity:'ServiceList'});
 assert.equal(recovered.archive.maxSizeBytes,2500000000);
 assert.equal(recovered.audit.maxSizeBytes,1300000000);
 assert.equal(evidence.domains.archive.maxSizeBytes,2400000000); // no implicit contract rewrite
 for(const [domain,key,limit] of [['core','DB_CORE',500000000],['archive','DB_ARCHIVE',7000000000],['audit','DB_AUDIT',3000000000]]){
  await assert.rejects(checkJobsImportCapacity({...env,[key]:binding(limit-500000)},contract,{entity:'ServiceListItem'}),e=>e.code==='vistos_target_capacity_exceeded',domain);
 }
 await assert.rejects(checkJobsImportCapacity(env,contract,{entity:'ServiceList',reserveBytes:NaN}),e=>e.code==='vistos_capacity_plan_unverified');
 await assert.rejects(checkJobsImportCapacity({...env,DB_ARCHIVE:binding(null)},contract,{entity:'ServiceList'}),e=>e.code==='vistos_capacity_measurement_unavailable');
 await assert.rejects(checkJobsImportCapacity({...env,VISTOS_JOBS_BULK_IMPORT_APPROVED:'false'},contract,{entity:'ServiceList'}),e=>e.code==='d1_bulk_capacity_blocked');
 await assert.rejects(checkJobsImportCapacity(env,contract,{entity:'Payment'}),e=>e.code==='d1_bulk_capacity_blocked');
 evidence.autoRecovery.maxSizeBytes.archive=8000000000;
 await assert.rejects(checkJobsImportCapacity(env,contract,{entity:'ServiceList'}),e=>e.code==='vistos_capacity_plan_unverified');
});

test('capacity diagnostics identify every exhausted approved budget without relaxing the import gate',async()=>{
 const {checkJobsImportCapacity}=await import('../functions/_lib/vistos-import-capacity.js');
 const evidence={approvedAt:'2026-10-26',estimateEvidenceId:'pilot',domains:{core:{maxSizeBytes:300000000},archive:{maxSizeBytes:2400000000},audit:{maxSizeBytes:1270000000}},
   autoRecovery:{approvedAt:'2026-10-27',evidenceId:'incident-806',maxSizeBytes:{core:500000000,archive:7000000000,audit:3000000000}}};
 const contract={capacityEvidence:evidence},before=JSON.stringify(contract);
 const capacity={core:{sizeBytes:499500000},archive:{sizeBytes:6999500000},audit:{sizeBytes:1500000000}};
 const status=capacityContractStatus(contract,capacity);
 assert.equal(status.allowed,false);
 assert.deepEqual(Object.values(status.domains).map(row=>row.code),['vistos_target_capacity_exceeded','vistos_target_capacity_exceeded',null]);
 assert.equal(status.domains.core.headroomBytes,-500000);
 assert.equal(status.domains.archive.maxSizeBytes,7000000000);
 const binding=domain=>({prepare:()=>({all:async()=>({meta:{size_after:capacity[domain].sizeBytes}})})});
 await assert.rejects(checkJobsImportCapacity({DB_CORE:binding('core'),DB_ARCHIVE:binding('archive'),DB_AUDIT:binding('audit')},contract,{entity:'ServiceList'}),error=>error.code==='vistos_target_capacity_exceeded');
 assert.equal(JSON.stringify(contract),before);
 assert.equal(capacityContractStatus({capacityEvidence:{}},capacity).domains.core.code,'vistos_capacity_plan_unverified');
 assert.equal(capacityContractStatus(contract,{...capacity,core:{sizeBytes:null}}).domains.core.code,'vistos_capacity_measurement_unavailable');
});

test('compact capacity readiness reads no per-parent checkpoints and retains admin authorization',async()=>{
 const sqlite=new DatabaseSync(':memory:');
 for(const migration of ['0001_create_users.sql','0002_add_user_manager.sql'])sqlite.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
 sqlite.exec('CREATE TABLE vistos_integration_contracts (installation TEXT PRIMARY KEY,revision TEXT,approved_at TEXT,contract_json TEXT)');
 sqlite.prepare("INSERT INTO users (id,name,role,status,active,created_at,updated_at) VALUES ('capacity-admin','Capacity test','admin','active',1,'2026-01-01','2026-01-01')").run();
 const contract={capacityEvidence:{approvedAt:'2026-10-26',estimateEvidenceId:'sample',domains:Object.fromEntries(['core','archive','audit'].map(domain=>[domain,{maxSizeBytes:10000000}]))}};
 sqlite.prepare('INSERT INTO vistos_integration_contracts VALUES (?,?,?,?)').run('example.invalid','test-v1','2026-10-26',JSON.stringify(contract));
 const queries=[];
 const database=size=>({prepare(sql){const statement=(values=[])=>({bind:(...args)=>statement(args),
   async all(){queries.push(sql);return {results:sqlite.prepare(sql).all(...values),meta:{size_after:size}};},
   async first(){queries.push(sql);return sqlite.prepare(sql).get(...values)||null;}});return statement();}});
 const env={APP_ENV:'production',DB_CORE:database(2000000),DB_ARCHIVE:database(9500000),DB_AUDIT:database(1000000)};
 const request=()=>{const req=new Request('https://smart-odpady.ai/api/integrations/vistos/readiness?view=capacity');bindSmartConnectorActor(req,{userId:'capacity-admin',scopes:['smart:read']});return req;};
 const response=await capacityReadiness({request:request(),env});
 assert.equal(response.status,200);
 const body=await response.json();
 assert.equal(body.view,'capacity');assert.equal(body.readOnly,true);
 assert.equal(body.capacity.archive.sizeBytes,9500000);
 assert.equal(body.contracts[0].capacity.domains.archive.code,'vistos_target_capacity_exceeded');
 assert.equal(body.contracts[0].revision,'test-v1');
 assert.ok(JSON.stringify(body).length<5000);
 assert.ok(queries.every(sql=>!/(vistos_sync_checkpoints|vistos_source_records|vistos_sync_runs)/i.test(sql)));
 assert.ok(queries.every(sql=>/^SELECT\b/i.test(sql.trim())));
 sqlite.prepare("UPDATE users SET role='readonly' WHERE id='capacity-admin'").run();
 const denied=await capacityReadiness({request:request(),env});assert.equal(denied.status,403);
 sqlite.close();
});


function syncDiagnosticsFixture() {
 const sqlite=new DatabaseSync(':memory:');
 for(const migration of ['0001_create_users.sql','0002_add_user_manager.sql'])sqlite.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
 sqlite.exec(`CREATE TABLE vistos_integration_contracts (installation TEXT PRIMARY KEY,revision TEXT,approved_at TEXT,contract_json TEXT);
 CREATE TABLE vistos_company_access (user_id TEXT,installation TEXT,company_id TEXT);
 CREATE TABLE module_rules (id TEXT,status TEXT);
 CREATE TABLE vistos_source_records (id TEXT PRIMARY KEY,installation TEXT,entity TEXT,source_id TEXT,company_id TEXT,UNIQUE(installation,entity,source_id));
 CREATE TABLE vistos_sync_checkpoints (id TEXT PRIMARY KEY,installation TEXT,entity TEXT,mode TEXT,status TEXT,offset INTEGER,expected_count INTEGER,last_success_at TEXT,updated_at TEXT,error_code TEXT,comparison_json TEXT,generation INTEGER NOT NULL DEFAULT 1,UNIQUE(installation,entity,mode));
 CREATE TABLE vistos_sync_runs (id TEXT PRIMARY KEY,installation TEXT,entity TEXT,mode TEXT,status TEXT,started_at TEXT,finished_at TEXT,rows_seen INTEGER,error_code TEXT,scope_json TEXT);
 CREATE TABLE vistos_tcars_trip_days (installation TEXT,status TEXT,read_at TEXT);`);
 sqlite.prepare("INSERT INTO users (id,name,role,status,active,created_at,updated_at) VALUES ('diagnostics-admin','Diagnostic fixture','admin','active',1,'2026-01-01','2026-01-01')").run();
 sqlite.prepare("INSERT INTO vistos_company_access VALUES ('diagnostics-admin','fixture.invalid','1')").run();
 const contract={installation:'fixture.invalid',revision:'diagnostics-fixture',companyIds:['1','2'],capacityEvidence:{approvedAt:'2026-01-01',estimateEvidenceId:'synthetic',domains:Object.fromEntries(['core','archive','audit'].map(domain=>[domain,{maxSizeBytes:10000000}]))}};
 sqlite.prepare('INSERT INTO vistos_integration_contracts VALUES (?,?,?,?)').run('fixture.invalid','diagnostics-fixture','2026-01-01',JSON.stringify(contract));
 const database=size=>({prepare(sql){const statement=(values=[])=>({bind:(...args)=>statement(args),
   async all(){return {results:sqlite.prepare(sql).all(...values),meta:{size_after:size}};},
   async first(){return sqlite.prepare(sql).get(...values)||null;}});return statement();}});
 const db=database(9500000),env={APP_ENV:'production',DB_CORE:database(2000000),DB_ARCHIVE:db,DB_AUDIT:database(1000000)};
 const request=query=>{const req=new Request('https://smart-odpady.ai/api/integrations/vistos/'+query);bindSmartConnectorActor(req,{userId:'diagnostics-admin',scopes:['smart:read']});return req;};
 return {sqlite,db,env,request};
}

test('large parent history produces bounded status/readiness and exact scoped summaries',async()=>{
 const f=syncDiagnosticsFixture(),{sqlite,db,env}=f;
 const checkpoint=sqlite.prepare('INSERT INTO vistos_sync_checkpoints (id,installation,entity,mode,status,offset,expected_count,last_success_at,updated_at,error_code,comparison_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
 const parent=sqlite.prepare('INSERT INTO vistos_source_records VALUES (?,?,?,?,?)');
 const comparison=JSON.stringify({parentFingerprint:'x'.repeat(512)});
 sqlite.exec('BEGIN');
 for(let id=1;id<=12000;id++){
   parent.run('header-'+id,'fixture.invalid','ServiceList',String(id),'1');
   checkpoint.run('cp-'+String(id).padStart(6,'0'),'fixture.invalid','ServiceListItem','parent:'+id,'partial',0,null,null,'2026-12-01T10:00:00Z','vistos_target_capacity_exceeded',comparison);
 }
 parent.run('other-company','fixture.invalid','ServiceList','20001','2');
 checkpoint.run('cp-other-company','fixture.invalid','ServiceListItem','parent:20001','partial',0,null,null,'2026-12-01T10:00:00Z','private_company_marker',comparison);
 parent.run('other-installation','foreign.invalid','ServiceList','1','1');
 checkpoint.run('cp-other-installation','foreign.invalid','ServiceListItem','parent:1','partial',0,null,null,'2026-12-01T10:00:00Z','private_installation_marker',comparison);
 checkpoint.run('main-stream','fixture.invalid','ServiceList','initial_backfill','partial',40,100,null,'2026-12-01T10:00:00Z',null,comparison);
 sqlite.exec('COMMIT');
 sqlite.prepare("UPDATE vistos_sync_checkpoints SET generation=7 WHERE id='main-stream'").run();
 assert.ok(sqlite.prepare('SELECT SUM(length(comparison_json)) AS bytes FROM vistos_sync_checkpoints').get().bytes>2*1024*1024);
 const scope={installation:'fixture.invalid',companies:['1']};
 const summary=await readVistosCheckpointSummary(db,scope);
 assert.equal(summary.parentCheckpoints.total,12000);assert.equal(summary.streams.length,1);assert.equal(summary.streams[0].generation,7);
 assert.equal(summary.parentCheckpoints.groups[0].error_code,'vistos_target_capacity_exceeded');
 assert.ok(!JSON.stringify(summary).includes('private_'));
 const first=await readVistosCheckpointPage(db,scope,new URLSearchParams('limit=3'));
 const second=await readVistosCheckpointPage(db,scope,new URLSearchParams({limit:'3',cursor:first.pagination.nextCursor}));
 assert.equal(first.rows.length,3);assert.equal(second.rows.length,3);
 assert.equal(new Set([...first.rows,...second.rows].map(row=>row.id)).size,6);
 assert.ok(first.rows.every(row=>!Object.hasOwn(row,'comparison_json')));
 await assert.rejects(readVistosCheckpointPage(db,scope,new URLSearchParams('limit=101')),error=>error.status===400);
 const run=sqlite.prepare('INSERT INTO vistos_sync_runs VALUES (?,?,?,?,?,?,?,?,?,?)');
 run.run('blocked','fixture.invalid','ServiceListItem','capacity_preflight','error','2026-12-01T10:01:00Z','2026-12-01T10:01:01Z',0,'vistos_target_capacity_exceeded','["1"]');
 run.run('foreign-company','fixture.invalid','ServiceListItem','parent:20001','error','2026-12-01T10:02:00Z','2026-12-01T10:02:01Z',0,'private_company_marker','["2"]');
 const status=await handleVistosRequest({env,request:f.request('status')},'integration-status');
 assert.equal(status.status,200);const body=await status.json();
 assert.equal(body.parentCheckpoints.total,12000);assert.equal(body.runs.length,1);assert.equal(body.streams[0].generation,7);
 assert.equal(body.runs[0].error_code,'vistos_target_capacity_exceeded');
 assert.equal(body.capacity.allowed,false);assert.equal(body.capacity.domains.archive.sizeBytes,9500000);
 assert.ok(JSON.stringify(body).length<50000);assert.ok(!JSON.stringify(body).includes('private_'));
 const readiness=await capacityReadiness({env,request:f.request('readiness')});
 assert.equal(readiness.status,200);const ready=await readiness.json();
 assert.equal(ready.parentCheckpoints.total,12002);assert.ok(JSON.stringify(ready).length<50000);
 assert.ok(!Object.hasOwn(ready.streams[0],'comparison_json'));
 const invalid=await handleVistosRequest({env,request:f.request('status?view=checkpoints&limit=101')},'integration-status');
 assert.equal(invalid.status,400);
 sqlite.close();
});

test('diagnostic stream caps declare truncation and checkpoint pages retain every row',async()=>{
 const f=syncDiagnosticsFixture(),insert=f.sqlite.prepare('INSERT INTO vistos_sync_checkpoints (id,installation,entity,mode,status,offset,expected_count,last_success_at,updated_at,error_code,comparison_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
 for(let i=0;i<105;i++)insert.run('stream-'+String(i).padStart(3,'0'),'fixture.invalid','ServiceList','fixture-'+i,'queued',0,null,null,'2026-12-01T10:00:00Z',null,null);
 const summary=await readVistosCheckpointSummary(f.db,{installation:'fixture.invalid',companies:['1']});
 assert.equal(summary.streams.length,100);assert.equal(summary.streamsTotal,105);assert.equal(summary.streamsTruncated,true);
 const first=await readVistosCheckpointPage(f.db,{installation:'fixture.invalid',companies:['1']},new URLSearchParams('limit=100'));
 const last=await readVistosCheckpointPage(f.db,{installation:'fixture.invalid',companies:['1']},new URLSearchParams({limit:'100',cursor:first.pagination.nextCursor}));
 assert.equal(first.rows.length,100);assert.equal(last.rows.length,5);assert.equal(last.pagination.nextCursor,null);
 f.sqlite.close();
});

test('Vistos log names the failure and measured capacity without claiming successful sync or executing source text',()=>{
 const log=renderVistosSyncLog([{status:'error',entity:'ServiceListItem',mode:'capacity_preflight',started_at:'2026-12-01T10:00:00Z',rows_seen:0,error_code:'vistos_target_capacity_exceeded'}]);
 assert.match(log,/Chyba/);assert.match(log,/Kontrola kapacity/);assert.match(log,/bezpečného limitu/);assert.match(log,/vistos_target_capacity_exceeded/);
 const unsafe=renderVistosSyncLog([{status:'error',entity:'<img src=x>',error_code:'<script>alert(1)</script>',rows_seen:0}]);
 assert.ok(!unsafe.includes('<script>'));assert.ok(!unsafe.includes('<img '));assert.ok(unsafe.includes('&lt;script&gt;'));
 const evidence={approvedAt:'2026-01-01',estimateEvidenceId:'synthetic',domains:Object.fromEntries(['core','archive','audit'].map(domain=>[domain,{maxSizeBytes:8000000000}]))};
 const capacity=capacityContractStatus({capacityEvidence:evidence},{core:{sizeBytes:2000000},archive:{sizeBytes:7999500000},audit:{sizeBytes:1000000}});
 const html=renderVistosCapacity({...capacity,measuredAt:'2026-12-01T10:00:00Z'});
 assert.match(html,/role="alert"/);assert.match(html,/Načítání je pozastavené/);assert.match(html,/Archiv Vistos/);
 assert.ok(html.includes(new Intl.NumberFormat('cs-CZ').format(7999500000)+' B'));
 assert.ok(html.includes(new Intl.NumberFormat('cs-CZ').format(8000000000)+' B'));
 assert.ok(!html.includes('Kapacita umožňuje pokračovat'));
 const shared=renderVistosCapacity({...capacity,storageMode:'shared'});
 assert.match(shared,/Sdílený archiv/);assert.match(shared,/Poslední kontrola:/);assert.ok(!shared.includes('Ověřeno:'));
 const unavailable=renderVistosCapacity(capacityContractStatus({capacityEvidence:evidence},{}));
 assert.match(unavailable,/nepodařilo ověřit/);assert.match(unavailable,/Neověřeno/);
});
