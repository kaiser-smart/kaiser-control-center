import {getVistosJobReadSession} from '../functions/_lib/vistos-job-read-session.js';
import {createSessionCookie} from '../functions/_lib/auth.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {decimal,addDecimal,compareDecimal,exactJsonParse,referenceIds,invoiceAccountingState,fingerprint} from '../functions/_lib/vistos-values.js';
import {mergeSourceFields,discloseFields,normalizeSourceRecord} from '../functions/_lib/vistos-source-model.js';
import {syncVistosBatch,authorizedIntegrationScope,persistVerifiedSourceReadback} from '../functions/_lib/vistos-integration-store.js';
import {listJobs,pragueDayBounds,handleVistosRequest,storageReadDiagnostic} from '../functions/_lib/vistos-jobs-api.js';
import {deriveJobExecution} from '../functions/_lib/vistos-job-execution.js';
import {verifiedTcarsTime} from '../functions/_lib/vistos-tracking-enrichment.js';
import {loadJobTrackingInterval,vehicleTrackingHistoryPoint} from '../functions/_lib/vehicle-tracking-history.js';
import {writeGate,processPaymentCommand,acquireFinanceLocks,submitTransfers,confirmAllocation} from '../functions/_lib/vistos-payment-outbox.js';
import {hasPermission} from '../src/permissions.js';
import {runJobsReadQueue} from '../functions/_lib/vistos-jobs-read-queue.js';
import {jobsSyncHealth} from '../functions/_lib/vistos-jobs-health.js';

export function fixtureDb(){
 const sqlite=new DatabaseSync(':memory:');
 sqlite.exec(`CREATE TABLE vehicle_tracking_gps_points(id TEXT PRIMARY KEY,vehicle_key TEXT,latitude REAL,longitude REAL,speed_kmh REAL,recorded_at TEXT);
 CREATE TABLE receivable_payment_matches(id TEXT PRIMARY KEY,invoice_id TEXT,payment_transaction_id TEXT);
 CREATE TABLE receivable_payment_transactions(id TEXT PRIMARY KEY,raw_payload TEXT,bank_transaction_id TEXT,booking_date TEXT,currency TEXT,source TEXT);
 CREATE TABLE receivable_invoices(id TEXT PRIMARY KEY,visto_invoice_id TEXT);`);
 // Browser-auth fixtures must provide the live directory schema used by strict authorization.
 for(const file of ['0001_create_users.sql','0002_add_user_manager.sql'])sqlite.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 for(const file of ['archive/0003_vistos_jobs_payments.sql','core/0006_vistos_integration_controls.sql','audit/0005_vistos_jobs_payments_audit.sql'])sqlite.exec(readFileSync(new URL('../migrations/modular/'+file,import.meta.url),'utf8'));
 const db={sqlite,failBatch:false,prepare(sql){let values=[];return {sql,bind(...v){assert.ok(v.length<=100);values=v;return this;},async first(){return sqlite.prepare(sql).get(...values)||null;},async all(){return {results:sqlite.prepare(sql).all(...values),meta:{size_after:1024}};},async run(){const r=sqlite.prepare(sql).run(...values);return {meta:{changes:Number(r.changes)}};}};},async batch(stmts){sqlite.exec('BEGIN');try{const output=[];for(const stmt of stmts){output.push(/^SELECT\b/i.test(stmt.sql)?await stmt.all():await stmt.run());if(db.failBatch&&stmt.sql.includes('vistos_sync_checkpoints SET offset')){db.failBatch=false;throw Error('injected checkpoint crash');}}sqlite.exec('COMMIT');return output;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};return db;
}
const mapping={apiOrigin:'https://fixture.invalid',installation:'test',revision:'fixture-v1',companyIds:['1'],capacityEvidence:{approvedAt:'2026-10-01',estimateEvidenceId:'fixture-estimate',domains:Object.fromEntries(['core','archive','audit'].map(d=>[d,{maxSizeBytes:10000000}]))},entities:{ServiceList:{readVerified:true,orderVerified:true,modifiedFilterVerified:true,fixedCompanyId:'1',verifiedFields:['Number','Planned','Customer'],plannedField:'Planned',numberField:'Number',customerField:'Customer',idOrder:'Id asc'}}};
function environment(db,contract=mapping){db.sqlite.prepare('INSERT OR REPLACE INTO vistos_integration_contracts VALUES(?,?,?,?,?)').run('test',contract.revision,JSON.stringify(contract),'fixture','2026-10-25');return {DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db,VISTOS_READ_SYNC_ENABLED:'true',VISTOS_INSTALLATION_ID:'test',VISTOS_API_BASE_URL:'https://fixture.invalid'};}

test('preflight failures are recorded and recover from the same checkpoint without source calls or duplicates',async()=>{
 const db=fixtureDb(),env=environment(db);let calls=0;
 const source=async()=>{calls++;return {rows:[{Id:1,Number:'one'}],filtered:1,countEvidence:{filteredReported:true}};};
 const args={installation:'test',entity:'ServiceList',source};
 await assert.rejects(syncVistosBatch({...env,D1_CAPACITY_BLOCK_BULK_WRITES:'true'},args),e=>e.code==='d1_bulk_capacity_blocked');
 assert.equal(calls,0);
 assert.equal(db.sqlite.prepare('SELECT error_code FROM vistos_sync_runs').get().error_code,'d1_bulk_capacity_blocked');
 assert.equal(db.sqlite.prepare('SELECT offset FROM vistos_sync_checkpoints').get().offset,0);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);
 await syncVistosBatch(env,args);await syncVistosBatch(env,args);
 assert.equal(calls,1);assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,1);db.sqlite.close();
});

test('jobs health distinguishes blocked, stale and recovered runs and isolates companies',async()=>{
 const db=fixtureDb(),scope={db,installation:'test',companies:['1']},now=Date.parse('2026-10-27T10:00:00Z');
 const add=(id,status,at,code=null,companies='["1"]')=>db.sqlite.prepare('INSERT INTO vistos_sync_runs(id,installation,entity,mode,status,started_at,finished_at,error_code,scope_json) VALUES(?,\'test\',\'ServiceList\',\'initial_backfill\',?,?,?,?,?)').run(id,status,at,at,code,companies);
 assert.equal((await jobsSyncHealth(scope,{now})).status,'stalled');
 add('old','partial','2026-10-26T06:11:00Z');
 add('foreign','compared','2026-10-27T09:59:00Z',null,'["other"]');
 assert.equal((await jobsSyncHealth(scope,{now})).status,'stalled');
 add('failed','error','2026-10-27T09:58:00Z','vistos_target_capacity_exceeded');
 assert.equal((await jobsSyncHealth(scope,{now})).code,'vistos_target_capacity_exceeded');
 add('recovered','partial','2026-10-27T09:59:00Z');
 assert.equal((await jobsSyncHealth(scope,{now})).status,'ok');
 assert.equal((await jobsSyncHealth(scope,{now:now+20*60000})).status,'stalled');db.sqlite.close();
});

test('J06-J08/J11/S02: precise decimals, availability, source identities, scoped disclosure',async()=>{
 assert.equal(exactJsonParse('{"a":123456789012345.678901,"s":"1.25"}').a,'123456789012345.678901');
 assert.equal(addDecimal('0.1','0.2'),'0.3');assert.equal(addDecimal('-4000','3000'),'-1000');assert.throws(()=>decimal(0.1));
 assert.deepEqual(referenceIds({Auto_FK:'vůz',Auto_FK_RecordId:17},'Auto_FK'),['17']);assert.deepEqual(referenceIds({AllocatedVehicle:[{Id:2},{Id:3}]},'AllocatedVehicle'),['2','3']);
 let fields=mergeSourceFields({}, {Description:'known',Amount:'0',SecretToken:'secret'}, {entity:'Payment',kind:'detail',verifiedFields:['Description','Amount'],observedAt:'a'});
 fields=mergeSourceFields(fields,{}, {entity:'Payment',kind:'list',observedAt:'b'});assert.equal(fields.Amount.value,'0');assert.equal(fields.Amount.availability,'not_exposed');assert.equal(fields.Amount.stale,true);assert.ok(!fields.SecretToken);
 fields=mergeSourceFields(fields,{Amount:null},{entity:'Payment',kind:'detail',observedAt:'c'});assert.equal(fields.Amount.value,null);assert.equal(fields.Amount.availability,'null');
 const disclosed=discloseFields({raw:{disclosure:'unclassified',value:'secret'},private:{disclosure:'personal',value:'name'},fk:{disclosure:'operational',value:{Id:2,Salary:1000,Email:'private'}}},{finance:false,personal:false});
 assert.deepEqual(Object.keys(disclosed),['fk']);assert.deepEqual(disclosed.fk.value,{Id:'2'});
 const row=await normalizeSourceRecord({Id:1,Modified:'2026-10-25T10:00:00Z',Planned:'2026-10-25T10:00:00'},{installation:'test',entity:'ServiceList',contract:mapping});assert.equal(row.planned_start,null);
 assert.equal(await normalizeSourceRecord({Id:1,Modified:'2026-10-24T10:00:00Z'},{installation:'test',entity:'ServiceList',contract:mapping,previous:row}),null);
 assert.equal(Date.parse(pragueDayBounds('2026-03-29').to)-Date.parse(pragueDayBounds('2026-03-29').from),23*3600000);
 assert.equal(Date.parse(pragueDayBounds('2026-10-25').to)-Date.parse(pragueDayBounds('2026-10-25').from),25*3600000);
 assert.equal(verifiedTcarsTime('2026-10-25T02:30:00','Europe/Prague'),null);
});
test('J01-J05/J12: >100 pages, restart atomicity, repeat without business events, unstable pages fail closed',async()=>{
 const db=fixtureDb(),env=environment(db);let total=10073;
 const source=async({offset,length})=>({filtered:total,countEvidence:{filteredReported:true},rows:Array.from({length:Math.max(0,Math.min(length,total-offset))},(_,i)=>({Id:offset+i+1,Number:'J-'+(offset+i+1),Modified:'2026-10-25T01:00:00Z'}))});
 const run=()=>syncVistosBatch(env,{installation:'test',entity:'ServiceList',source});
 db.failBatch=true;await assert.rejects(run());assert.equal(db.sqlite.prepare('SELECT offset FROM vistos_sync_checkpoints').get().offset,0);assert.equal(db.sqlite.prepare('SELECT count(*) n FROM vistos_source_records').get().n,0);
 let result;for(let n=0;n<101;n++)result=await run();assert.equal(result.offset,total);assert.equal(result.status,'compared');assert.equal(result.completeImport,false);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,total);
 const events=db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_integration_events').get().n;await run();assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_integration_events').get().n,events);
 await syncVistosBatch(env,{installation:'test',entity:'ServiceList',mode:'reconciliation',source});
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_integration_events').get().n,events);
 total--;await assert.rejects(syncVistosBatch(env,{installation:'test',entity:'ServiceList',mode:'reconciliation',source}),e=>e.code==='vistos_page_count_changed');
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,10073);
 assert.equal(db.sqlite.prepare("SELECT count(*) n FROM vistos_sync_checkpoints WHERE mode='delta'").get().n,0);
 db.sqlite.close();
});
test('S01: full admin permissions, explicit grants for other roles and company isolation',async()=>{
 const db=fixtureDb(),env=environment(db);
 for(const role of ['admin','management']) {
  const admin={id:'u',role,permissions:[]};
  assert.equal(hasPermission(admin,'jobs','view'),true);
  const isAdmin=role==='admin';
  for(const action of ['view_finance','view_personal','manage'])assert.equal(hasPermission(admin,'jobs',action),isAdmin);
  assert.equal(hasPermission(admin,'integrations','manage'),isAdmin);
  assert.equal(hasPermission(admin,'receivables','vistos_write'),isAdmin);
  assert.equal(hasPermission({...admin,permissions:[{moduleId:'jobs',action:'view',allowed:false}]},'jobs','view'),isAdmin);
  assert.equal(hasPermission({...admin,active:false},'jobs','view'),false);
  await assert.rejects(authorizedIntegrationScope(env,admin),e=>e.status===403);
 }
 for(const role of ['dispecer','ridic','readonly'])assert.equal(hasPermission({role,permissions:[]},'jobs','view'),false);
 assert.equal(hasPermission({role:'ridic',permissions:[{moduleId:'jobs',action:'view',allowed:true}]},'jobs','view'),false);
 await assert.rejects(authorizedIntegrationScope(env,{id:'u'}),e=>e.status===403);
 db.sqlite.prepare('INSERT INTO vistos_company_access VALUES(?,?,?)').run('u','test','1');
 await assert.rejects(authorizedIntegrationScope(env,{id:'u'},{companyId:'2'}),e=>e.status===403);
 await assert.rejects(authorizedIntegrationScope(env,{id:'u',role:'admin'},{companyId:'2'}),e=>e.status===403);
 const adminScope=await authorizedIntegrationScope(env,{id:'u',role:'admin'});
 assert.deepEqual(adminScope.companies,['1']);assert.equal(adminScope.rights.finance,true);assert.equal(adminScope.rights.personal,true);assert.equal(adminScope.rights.manage,true);
 const scope=await authorizedIntegrationScope(env,{id:'u',role:'dispecer',permissions:[]});assert.equal(scope.rights.finance,false);
 const data=await listJobs(scope,new URL('https://test/api/jobs?period=all'));assert.equal(data.stats.total,0);assert.deepEqual(data.rows,[]);db.sqlite.close();
});

test('growing job history keeps its cursor only after a stable anchor read; deletions and races restart',async()=>{
 for(const scenario of ['append','moved-anchor','count-race','shrink']){
  const db=fixtureDb(),env=environment(db);let ids=[1,2,3],changed=false;const offsets=[];
  const source=async({offset,length})=>{
   offsets.push(offset);
   return {rows:ids.slice(offset,offset+length).map(Id=>({Id,Number:'J'+Id})),filtered:ids.length+(changed&&scenario==='count-race'&&length===1?1:0),countEvidence:{filteredReported:true}};
  };
  const args={installation:'test',entity:'ServiceList',source,pageSize:2};
  await syncVistosBatch(env,args);changed=true;
  ids=scenario==='shrink'?[1,2]:scenario==='moved-anchor'?[2,3,4,5]:[1,2,3,4];
  if(scenario==='append'){
   const result=await syncVistosBatch(env,args);assert.equal(result.offset,4);assert.equal(result.completeImport,false);
   assert.deepEqual(offsets,[0,2,1]);
   assert.equal(db.sqlite.prepare('SELECT generation FROM vistos_sync_checkpoints').get().generation,1);
   assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,4);
  }else{
   await assert.rejects(syncVistosBatch(env,args),e=>e.code==='vistos_page_count_changed');
   assert.equal(db.sqlite.prepare('SELECT offset FROM vistos_sync_checkpoints').get().offset,2);
   assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,2);
  }
  db.sqlite.close();
 }
});
const baseTime=Date.parse('2026-10-24T10:00:00Z');
const alias={id:'a',external_system:'tcars',external_key:'7',vehicle_id:'v',source_system:'tcars',verified:true,status:'active',valid_from:'2020-01-01T00:00:00Z',valid_to:null};
const points=[0,1,2,3,4].map((m,i)=>({id:String(i),providerId:'7',recordedAt:new Date(baseTime+m*60000).toISOString(),latitude:i===0||i===4?51:50,longitude:14,gpsValid:true,speedKmh:i===0||i===4?20:0}));
const tracking={jobId:'j',providerId:'7',points,aliases:[alias],location:{verified:true,evidenceId:'l',latitude:50,longitude:14,radiusMeters:50},window:{from:'2026-10-24T09:00:00Z',to:'2026-10-24T11:00:00Z',verified:true},competingJobs:['j'],coverage:{complete:true}};
test('T01-T10: bounded observations, ambiguity, gaps, unknown speed, private trip, temporal aliases',()=>{
 const result=deriveJobExecution(tracking);assert.equal(result.assignmentStatus,'auto_associated');assert.deepEqual(result.visits[0].durationSeconds,{minimum:120,maximum:240});assert.equal(result.useForPayroll,false);
 assert.equal(deriveJobExecution({...tracking,competingJobs:['j','other']}).assignmentStatus,'ambiguous');
 assert.equal(deriveJobExecution({...tracking,aliases:[]}).assignmentStatus,'candidate');
 assert.equal(deriveJobExecution({...tracking,aliases:[{...alias,valid_to:'2026-10-24T10:02:00Z'}]}).conditions.vehicle,false);
 assert.equal(deriveJobExecution({...tracking,points:points.slice(0,-1)}).visits[0].durationSeconds,null);
 assert.equal(deriveJobExecution({...tracking,coverage:{complete:false}}).visits[0].durationSeconds,null);
 assert.equal(deriveJobExecution({...tracking,points:points.map(p=>({...p,speedKmh:null}))}).visits.length,0);
 assert.equal(deriveJobExecution({...tracking,points:points.map(p=>({...p,gpsValid:false}))}).visits.length,0);
 assert.equal(deriveJobExecution({...tracking,points:[points[0],points[1],points[1],points[1],points[4]]}).visits.length,0);
 assert.equal(deriveJobExecution({...tracking,trips:[{private:true,from:tracking.window.from,to:tracking.window.to}]}).visits.length,0);
 assert.equal(vehicleTrackingHistoryPoint({externalVehicleId:'7',latitude:50,longitude:14,lastGpsAt:'2026-10-24T10:00:00Z',speedKmh:null}).speedKmh,null);
});
test('T04: GPS cursor covers >6000 points without first-page truncation',async()=>{
 const db=fixtureDb();const stmt=db.sqlite.prepare('INSERT INTO vehicle_tracking_gps_points(id,vehicle_key,latitude,longitude,speed_kmh,recorded_at,gps_valid) VALUES(?,?,?,?,?,?,1)');
 for(let i=0;i<6101;i++)stmt.run(String(i).padStart(5,'0'),'7',50,14,0,new Date(baseTime+i*1000).toISOString());
 let cursor=null,seen=0;do{const page=await loadJobTrackingInterval(db,{vehicleKey:'7',from:'2026-10-24T09:00:00Z',to:'2026-10-24T13:00:00Z',cursor,now:new Date('2026-10-25')});seen+=page.points.length;cursor=page.nextCursor;}while(cursor);
 assert.equal(seen,6101);db.sqlite.close();
});
test('P09/P11/P13: authoritative decreases, negative/unknown balances and protected states',()=>{
 const row={PriceWithTax:'12100',AmountPaid:'3000',AmountPaidProformaInvoice:'0',RemainToPay:'9100',IsPaid:false};
 assert.equal(invoiceAccountingState(row,{modelVerified:true}).paid,'3000');assert.equal(invoiceAccountingState({...row,RemainToPay:null},{modelVerified:true}).remaining,null);
 assert.equal(invoiceAccountingState({...row,RemainToPay:'-10'},{modelVerified:true}).accountingStatus,'overpaid');
 assert.equal(invoiceAccountingState({...row,RemainToPay:'1.99',IsPaid:true},{modelVerified:true}).conflict,false);
 assert.equal(invoiceAccountingState({...row,PriceWithTax:'-100'},{modelVerified:true}).accountingStatus,'accounting_review');
 assert.equal(invoiceAccountingState(row,{modelVerified:true,protectedStatus:'disputed'}).status,'disputed');
});
function paymentFixture(db){
 const allocation={allocationId:'a1',transactionId:'tx',invoiceSourceId:'10',companyId:'1',currencyId:'2',bankAccount:'bank',bankDate:'2026-10-24',amount:'2500',transactionAmount:'7500',revision:'r1',confirmedBy:'user',confirmedAt:'2026-10-24',confirmationMethod:'human',installation:'test'};
 const contract={...mapping,entities:{...mapping.entities,InvoiceIssued:{fixedCompanyId:'1'}},writer:{permissionsVerified:true,recalculationVerified:true,lookupVerified:true,accountingModelVerified:true,decimalStringAccepted:true,externalKeyFilterVerified:true,invoicePaymentFilterVerified:true,templateVerified:true,externalKeyWritable:true,receivedDirectionId:'3',currencyPrecision:{'2':2},testEvidence:{create:'proof',partial:'proof',multiple:'proof',lastReversal:'proof'},exclusiveSources:[{companyId:'1',bankAccount:'bank',source:'KB',validFrom:'2020-01-01',writer:'smart',evidenceId:'proof'}]}};
 const env={...environment(db,contract),VISTOS_PAYMENT_WRITE_ENABLED:'true'};
 return {allocation,contract,env};
}
async function seedCommand(db,p){p.fingerprint=await fingerprint(p);db.sqlite.prepare(`INSERT INTO vistos_allocation_confirmations(allocation_id,transaction_id,revision,installation,company_id,invoice_source_id,bank_account,currency_id,amount_decimal,transaction_amount_decimal,bank_date,confirmation_method,confirmed_by,confirmed_at,fingerprint,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p.allocationId,p.transactionId,p.revision,'test',p.companyId,p.invoiceSourceId,p.bankAccount,p.currencyId,p.amount,p.transactionAmount,p.bankDate,p.confirmationMethod,p.confirmedBy,p.confirmedAt,p.fingerprint,JSON.stringify(p));
 db.sqlite.prepare(`INSERT INTO vistos_payment_commands(id,allocation_id,revision,operation_kind,installation,company_id,invoice_source_id,state,fingerprint,payload_json,created_at,updated_at) VALUES('cmd',?,?, 'create','test',?,?,'ready',?,?,?,?)`).run(p.allocationId,p.revision,p.companyId,p.invoiceSourceId,p.fingerprint,JSON.stringify(p),'2026-10-24','2026-10-24');}
test('P01/P04/P05/P06/S03: one create despite timeout, summary pending, verification with writer off',async()=>{
 const db=fixtureDb(),{allocation:p,env}=paymentFixture(db);await seedCommand(db,p);let sends=0,payment=null,summary=false;
 const provider={async read(entity){return entity==='Payment'?payment:{Id:10,Currency_FK:2,PriceWithTax:'12100',AmountPaid:'4000',AmountPaidProformaInvoice:'0',RemainToPay:'8100'};},async find(){return payment;},async template(){return {};},async send(payload){sends++;assert.equal(payload.CreateParam.Data.Amount,'2500');payment={Id:99,InvoiceIssued_FK:10,Currency_FK:2,BusinessUnit_FK:1,Amount:'2500',Date:p.bankDate,PaymentType_FK:3,Ext_ID:'smart:a1',AdvancedPayment:false};throw Error('response lost');},async verifySummary(){return summary;}};
 let r=await processPaymentCommand(env,'cmd',{provider});assert.equal(r.state,'outcome_unknown');assert.equal(sends,1);
 r=await processPaymentCommand({...env,VISTOS_PAYMENT_WRITE_ENABLED:'false'},'cmd',{provider});assert.equal(r.state,'recalculation_pending');assert.equal(sends,1);
 summary=true;r=await processPaymentCommand({...env,VISTOS_PAYMENT_WRITE_ENABLED:'false'},'cmd',{provider});assert.equal(r.state,'confirmed');assert.equal(sends,1);
 await processPaymentCommand(env,'cmd',{provider});assert.equal(sends,1);db.sqlite.close();
});
test('P07/P10/P15/P16: no unconfirmed write, explicit currency/company/source policy and finance mutex',async()=>{
 const db=fixtureDb(),{allocation,contract,env}=paymentFixture(db);
 assert.equal(writeGate(env,contract,allocation).enabled,true);assert.equal(writeGate({},contract,allocation).enabled,false);
 assert.equal(writeGate(env,contract,{...allocation,confirmedBy:null}).enabled,false);assert.equal(writeGate(env,contract,{...allocation,currencyId:'9'}).enabled,false);
 assert.equal(writeGate(env,contract,{...allocation,companyId:'2'}).enabled,false);
 await acquireFinanceLocks(db,['invoice:1'],'a');await assert.rejects(acquireFinanceLocks(db,['invoice:1'],'b'),e=>e.code==='finance_resource_busy');db.sqlite.close();
});

test('P02/P03/P15/P16: split allocations reserve actual bank amount atomically, not match score',async()=>{
 const db=fixtureDb(),{contract}=paymentFixture(db);contract.bank={verified:true,source:'KB',accountPath:'account',amountPath:'amount',currencyPath:'currency',currencyIds:{CZK:'2'}};
 const env=environment(db,contract),scope={db,installation:'test',companies:['1'],user:{id:'u'}};
 db.sqlite.prepare('INSERT INTO receivable_payment_transactions VALUES(?,?,?,?,?,?)').run('tx',JSON.stringify({account:'bank',amount:'7500',currency:'CZK'}),'kb-1','2026-10-24','CZK','KB');
 for(const [id,invoice]of [['a','10'],['b','11'],['c','12']]){
  db.sqlite.prepare('INSERT INTO receivable_invoices VALUES(?,?)').run('local-'+invoice,invoice);
  db.sqlite.prepare('INSERT INTO receivable_payment_matches VALUES(?,?,?)').run(id,'local-'+invoice,'tx');
  await (await import('../functions/_lib/vistos-integration-store.js')).persistVerifiedSourceReadback(db,'test','InvoiceIssued',{Id:Number(invoice),Currency_FK:2,Modified:'2026-10-24T10:00:00Z'},contract);
 }
 const confirm=(id,invoice,amount)=>confirmAllocation(scope,{allocationId:id,invoiceSourceId:invoice,companyId:'1',currencyId:'2',amount,bankAccount:'bank',revision:'rev-'+id});
 const one=await confirm('a','10','2500');const two=await confirm('b','11','5000');assert.equal(one.amount,'2500');assert.equal(two.amount,'5000');
 await assert.rejects(confirm('c','12','0.01'),e=>e.code==='transaction_overallocated');
 assert.equal((await confirm('a','10','2500')).revision,'rev-a');
 const {previewTransfers}=await import('../functions/_lib/vistos-payment-outbox.js');await assert.rejects(previewTransfers(scope,['c'],env),e=>e.code==='allocation_not_confirmed');
 db.sqlite.close();
});

test('P09/P14/P17: owned Save/Remove are separate commands, conflicts and lost answers never retry',async()=>{
 const {preparePaymentCorrection,submitPaymentCorrection}=await import('../functions/_lib/vistos-payment-outbox.js');
 const db=fixtureDb(),{allocation:p,contract,env}=paymentFixture(db);
 contract.writer.testEvidence={...contract.writer.testEvidence,amount:'proof',rebind:'proof',remove:'proof'};contract.writer.removalScopeEvidence={verified:true,evidenceId:'proof',companyIds:['1']};environment(db,contract);
 await seedCommand(db,p);db.sqlite.prepare("UPDATE vistos_payment_commands SET state='confirmed',payment_source_id='99' WHERE id='cmd'").run();
 const scope={db,installation:'test',companies:['1'],user:{id:'user'}};
 let payment={Id:99,InvoiceIssued_FK:10,Currency_FK:2,BusinessUnit_FK:1,Amount:'2500',Date:p.bankDate,PaymentType_FK:3,Ext_ID:'smart:a1',AdvancedPayment:false},sends=0,removed=false,verifiedInvoices=[];
 const provider={async read(entity,id){return entity==='Payment'?payment:{Id:Number(id),Currency_FK:2,PriceWithTax:'12100',AmountPaid:removed?'0':payment.Amount,AmountPaidProformaInvoice:'0',RemainToPay:removed?'12100':'9100'};},async find(){return payment;},async send(payload){sends++;if(payload.SaveParam){assert.deepEqual(payload.SaveParam.ColNameToUpdate,[payload.SaveParam.Data.Amount?'Amount':'InvoiceIssued_FK']);Object.assign(payment,payload.SaveParam.Data);}else{assert.equal(payload.RemoveParam.EntityName,'Payment');removed=true;}throw Error('answer lost');},async verifySummary(invoice){verifiedInvoices.push(String(invoice.Id));return true;},async removalEvidence(){return removed;}};
 for(const input of [{operation:'amount',amount:'2000',reason:'fixture correction'},{operation:'rebind',invoiceSourceId:'11',reason:'fixture rebind'},{operation:'remove',reason:'fixture reversal'}]){
  const latest=db.sqlite.prepare("SELECT id FROM vistos_payment_commands WHERE state='confirmed' ORDER BY created_at DESC LIMIT 1").get();
  const preview=await preparePaymentCorrection(scope,latest.id,input,env,{provider});
  const submitted=await submitPaymentCorrection(scope,latest.id,{...input,fingerprint:preview.fingerprint},env,{provider});
  const before=sends;let result=await processPaymentCommand(env,submitted.id,{provider});assert.equal(result.state,'outcome_unknown');assert.equal(sends,before+1);
  result=await processPaymentCommand({...env,VISTOS_PAYMENT_WRITE_ENABLED:'false'},submitted.id,{provider});assert.equal(result.state,input.operation==='remove'?'reversed_confirmed':'confirmed');assert.equal(sends,before+1);
 }
 assert.ok(verifiedInvoices.includes('10')&&verifiedInvoices.includes('11'));assert.equal(db.sqlite.prepare('SELECT status FROM vistos_allocation_confirmations').get().status,'reversed');
 db.sqlite.close();
});

test('P04: concurrent workers claim one sender',async()=>{
 const db=fixtureDb(),{allocation:p,env}=paymentFixture(db);await seedCommand(db,p);let sends=0,release;
 const paused=new Promise(r=>release=r);let payment=null;
 const provider={async find(){return payment;},async template(){return{};},async read(entity){return entity==='Payment'?payment:{Id:10,Currency_FK:2,PriceWithTax:'12100',AmountPaid:'0',AmountPaidProformaInvoice:'0',RemainToPay:'12100'};},async send(){sends++;await paused;payment={Id:99,InvoiceIssued_FK:10,Currency_FK:2,BusinessUnit_FK:1,Amount:p.amount,Date:p.bankDate,PaymentType_FK:3,Ext_ID:'smart:a1',AdvancedPayment:false};return {data:{EntityID:99}};},async verifySummary(){return true;}};
 const first=processPaymentCommand(env,'cmd',{provider});while(!sends)await new Promise(r=>setTimeout(r,1));
 const second=await processPaymentCommand(env,'cmd',{provider});assert.equal(second.busy,true);release();assert.equal((await first).state,'confirmed');assert.equal(sends,1);db.sqlite.close();
});

test('P12/S02: transport rejects non-success 2xx/proxy; shared refresh and scoped cookie rotation',async()=>{
 const {fetchVistosExecute,loginVistosExecute,executeVistosSession}=await import('../functions/_lib/vistos-execute-client.js');
 const saved=globalThis.fetch,env={VISTOS_API_BASE_URL:'https://vistos.example',VISTOS_API_USERNAME:'fixture',VISTOS_API_PASSWORD:'fixture',VISTOS_EXACT_DECIMALS:true};
 try{
  for(const status of [200,210,212,214,215,220]){globalThis.fetch=async()=>new Response(JSON.stringify({status:status===214?'Unauthenticated':'Error'}),{status});await assert.rejects(fetchVistosExecute(env,'GetByIdParam',{}),e=>e.upstreamStatus===status);}
  globalThis.fetch=async()=>new Response('<html>proxy</html>');await assert.rejects(fetchVistosExecute(env,'CreateParam',{}),e=>e.code==='vistos_api_invalid_json');
  let refreshed=false,refreshes=0,calls=0;
  globalThis.fetch=async(url,options)=>{const body=JSON.parse(options.body);if(body.LoginParam)return new Response('{"status":"OK"}',{headers:{'Set-Cookie':'VistosAccessToken_test=old; Path=/API; Secure; HttpOnly'}});
   if(body.RefreshAuthTokenParam){refreshes++;await new Promise(r=>setTimeout(r,5));refreshed=true;return new Response('{"status":"OK"}',{headers:{'Set-Cookie':'VistosAccessToken_test=new; Path=/API; Secure; HttpOnly'}});}
   calls++;if(!refreshed)return new Response('{"status":"Unauthenticated"}',{status:214});assert.match(options.headers.Cookie,/VistosAccessToken_test=new/);return new Response('{"status":"OK","data":{"Id":1,"Amount":1.10}}');};
  const session=await loginVistosExecute(env);const responses=await Promise.all([executeVistosSession(env,session,'GetByIdParam',{EntityId:1}),executeVistosSession(env,session,'GetByIdParam',{EntityId:2})]);assert.equal(refreshes,1);assert.equal(calls,4);assert.equal(responses[0].body.data.Amount,'1.10');
  refreshed=false;await assert.rejects(executeVistosSession(env,session,'CreateParam',{}, {readOnly:false}));assert.equal(refreshes,1);
 }finally{globalThis.fetch=saved;}
});


test('J04/J05: reconciliation compares IDs and hashes without deleting an unseen record',async()=>{
 const db=fixtureDb(),env=environment(db);let rows=[{Id:1,Number:'one',Modified:'2026-10-25T01:00:00Z'},{Id:2,Number:'two',Modified:'2026-10-25T01:00:00Z'}];
 const source=async()=>({rows,filtered:rows.length,countEvidence:{filteredReported:true}});
 await syncVistosBatch(env,{installation:'test',entity:'ServiceList',source});
 rows=[{Id:1,Number:'changed',Modified:'2026-10-25T02:00:00Z'},{Id:3,Number:'three',Modified:'2026-10-25T02:00:00Z'}];
 const result=await syncVistosBatch(env,{installation:'test',entity:'ServiceList',mode:'reconciliation',source});
 assert.equal(result.comparison.added,1);assert.equal(result.comparison.changed,1);assert.equal(result.comparison.missing,1);
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM vistos_source_records').get().n,3);db.sqlite.close();
});
test('P04: worker losing its lease during preflight cannot send',async()=>{
 const db=fixtureDb(),{env,allocation:p}=paymentFixture(db);await seedCommand(db,p);let sends=0;
 const provider={async find(){return null;},async read(){return {Id:10,Currency_FK:2,PriceWithTax:'12100',AmountPaid:'0',AmountPaidProformaInvoice:'0',RemainToPay:'12100'};},async template(){db.sqlite.prepare("UPDATE vistos_payment_commands SET lease_owner='new-worker'").run();return {};},async send(){sends++;}};
 const result=await processPaymentCommand(env,'cmd',{provider});assert.equal(result.errorCode,'payment_worker_lease_lost');assert.equal(sends,0);db.sqlite.close();
});


test('J10/S01: authenticated backend paging/history and forbidden finance/company',async()=>{
 const db=fixtureDb(),env={...environment(db),AUTH_MODE:'mock'};
 const user={id:'fixture-user',email:'fixture@example.invalid',role:'management',permissions:[{moduleId:'jobs',action:'view',allowed:true}]};env.AUTH_USERS_JSON=JSON.stringify([user]);
 db.sqlite.prepare('INSERT INTO vistos_company_access VALUES(?,?,?)').run(user.id,'test','1');
 const cookie=(await createSessionCookie(env,user)).split(';')[0];
 const call=(action,path,params={})=>handleVistosRequest({env,request:new Request('https://fixture.invalid'+path,{headers:{Cookie:cookie}}),params},action);
 assert.equal((await call('transfer-list','/api/receivables/vistos/payment-transfers')).status,403);
 assert.equal((await call('jobs-list','/api/jobs?company=2')).status,403);
 await syncVistosBatch(env,{installation:'test',entity:'ServiceList',source:async()=>({rows:Array.from({length:61},(_,i)=>({Id:i+1,Number:'fixture-'+i,Modified:'2026-10-25T01:00:00Z'})),filtered:61,countEvidence:{filteredReported:true}})});
 const response=await call('jobs-list','/api/jobs?period=all&pageSize=25&page=3');assert.equal(response.status,200);assert.equal((await response.json()).rows.length,11);
 const appSource=readFileSync(new URL('../src/app.js',import.meta.url),'utf8');
 const overviewPath=appSource.match(/readJobsSummary:[^\n]*apiJson\("([^"]+)"\)/)?.[1];
 assert.ok(overviewPath,'operations overview has a real jobs-source URL');
 const overview=await call('jobs-list',overviewPath);assert.equal(overview.status,200,'UI request must conform to actual Jobs pagination');
 const overviewBody=await overview.json();assert.equal(overviewBody.importProgress.total,61);assert.ok(overviewBody.importProgress.lastReceivedAt);
 const id=db.sqlite.prepare('SELECT id FROM vistos_source_records LIMIT 1').get().id;
 const history=await call('job-history','/api/jobs/'+id+'/history',{id});assert.equal(history.status,200);const historyBody=await history.json();assert.equal(historyBody.events.length,1);assert.equal(historyBody.events[0].actor,null);
 db.sqlite.prepare('UPDATE vistos_integration_events SET fields_json=? WHERE entity_id=?').run(JSON.stringify(['Number','Phone','PriceWithTax','UnknownSecret']),id);
 const filteredHistory=await (await call('job-history','/api/jobs/'+id+'/history',{id})).json();
 assert.deepEqual(filteredHistory.events[0].changedFields.map(f=>f.field),['Number']);
 assert.ok(!JSON.stringify(filteredHistory).includes('fields_json'));
 const contract={...mapping,entities:{...mapping.entities,InvoiceIssued:{fixedCompanyId:'1'}},bank:{verified:true,source:'KB',amountPath:'amount',currencyPath:'currency',accountPath:'account',currencyIds:{CZK:'2'}}};environment(db,contract);
 await persistVerifiedSourceReadback(db,'test','InvoiceIssued',{Id:10,Modified:'2026-10-25T01:00:00Z',AmountPaid:'0',RemainToPay:'100'},contract);
 db.sqlite.exec("ALTER TABLE receivable_payment_matches ADD COLUMN matched_amount REAL;INSERT INTO receivable_invoices VALUES('invoice','10');INSERT INTO receivable_payment_matches VALUES('match','invoice','tx',25);");
 db.sqlite.prepare('INSERT INTO receivable_payment_transactions VALUES(?,?,?,?,?,?)').run('tx',JSON.stringify({amount:'100.00',currency:'CZK',account:'fixture-bank'}),'bank-id','2026-10-24','CZK','KB');
 user.permissions.push({moduleId:'jobs',action:'view_finance',allowed:true});env.AUTH_USERS_JSON=JSON.stringify([user]);
 const transfers=await call('transfer-list','/api/receivables/vistos/payment-transfers');assert.equal(transfers.status,200);const listed=await transfers.json();assert.equal(listed.candidates.length,1);assert.equal(listed.candidates[0].companyId,'1');assert.equal(listed.candidates[0].transactionAmount,'100.00');db.sqlite.close();
});

test('Jobs detail-backed import retains list fields, checks identity, and rolls back a failed page',async()=>{
 const db=fixtureDb(),contract=structuredClone(mapping);
 contract.entities.ServiceList={...contract.entities.ServiceList,detailOnImport:true,detailVerified:true,companyField:'Issuer_FK'};
 delete contract.entities.ServiceList.fixedCompanyId;
 const env=environment(db,contract),source=async()=>({rows:[{Id:1,Number:'Z-1'},{Id:2,Number:'Z-2'}],filtered:2,countEvidence:{filteredReported:true}});
 let mismatch=true;
 const detailSource=async id=>({Id:mismatch&&id==='2'?99:Number(id),Issuer_FK:1,Vozidlo_FK:'22',Auto_FK:999,AllocatedVehicle:[998],Modified:'2026-10-25T09:00:00Z'});
 await assert.rejects(syncVistosBatch(env,{installation:'test',entity:'ServiceList',source,detailSource}),e=>e.code==='vistos_detail_identity_mismatch');
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,0);
 assert.equal(db.sqlite.prepare('SELECT offset FROM vistos_sync_checkpoints').get().offset,0);
 mismatch=false;await syncVistosBatch(env,{installation:'test',entity:'ServiceList',source,detailSource});
 const rows=db.sqlite.prepare('SELECT * FROM vistos_source_records ORDER BY source_id').all();
 assert.equal(rows.length,2);assert.equal(rows[0].company_id,'1');assert.equal(rows[0].number,'Z-1');assert.ok(rows[0].detail_at);assert.equal(rows[0].vehicle_ids_json,'["22"]');
 const listAgain=await normalizeSourceRecord({Id:1,Number:'Z-1',Modified:'2026-10-25T09:00:00Z'},{installation:'test',entity:'ServiceList',contract,previous:rows[0]});
 assert.equal(listAgain.company_id,'1');assert.equal(listAgain.vehicle_ids_json,'["22"]');
 db.sqlite.close();
});

test('Jobs items inherit company from exact parent in the same installation, never a customer',async()=>{
 const {normalizeImportedRecord}=await import('../functions/_lib/vistos-integration-store.js');
 const db=fixtureDb(),contract=structuredClone(mapping);
 contract.entities.ServiceListItem={parentField:'ServiceList_FK',inheritCompanyFromParent:true,verifiedFields:['ServiceList_FK']};
 const env=environment(db,contract);
 await persistVerifiedSourceReadback(db,'other','ServiceList',{Id:8,Number:'foreign'},contract);
 const options={installation:'test',entity:'ServiceListItem',contract};
 const unknown=await normalizeImportedRecord(db,{Id:1,ServiceList_FK_RecordId:8,CustomerCompany_FK_RecordId:1},options);
 assert.equal(unknown.company_id,null);assert.equal(unknown.parent_id,'8');
 await persistVerifiedSourceReadback(db,'test','ServiceList',{Id:8,Number:'own'},contract);
 const known=await normalizeImportedRecord(db,{Id:1,ServiceList_FK_RecordId:8},options);
 assert.equal(known.company_id,'1');assert.notEqual(known.fingerprint,unknown.fingerprint);
 db.sqlite.close();
});

test('Jobs tracking traverses neighbouring source jobs through the temporal resolver',async()=>{
 const {enrichJobExecution}=await import('../functions/_lib/vistos-tracking-enrichment.js');
 const db=fixtureDb(),env=environment(db);
 db.sqlite.exec('CREATE TABLE fleet_vehicle_external_aliases(id TEXT,external_system TEXT,external_key TEXT,vehicle_id TEXT,status TEXT,valid_from TEXT,valid_to TEXT,metadata_json TEXT)');
 for(const [id,system,key]of [['v','vistos','113'],['t','tcars','7']])db.sqlite.prepare('INSERT INTO fleet_vehicle_external_aliases VALUES(?,?,?,?,?,?,?,?)').run(id,system,key,'car','active','2020-01-01T00:00:00Z',null,JSON.stringify({verified:true,source_system:system}));
 const contract=structuredClone(mapping);contract.entities.ServiceList.verifiedFields.push('DateOfRealization');contract.entities.ServiceList.plannedField='DateOfRealization';
 contract.tracking={tripPrivacyVerified:true,tripCompletenessVerified:true,timeZoneEvidenceId:'fixture',timeZone:'Europe/Prague'};
 await persistVerifiedSourceReadback(db,'test','ServiceList',{Id:1,DateOfRealization:'2026-10-24',Vozidlo_FK:113},contract);
 const job=db.sqlite.prepare('SELECT * FROM vistos_source_records').get();
 const result=await enrichJobExecution(env,job,contract,{now:new Date('2026-10-25'),tripReader:async()=>[]});
 assert.ok(result);const row=db.sqlite.prepare('SELECT * FROM job_execution_evidence').get();
 assert.equal(row.assignment_status,'unavailable');assert.ok(JSON.parse(row.evidence_json).reasons.includes('history_unavailable'));assert.equal(row.use_for_payroll,0);
 db.sqlite.close();
});

test('priority headers validate detail wall-time and parent items retain isolated coverage',async()=>{
 const db=fixtureDb();const contract=structuredClone(mapping);
 Object.assign(contract.entities.ServiceList,{detailOnImport:true,detailVerified:true,priorityFilterVerified:true,priorityWindow:{from:'2026-10-20T00:00:00',to:'2026-10-27T00:00:00'}});
 contract.entities.ServiceListItem={readVerified:true,orderVerified:true,detailVerified:true,detailOnImport:true,parentFilterVerified:true,parentField:'ServiceList_FK',inheritCompanyFromParent:true,idOrder:'Id asc',verifiedFields:['ServiceList_FK']};
 const env=environment(db,contract),page=rows=>({filtered:rows.length,countEvidence:{filteredReported:true},rows});
 const header=()=>syncVistosBatch(env,{installation:'test',entity:'ServiceList',mode:'priority_backfill',source:async({filter})=>{assert.deepEqual(filter,{Modified_From:contract.entities.ServiceList.priorityWindow.from,Modified_To:contract.entities.ServiceList.priorityWindow.to});return page([{Id:10}]);},detailSource:async()=>({Id:10,Number:'recent',Modified:'2026-10-24T12:30:00.123'})});
 const result=await header();assert.equal(result.offset,1);assert.equal(result.completeImport,false);assert.equal((await header()).alreadyRead,true);
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_sync_checkpoints WHERE mode='initial_backfill'").get().n,0);
 const items=detail=>syncVistosBatch(env,{installation:'test',entity:'ServiceListItem',mode:'parent:10',source:async({filter})=>{assert.deepEqual(filter,{ServiceList_FK:[10]});return page([{Id:20,ServiceList_FK:10}]);},detailSource:async()=>detail});
 await assert.rejects(items({Id:20,ServiceList_FK:11}),e=>e.code==='vistos_parent_filter_ignored');
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_source_records WHERE entity='ServiceListItem'").get().n,0);
 await items({Id:20,ServiceList_FK:10,Modified:'2026-10-24T12:30:00.123'});
 assert.equal(db.sqlite.prepare("SELECT company_id FROM vistos_source_records WHERE entity='ServiceListItem'").get().company_id,'1');
 assert.equal((await items({Id:20,ServiceList_FK:10})).alreadyRead,true);
 db.sqlite.prepare("UPDATE vistos_source_records SET fingerprint='changed-parent' WHERE source_id='10'").run();
 await items({Id:20,ServiceList_FK:10,Modified:'2026-10-24T12:30:00.123'});
 const refreshed=db.sqlite.prepare("SELECT generation,comparison_json FROM vistos_sync_checkpoints WHERE mode='parent:10'").get();
 assert.equal(refreshed.generation,2);assert.equal(JSON.parse(refreshed.comparison_json).parentFingerprint,'changed-parent');
 db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET last_success_at='2020-01-01T00:00:00Z' WHERE mode='parent:10'").run();
 await items({Id:20,ServiceList_FK:10,Modified:'2026-10-24T12:30:00.123'});
 assert.equal(db.sqlite.prepare("SELECT generation FROM vistos_sync_checkpoints WHERE mode='parent:10'").get().generation,3);
 contract.entities.ServiceList.priorityWindow={from:'2026-10-25T00:00:00',to:'2026-10-27T00:00:00'};environment(db,contract);
 await assert.rejects(header(),e=>e.code==='vistos_modified_filter_ignored');
 assert.equal(db.sqlite.prepare("SELECT offset FROM vistos_sync_checkpoints WHERE mode='priority_backfill'").get().offset,0);
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_source_records WHERE entity='ServiceList'").get().n,1);
 db.sqlite.close();
});

function queueFixture(count=3){
 const db=fixtureDb(),contract=structuredClone(mapping);
 contract.entities.ServiceListItem={readVerified:true,parentFilterVerified:true};
 const insert=db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,number,fields_json,fingerprint,received_at,mapping_version) VALUES(?,'test','ServiceList',?,?,'JOB','{}',?,'2026-10-26T01:00:00Z','test')");
 for(let i=1;i<=count;i++)insert.run(String(i),String(i),'1','fp'+i);
 insert.run('foreign','9999','other','private');
 return {db,contract};
}
test('jobs queue drains multiple parents, bounds backlog, scopes companies and joins overlapping ticks',async()=>{
 const {db,contract}=queueFixture(81);let clock=1000000;const calls=[];
 const options={deadline:clock+80000,clock:()=>clock,maxBatches:4,syncBatch:async(env,args)=>{
  assert.equal(env.syncRequestDeadline,1080000);calls.push(args);
  assert.deepEqual(await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{deadline:clock+80000,clock:()=>clock}),[]);
  clock+=1000;return {status:'compared'};
 }};
 const result=await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,options);
 assert.equal(result.length,4);assert.ok(calls.every(c=>c.entity==='ServiceListItem'&&c.mode!=='parent:9999'));
 assert.equal(new Set(calls.map(c=>c.mode)).size,4);assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);
 db.sqlite.close();
});
test('jobs queue shares a run deadline and stops on provider or capacity limits',async()=>{
 for(const code of ['vistos_request_budget_exhausted','vistos_target_capacity_exceeded']){
  const {db,contract}=queueFixture();const calls=[];
  const reads=await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{syncBatch:async(_env,args)=>{calls.push(args);throw Object.assign(Error(code),{code});}});
  assert.equal(calls.length,1);assert.equal(reads[0].code,code);assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);db.sqlite.close();
 }
 const {db,contract}=queueFixture();let clock=1000000,calls=0;
 await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{deadline:clock+80000,clock:()=>clock,syncBatch:async()=>{calls++;clock+=75000;return {status:'partial'};}});
 assert.equal(calls,1);db.sqlite.close();
});
test('jobs progress remains visible with empty filters and cannot include another company',async()=>{
 const {db,contract}=queueFixture(3);environment(db,contract);
 db.sqlite.prepare("UPDATE vistos_source_records SET received_at='2099-01-01T00:00:00Z' WHERE company_id='other'").run();
 const data=await listJobs({db,installation:'test',companies:['1'],rights:{}},new URL('https://test/api/jobs?period=all&status=done'));
 assert.equal(data.rows.length,0);assert.equal(data.stats.total,0);
 assert.deepEqual({...data.importProgress},{total:3,lastReceivedAt:'2026-10-26T01:00:00Z',itemsPending:3});db.sqlite.close();
});

test('jobs runner stops backlog counting at the header gate without weakening it',async()=>{
 const {db,contract}=queueFixture(120),prepare=db.prepare.bind(db),counts=[];
 db.prepare=sql=>{const statement=prepare(sql),first=statement.first.bind(statement);statement.first=async()=>{const result=await first();if(sql.startsWith('SELECT COUNT(*) AS count FROM (SELECT 1'))counts.push(result.count);return result;};return statement;};
 const calls=[];
 await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{maxBatches:3,syncBatch:async(_env,args)=>{calls.push(args);return {status:'compared'};}});
 assert.deepEqual(counts,[80]);
 assert.equal(calls.length,3);assert.ok(calls.every(call=>call.entity==='ServiceListItem'));
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) count FROM vistos_source_records WHERE company_id='1'").get().count,120);
 db.sqlite.close();
});

test('parent queue covering index preserves pending/stale selection and exact scoped UI counts',async()=>{
 const {db,contract}=queueFixture(6),now='2026-12-05T18:00:00Z';environment(db,contract);
 const insert=db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,last_success_at,comparison_json,updated_at) VALUES(?,'test','ServiceListItem',?,?,?,?,?)");
 for(const [id,status,fp,at]of [[1,'compared','fp1',now],[2,'compared','changed',now],[3,'compared','fp3','2026-12-01T18:00:00Z'],[4,'partial','fp4',now],[6,'compared',null,now]])
   insert.run('cp'+id,'parent:'+id,status,at,JSON.stringify({parentFingerprint:fp}),now);
 const prepare=db.prepare.bind(db),queries=[];
 db.prepare=sql=>{const statement=prepare(sql),bind=statement.bind.bind(statement);statement.bind=(...values)=>{if(sql.includes('LEFT JOIN vistos_sync_checkpoints c'))queries.push({sql,values});return bind(...values);};return statement;};
 const selection=async()=>{const calls=[];await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{deadline:Date.parse(now)+80000,clock:()=>Date.parse(now),syncBatch:async(_env,args)=>{calls.push(args);return {status:'compared'};}});return calls;};
 const before=await selection();
 db.sqlite.exec(readFileSync(new URL('../migrations/modular/archive/20261205_vistos_job_parent_queue_cover.sql',import.meta.url),'utf8'));
 queries.length=0;const after=await selection();
 assert.deepEqual(after,before);
 assert.deepEqual(after.filter(call=>call.entity==='ServiceListItem').map(call=>call.mode).sort(),['parent:2','parent:3','parent:4','parent:5','parent:6']);
 const data=await listJobs({db,installation:'test',companies:['1'],rights:{}},new URL('https://test/api/jobs?period=all'));
 assert.equal(data.importProgress.total,6);assert.equal(data.importProgress.itemsPending,4);
 assert.ok(queries.length>=3);
 for(const query of queries){const plan=db.sqlite.prepare('EXPLAIN QUERY PLAN '+query.sql).all(...query.values);assert.ok(plan.some(row=>row.detail.includes('COVERING INDEX idx_vistos_job_parent_queue_cover')),JSON.stringify(plan));}
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) count FROM vistos_source_records").get().count,7);
 db.sqlite.close();
});


test('Job items: paging beyond 100, company isolation and explicit scoped refresh permission',async()=>{
 const db=fixtureDb(),env={...environment(db),AUTH_MODE:'mock'};
 const user={id:'items-user',role:'management',permissions:[]};env.AUTH_USERS_JSON=JSON.stringify([user]);
 db.sqlite.prepare('INSERT INTO vistos_company_access VALUES(?,?,?)').run(user.id,'test','1');
 const cookie=(await createSessionCookie(env,user)).split(';')[0];
 const call=(action,id='parent',query='',method='GET',body={})=>handleVistosRequest({env,params:{id},request:new Request('https://fixture.invalid/api/jobs/'+id+query,{method,headers:{Cookie:cookie},...(method==='POST'?{body:JSON.stringify(body)}:{})})},action);
 const insert=db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,parent_id,number,fields_json,fingerprint,received_at,mapping_version) VALUES(?,'test',?,?,?,?,?,'{}','fp','2026-10-26T01:00:00Z','test')");
 insert.run('parent','ServiceList','1','1',null,'JOB');insert.run('foreign','ServiceList','2','2',null,'OTHER');
 for(let i=0;i<101;i++)insert.run('item-'+i,'ServiceListItem',String(i+1),'1','1','ITEM');
 insert.run('foreign-item','ServiceListItem','102','2','1','SECRET');
 db.sqlite.exec('BEGIN');
 for(let i=0;i<12000;i++)insert.run('noise-'+i,'ServiceListItem',String(i+1000),'1','other-parent','NOISE');
 db.sqlite.exec('COMMIT');
 const prepare=db.prepare.bind(db),queries=[];
 db.prepare=sql=>{const statement=prepare(sql),bind=statement.bind.bind(statement);statement.bind=(...values)=>{if(sql.includes('FROM vistos_source_records')&&sql.includes("entity='ServiceListItem'"))queries.push({sql,values});return bind(...values);};return statement;};
 const first=await (await call('job-detail')).json(),second=await (await call('job-detail','parent','?itemsPage=2')).json();
 const rowCount=db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n;
 const itemMigration=readFileSync(new URL('../migrations/modular/archive/20261213_vistos_job_items_parent_cover.sql',import.meta.url),'utf8');
 db.sqlite.exec(itemMigration);db.sqlite.exec(itemMigration);
 for(const analyzed of [false,true]){
  if(analyzed)db.sqlite.exec('ANALYZE');
  queries.length=0;
  assert.deepEqual(await (await call('job-detail')).json(),first);
  assert.deepEqual(await (await call('job-detail','parent','?itemsPage=2')).json(),second);
  assert.ok(queries.length>=4);
  for(const query of queries){
   const plan=db.sqlite.prepare('EXPLAIN QUERY PLAN '+query.sql).all(...query.values);
   assert.ok(plan.some(r=>r.detail.includes('idx_vistos_job_items_parent_cover')&&r.detail.includes('parent_id=?')&&r.detail.includes('company_id=?')),JSON.stringify(plan));
   assert.ok(!plan.some(r=>r.detail.includes('TEMP B-TREE')),JSON.stringify(plan));
  }
 }
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,rowCount);
 assert.equal(first.items.length,100);assert.equal(first.itemsPagination.total,101);assert.equal(first.itemsPagination.hasNext,true);
 assert.equal(second.items.length,1);assert.equal(second.itemsPagination.hasNext,false);assert.ok(!first.items.some(i=>i.id==='foreign-item'));
 assert.equal((await call('job-detail','parent','?itemsPage=-1')).status,400);
 assert.equal((await call('job-items-refresh','parent','','POST')).status,403);
 user.permissions.push({moduleId:'integrations',action:'manage',allowed:true});env.AUTH_USERS_JSON=JSON.stringify([user]);
 assert.equal((await call('job-items-refresh','foreign','','POST')).status,404);
 assert.equal((await call('job-items-refresh')).status,405);
 // Valid permission reaches the existing sync gate; caller cannot redirect to finance or a different parent.
 env.VISTOS_READ_SYNC_ENABLED='false';const disabled=await call('job-items-refresh','parent','','POST',{entity:'Payment',mode:'parent:2'});
 assert.equal(disabled.status,503);assert.equal((await disabled.json()).code,'vistos_read_sync_disabled');db.sqlite.close();
});


test("jobs parent queue serves oldest unfinished work despite new arrivals and rotates a failed retry fairly", async t=>{
   const {db,contract}=queueFixture(8);t.after(()=>db.sqlite.close());
   contract.entities.ServiceList.readVerified=false;
   const env={DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db};
   let clock=Date.parse('2026-12-13T12:05:00Z');
   const now=()=>new Date(clock).toISOString();
   const addParent=(id,receivedAt,installation='test',company='1')=>db.sqlite.prepare(
     "INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,number,fields_json,fingerprint,received_at,mapping_version) VALUES(?,?,'ServiceList',?,?,'JOB','{}',?,?,'fairness-fixture')"
   ).run(installation+'-parent-'+id,installation,String(id),company,'fp'+id,receivedAt);
   db.sqlite.prepare('UPDATE vistos_source_records SET received_at=? WHERE id=?').run('2026-12-13T12:00:00Z','3');
   db.sqlite.prepare('UPDATE vistos_source_records SET received_at=? WHERE id=?').run('2026-12-13T12:01:00Z','4');
   db.sqlite.prepare('UPDATE vistos_source_records SET received_at=? WHERE id=?').run('2026-12-13T12:02:00Z','8');
   const checkpoint=db.sqlite.prepare(
     "INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,offset,expected_count,last_success_at,comparison_json,error_code,updated_at) VALUES(?,'test','ServiceListItem',?,?,?,?,?,?,?,?)"
   );
   checkpoint.run('old-partial','parent:1','partial',20,32,null,null,null,'2026-12-13T07:00:00Z');
   checkpoint.run('old-budget-error','parent:2','partial',0,41,null,null,'vistos_request_budget_exhausted','2026-12-13T07:10:00Z');
   checkpoint.run('stale-matching','parent:5','compared',3,3,'2026-12-11T00:00:00Z',JSON.stringify({parentFingerprint:'fp5'}),null,'2026-12-11T00:00:00Z');
   checkpoint.run('changed-parent','parent:6','compared',2,2,'2026-12-13T06:50:00Z',JSON.stringify({parentFingerprint:'older-fingerprint'}),null,'2026-12-13T06:50:00Z');
   checkpoint.run('fresh-matching','parent:7','compared',1,1,'2026-12-13T12:05:00Z',JSON.stringify({parentFingerprint:'fp7'}),null,'2026-12-13T06:40:00Z');
   checkpoint.run('empty-time','parent:8','partial',20,32,null,null,null,'');
   const initialArrivals=Array.from({length:20},(_,index)=>String(1000+index));
   for(let index=0;index<initialArrivals.length;index++)addParent(initialArrivals[index],new Date(clock+index*1000).toISOString());
   addParent('8888','2000-01-01T00:00:00Z','another-installation');
   const calls=[];
   let failedOnce=false;
   const syncBatch=async(_env,args)=>{
     assert.equal(args.entity,'ServiceListItem');
     const id=args.mode.slice('parent:'.length);
     const parent=db.sqlite.prepare("SELECT fingerprint FROM vistos_source_records WHERE installation='test' AND entity='ServiceList' AND source_id=? AND company_id='1'").get(id);
     assert.ok(parent,'the queue must preserve installation and company scope');
     const before=db.sqlite.prepare("SELECT offset,expected_count FROM vistos_sync_checkpoints WHERE installation='test' AND entity='ServiceListItem' AND mode=?").get(args.mode);
     calls.push(id);
     if(id==='1')assert.equal(before.offset,20,'an existing partial checkpoint resumes its saved progress');
     if(id==='2'&&!failedOnce){
       failedOnce=true;
       // The real sync catch updates this attempt time before returning its error.
       db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET updated_at=?,error_code='vistos_request_budget_exhausted',status='partial' WHERE id='old-budget-error'").run(now());
       throw Object.assign(new Error('synthetic provider budget'),{code:'vistos_request_budget_exhausted'});
     }
     const completed=before?.expected_count??1;
     db.sqlite.prepare(
       "INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,offset,expected_count,last_success_at,comparison_json,error_code,updated_at) VALUES(?,'test','ServiceListItem',?,'compared',?,?,?,?,NULL,?) "+
       "ON CONFLICT(installation,entity,mode) DO UPDATE SET status='compared',offset=excluded.offset,expected_count=excluded.expected_count,last_success_at=excluded.last_success_at,comparison_json=excluded.comparison_json,error_code=NULL,updated_at=excluded.updated_at"
     ).run('completed-'+id,args.mode,completed,completed,now(),JSON.stringify({parentFingerprint:parent.fingerprint}),now());
     return {status:'compared',offset:completed};
   };
   let drained=false;
   for(let tick=0;tick<64;tick++){
     // Keep introducing new parents during the first attempts; they must not
     // leapfrog old partial/error work or a changed, previously compared parent.
     if(tick<4)addParent(String(900+tick),now());
     const result=await runJobsReadQueue(env,db,contract,{maxBatches:1,clock:()=>clock,deadline:clock+80000,syncBatch});
     if(!result.length){drained=true;break;}
     clock+=60000;
   }
   assert.equal(drained,true);
   assert.deepEqual(calls.slice(0,6),['6','1','2','3','4','8'],
     'fingerprint mismatch is pending work; age orders it with partial/error/null checkpoints and empty updated_at falls back to received_at');
   assert.ok(initialArrivals.every(id=>calls.indexOf(id)>calls.indexOf('2')),
     'twenty new arrivals cannot overtake the old failed attempt');
   const retries=calls.flatMap((id,index)=>id==='2'?[index]:[]);
   assert.equal(retries.length,2);
   assert.ok(retries[1]>calls.indexOf('3')&&retries[1]>calls.indexOf('4')&&retries[1]>calls.indexOf('8'),
     'a failed attempt moves behind older waiting work after its updated_at changes');
   assert.equal(calls.at(-1),'5','matching stale refresh follows every genuinely pending parent');
   assert.ok(!calls.includes('7')&&!calls.includes('9999')&&!calls.includes('8888'),
     'fresh matching coverage and foreign scopes remain excluded');
   assert.equal(db.sqlite.prepare("SELECT offset FROM vistos_sync_checkpoints WHERE id='old-partial'").get().offset,32);
   assert.equal(db.sqlite.prepare("SELECT error_code FROM vistos_sync_checkpoints WHERE id='old-budget-error'").get().error_code,null);
   assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM vistos_sync_entity_locks').get().count,0);
 });

test("jobs fairness ordering preserves the scoped 79/80 header gate and hard twelve-batch ceiling", async t=>{
   for(const ownCount of [79,80]){
     const {db,contract}=queueFixture(ownCount);t.after(()=>db.sqlite.close());
     db.sqlite.prepare(
       "INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version) VALUES('outside-installation','other','ServiceList','8888','1','{}','foreign','2000-01-01T00:00:00Z','fairness-fixture')"
     ).run();
     const calls=[],clock=Date.parse('2026-12-13T12:00:00Z');
     const result=await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{
       maxBatches:100,clock:()=>clock,deadline:clock+80000,
       syncBatch:async(_env,args)=>{calls.push(args);return {status:'compared'};}
     });
     assert.equal(result.length,12);
     assert.equal(calls.length,12,'caller input cannot expand the twelve-batch limit');
     assert.equal(calls.filter(call=>call.entity==='ServiceList').length,ownCount===79?1:0,
       'foreign rows cannot push 79 own pending parents over the header threshold');
     assert.equal(calls.filter(call=>call.entity==='ServiceListItem').length,ownCount===79?11:12);
     if(ownCount===79)assert.deepEqual({entity:calls[0].entity,mode:calls[0].mode},{entity:'ServiceList',mode:'initial_backfill'});
     assert.ok(calls.every(call=>!['parent:9999','parent:8888'].includes(call.mode)));
     assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM vistos_sync_entity_locks').get().count,0);
   }
 });

test('recent jobs refresh persists a native clock window, resumes failures, and advances coverage only after commit',async()=>{
 const db=fixtureDb(),contract=structuredClone(mapping);
 Object.assign(contract.entities.ServiceList,{modifiedFilterVerified:false,detailOnImport:true,detailVerified:true,priorityFilterVerified:true,recentRefreshVerified:true,recentRefreshFrom:'2026-12-12T00:00:00'});
 const env=environment(db,contract),filters=[];
 const source=async({offset,filter})=>{filters.push(filter);return {rows:[{Id:10+offset}],filtered:2,countEvidence:{filteredReported:true}};};
 const detailSource=async id=>({Id:Number(id),Number:'recent-'+id,Modified:'2026-12-13T10:30:00.123'});
 const args={installation:'test',entity:'ServiceList',mode:'recent_refresh',pageSize:1,source,detailSource,now:'2026-12-13T12:00:00Z'};
 assert.equal((await syncVistosBatch(env,args)).offset,1);
 let cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(cp.confirmed_through,null);
 assert.deepEqual(filters[0],{Modified_From:'2026-12-12T00:00:00',Modified_To:'2026-12-14T12:00:00'});
 await assert.rejects(syncVistosBatch(env,{...args,now:'2026-12-13T12:01:00Z',detailSource:async()=>{throw Object.assign(Error('limited'),{code:'vistos_request_budget_exhausted',status:429});}}),e=>e.code==='vistos_request_budget_exhausted');
 cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(cp.offset,1);assert.equal(cp.confirmed_through,null);
 assert.equal((await syncVistosBatch(env,{...args,now:'2026-12-13T12:02:00Z'})).status,'compared');
 assert.deepEqual(filters[2],filters[0]);
 cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(cp.confirmed_through,'2026-12-13T12:00:00');assert.equal(cp.offset,2);
 assert.equal((await syncVistosBatch(env,{...args,now:'2026-12-13T12:03:00Z'})).alreadyRead,true);
 assert.equal(filters.length,5);
 db.failBatch=true;
 await assert.rejects(syncVistosBatch(env,{...args,now:'2026-12-13T12:18:00Z'}));
 cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(cp.offset,0);assert.equal(cp.confirmed_through,'2026-12-13T12:00:00');
 assert.equal(cp.generation,2);
 assert.equal((await syncVistosBatch(env,{...args,now:'2026-12-13T12:19:00Z'})).offset,1);
 assert.equal((await syncVistosBatch(env,{...args,now:'2026-12-13T12:20:00Z'})).status,'compared');
 cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(cp.confirmed_through,'2026-12-13T12:18:00');
 assert.equal(db.sqlite.prepare("SELECT count(*) n FROM vistos_source_records").get().n,2);
 assert.equal(db.sqlite.prepare("SELECT count(*) n FROM vistos_sync_checkpoints WHERE mode='delta'").get().n,0);
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM vistos_sync_entity_locks').get().n,0);
 db.sqlite.close();
});
test('recent refresh rejects unverified native filtering and details outside its frozen bounds',async()=>{
 const db=fixtureDb(),contract=structuredClone(mapping);let calls=0;
 Object.assign(contract.entities.ServiceList,{modifiedFilterVerified:false,detailOnImport:true,detailVerified:true,priorityFilterVerified:true,recentRefreshFrom:'2026-12-12T00:00:00'});
 let env=environment(db,contract);
 const args={installation:'test',entity:'ServiceList',mode:'recent_refresh',now:'2026-12-13T12:00:00Z',source:async()=>{calls++;return {rows:[{Id:10}],filtered:1,countEvidence:{filteredReported:true}};},detailSource:async()=>({Id:10,Modified:'2026-12-14T12:00:00'})};
 await assert.rejects(syncVistosBatch(env,args),e=>e.code==='vistos_recent_refresh_unverified');assert.equal(calls,0);
 contract.entities.ServiceList.recentRefreshVerified=true;env=environment(db,contract);
 await assert.rejects(syncVistosBatch(env,args),e=>e.code==='vistos_modified_filter_ignored');
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM vistos_source_records').get().n,0);
 const cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='recent_refresh'").get();
 assert.equal(cp.offset,0);assert.equal(cp.confirmed_through,null);
 db.sqlite.close();
});
test('jobs queue prioritizes due recent changes while preserving priority history, backlog and company gates',async()=>{
 const {db,contract}=queueFixture(0),now='2026-12-13T12:00:00Z';
 Object.assign(contract.entities.ServiceList,{recentRefreshVerified:true,priorityFilterVerified:true,detailOnImport:true,detailVerified:true,priorityWindow:{from:'2026-12-01T00:00:00',to:'2027-01-01T00:00:00'}});
 const collect=async at=>{const calls=[];await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{maxBatches:1,clock:()=>Date.parse(at),deadline:Date.parse(at)+80000,syncBatch:async(_env,args)=>{calls.push(args.mode);return {status:'compared'};}});return calls;};
 assert.deepEqual(await collect(now),['recent_refresh']);
 db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,last_success_at,updated_at) VALUES('recent','test','ServiceList','recent_refresh','compared',?,?)").run(now,now);
 assert.deepEqual(await collect(now),['priority_backfill']);
 db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,window_from,window_to,updated_at) VALUES('priority','test','ServiceList','priority_backfill','compared',?,?,?)").run(contract.entities.ServiceList.priorityWindow.from,contract.entities.ServiceList.priorityWindow.to,now);
 assert.deepEqual(await collect(now),['initial_backfill']);
 assert.deepEqual(await collect('2026-12-13T12:15:00Z'),['recent_refresh']);
 db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET window_to='2026-12-31T00:00:00' WHERE id='priority'").run();
 assert.deepEqual(await collect(now),['priority_backfill']);
 const insert=db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version) VALUES(?,'test','ServiceList',?,'1','{}','fp',?,'test')");
 for(let i=1;i<=80;i++)insert.run(String(i),String(i),now);
 const calls=[];await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{maxBatches:1,clock:()=>Date.parse(now),deadline:Date.parse(now)+80000,syncBatch:async(_env,args)=>{calls.push(args);return {status:'compared'};}});
 assert.equal(calls[0].entity,'ServiceListItem');assert.notEqual(calls[0].mode,'parent:9999');
 db.sqlite.close();
});

test('jobs queue owns a single temporary read session and discards it on normal and stopped runs',async()=>{
 for(const failure of [false,true]){
  const {db,contract}=queueFixture(2);let logins=0,shared;
  const sessions=[];
  const reads=await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db,VISTOS_API_BASE_URL:'https://fixture.invalid',VISTOS_API_USERNAME:'reader'},db,contract,{maxBatches:3,syncBatch:async(env)=>{
   if(shared)assert.equal(env.vistosJobReadSessions,shared);else shared=env.vistosJobReadSessions;
   sessions.push(await getVistosJobReadSession(env,'test',{login:async()=>{logins++;return {cookieHeader:'fixture'};}}));
   if(failure)throw Object.assign(Error('limited'),{code:'vistos_request_budget_exhausted'});
   return {status:'compared'};
  }});
  assert.equal(logins,1);
  assert.equal(reads.length,failure?1:3);
  assert.ok(sessions.every(session=>session===sessions[0]));
  assert.equal(shared.size,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM vistos_sync_entity_locks').get().n,0);
  db.sqlite.close();
 }
});

test('job detail retries one unknown storage read, preserves permanent errors and never replays POST',async()=>{
 for(const scenario of [
  {failures:1,method:'GET',status:200,attempts:2},
  {failures:Infinity,method:'GET',status:503,attempts:2},
  {failures:Infinity,method:'POST',status:503,attempts:1},
  {failures:1,method:'GET',status:503,attempts:1,code:'vistos_archive_cutover_not_verified'}
 ]){
  const db=fixtureDb(),env={...environment(db),AUTH_MODE:'mock'},user={id:'retry-user',role:'management',permissions:[]};
  env.AUTH_USERS_JSON=JSON.stringify([user]);
  db.sqlite.prepare('INSERT INTO vistos_company_access VALUES(?,?,?)').run(user.id,'test','1');
  db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,number,fields_json,fingerprint,received_at,mapping_version) VALUES('parent','test','ServiceList','1','1','JOB','{}','fp','2026-12-13T10:00:00Z','test')").run();
  const cookie=(await createSessionCookie(env,user)).split(';')[0],prepare=db.prepare.bind(db);let attempts=0;
  db.prepare=sql=>{const statement=prepare(sql);if(sql.startsWith('SELECT * FROM vistos_source_records WHERE id=? AND installation=? AND entity=?')){
   const first=statement.first.bind(statement);
   statement.first=async(...args)=>{attempts++;if(attempts<=scenario.failures)throw Object.assign(Error('fixture storage error'),scenario.code?{code:scenario.code,status:503}:{});return first(...args);};
  }return statement;};
  const response=await handleVistosRequest({env,params:{id:'parent'},request:new Request('https://fixture.invalid/api/jobs/parent',{method:scenario.method,headers:{Cookie:cookie},...(scenario.method==='POST'?{body:'{}'}:{})})},scenario.method==='GET'?'job-detail':'job-items-refresh');
  assert.equal(response.status,scenario.status);assert.equal(attempts,scenario.attempts);
  if(scenario.status===200)assert.equal((await response.json()).job.number,'JOB');
  db.sqlite.close();
 }
});
test('a read retry rechecks company scope and cannot disclose data after access is revoked',async()=>{
 const db=fixtureDb(),env={...environment(db),AUTH_MODE:'mock'},user={id:'revoke-user',role:'management',permissions:[]};
 env.AUTH_USERS_JSON=JSON.stringify([user]);
 db.sqlite.prepare('INSERT INTO vistos_company_access VALUES(?,?,?)').run(user.id,'test','1');
 const cookie=(await createSessionCookie(env,user)).split(';')[0],prepare=db.prepare.bind(db);let attempts=0;
 db.prepare=sql=>{const statement=prepare(sql);if(sql.startsWith('SELECT * FROM vistos_source_records WHERE id=? AND installation=? AND entity=?'))statement.first=async()=>{
  attempts++;db.sqlite.prepare('DELETE FROM vistos_company_access WHERE user_id=?').run(user.id);throw Error('fixture transient read');
 };return statement;};
 const response=await handleVistosRequest({env,params:{id:'parent'},request:new Request('https://fixture.invalid/api/jobs/parent',{headers:{Cookie:cookie}})},'job-detail');
 assert.equal(response.status,403);assert.equal(attempts,1);
 assert.equal((await response.json()).code,'vistos_company_scope_required');db.sqlite.close();
});

test('storage diagnostics redact values and remain restricted to fully authorized operators',()=>{
 const operator={role:'admin',permissions:[]};
 const error=Object.assign(Error("D1_ERROR: database is locked, value 'Private Example', https://example.invalid/path?secret=hidden, id 12345678901234567890123456789012"),{cause:Error('SQLITE_BUSY')});
 const diagnostic=storageReadDiagnostic(error,operator);
 assert.equal(diagnostic.name,'Error');assert.ok(diagnostic.message.includes('database is locked'));
 for(const value of ['Private Example','example.invalid','hidden','12345678901234567890123456789012'])assert.ok(!JSON.stringify(diagnostic).includes(value));
 assert.ok(!diagnostic.frames.some(frame=>frame.includes('/')));
 assert.equal(storageReadDiagnostic(error,{role:'driver',permissions:[]}),null);
 const limited={role:'custom',permissions:[{moduleId:'integrations',action:'manage',allowed:true},{moduleId:'jobs',action:'view_finance',allowed:true}]};
 assert.equal(storageReadDiagnostic(error,limited),null);
});

test('planned current jobs retain a window across retries and midnight and advance only after a completed generation',async()=>{
 const db=fixtureDb(),contract=structuredClone(mapping),rules=contract.entities.ServiceList;
 Object.assign(rules,{plannedFilterVerified:true,plannedDateRange:true,plannedField:'DateStart',plannedEndField:'DateEnd',verifiedFields:['DateStart','DateEnd'],detailOnImport:true,detailVerified:true});
 const env=environment(db,contract),filters=[];
 const source=async({offset,filter})=>{filters.push(filter);return {rows:[{Id:10+offset}],filtered:2,countEvidence:{filteredReported:true}};};
 const detailSource=async id=>({Id:Number(id),Number:'planned-'+id,DateStart:'2026-12-13T10:00:00',DateEnd:'2026-12-13T11:00:00',Modified:'2026-11-01T00:00:00'});
 const args={installation:'test',entity:'ServiceList',mode:'current_planned',pageSize:1,source,detailSource,now:'2026-12-13T12:00:00Z'};
 assert.equal((await syncVistosBatch(env,args)).offset,1);
 assert.deepEqual(filters[0],{DateStart_To:'2026-12-14T00:00:00',DateEnd_From:'2026-12-12T00:00:00'});
 await assert.rejects(syncVistosBatch(env,{...args,now:'2026-12-13T23:30:00Z',detailSource:async()=>{throw Object.assign(Error('limited'),{code:'vistos_request_budget_exhausted',status:429});}}),e=>e.code==='vistos_request_budget_exhausted');
 let cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='current_planned'").get();
 assert.equal(cp.offset,1);assert.equal(cp.window_to,'2026-12-14T00:00:00');
 assert.equal((await syncVistosBatch(env,{...args,now:'2026-12-13T23:31:00Z'})).status,'compared');
 assert.deepEqual(filters[2],filters[0]);
 assert.equal((await syncVistosBatch(env,args)).alreadyRead,true);
 assert.equal((await syncVistosBatch(env,{...args,now:'2026-12-14T00:00:00Z'})).offset,1);
 cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='current_planned'").get();
 assert.equal(cp.window_from,'2026-12-13T00:00:00');assert.equal(cp.window_to,'2026-12-15T00:00:00');
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_source_records").get().n,2);
 db.sqlite.close();
});
test('unverified or ignored planning filters cannot commit data or advance checkpoints',async()=>{
 const db=fixtureDb(),contract=structuredClone(mapping);let calls=0;
 Object.assign(contract.entities.ServiceList,{plannedDateRange:true,plannedField:'DateStart',plannedEndField:'DateEnd',verifiedFields:['DateStart','DateEnd'],detailOnImport:true,detailVerified:true});
 let env=environment(db,contract);
 const args={installation:'test',entity:'ServiceList',mode:'current_planned',now:'2026-12-13T12:00:00Z',source:async()=>{calls++;return {rows:[{Id:10}],filtered:1,countEvidence:{filteredReported:true}};},detailSource:async()=>({Id:10,DateStart:'2027-01-01T00:00:00',DateEnd:'2027-01-01T00:00:00'})};
 await assert.rejects(syncVistosBatch(env,args),e=>e.code==='vistos_planning_filter_unverified');assert.equal(calls,0);
 contract.entities.ServiceList.plannedFilterVerified=true;env=environment(db,contract);
 await assert.rejects(syncVistosBatch(env,args),e=>e.code==='vistos_planning_filter_ignored');
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_source_records').get().n,0);
 assert.equal(db.sqlite.prepare("SELECT offset FROM vistos_sync_checkpoints WHERE mode='current_planned'").get().offset,0);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);
 db.sqlite.close();
});
test('queue gives the verified current calendar window precedence over history and returns to history when complete',async()=>{
 const {db,contract}=queueFixture(0),now='2026-12-13T12:00:00Z';
 Object.assign(contract.entities.ServiceList,{plannedFilterVerified:true,plannedDateRange:true,plannedField:'DateStart',plannedEndField:'DateEnd',verifiedFields:['DateStart','DateEnd'],detailOnImport:true,detailVerified:true});
 const collect=async at=>{const calls=[];await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{maxBatches:1,clock:()=>Date.parse(at),deadline:Date.parse(at)+80000,syncBatch:async(_env,args)=>{calls.push(args.mode);return {status:'compared'};}});return calls;};
 assert.deepEqual(await collect(now),['current_planned']);
 db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,window_from,window_to,updated_at) VALUES('planned','test','ServiceList','current_planned','compared','2026-12-12T00:00:00','2026-12-14T00:00:00',?)").run(now);
 assert.deepEqual(await collect(now),['initial_backfill']);
 assert.deepEqual(await collect('2026-12-13T23:30:00Z'),['current_planned']);
 db.sqlite.close();
});

function refreshQueueFixture(count=0){
 const fixture=queueFixture(count);
 Object.assign(fixture.contract.entities.ServiceList,{recentRefreshVerified:true,priorityFilterVerified:true,detailOnImport:true,detailVerified:true,
  priorityWindow:{from:'2026-12-01T00:00:00',to:'2027-01-01T00:00:00'}});
 fixture.db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,window_from,window_to,updated_at) VALUES('refresh-priority','test','ServiceList','priority_backfill','compared',?,?,'2026-12-16T10:00:00Z')")
  .run(fixture.contract.entities.ServiceList.priorityWindow.from,fixture.contract.entities.ServiceList.priorityWindow.to);
 return fixture;
}

test('repeated partial recent refresh leaves spare capacity for real history checkpoints without duplicate identities',async()=>{
 const {db,contract}=refreshQueueFixture(),at='2026-12-16T10:00:00Z';
 // This fixture isolates header scheduling; parent scheduling is covered below.
 delete contract.entities.ServiceListItem;
 const env=environment(db,contract),offsets=[],modes=[];
 const source=async({offset,length})=>{offsets.push(offset);return {rows:Array.from({length:Math.min(length,6-offset)},(_,i)=>({Id:offset+i+1})),filtered:6,countEvidence:{filteredReported:true}};};
 const detailSource=async id=>({Id:Number(id),Number:'history-'+id});
 for(let tick=0;tick<4;tick++){
  const clock=Date.parse(at)+tick*60000;
  const reads=await runJobsReadQueue(env,db,contract,{clock:()=>clock,deadline:clock+80000,syncBatch:async(readEnv,args)=>{
   modes.push(args.mode);
   if(args.mode==='recent_refresh')return {status:'partial',offset:20,code:tick===1?'vistos_page_count_changed':undefined};
   return syncVistosBatch(readEnv,{...args,pageSize:2,source,detailSource,now:new Date(clock).toISOString()});
  }});
  assert.equal(reads[0].name,'ServiceList:recent_refresh');
  const cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='initial_backfill'").get();
  assert.equal(cp.offset,Math.min(6,(tick+1)*2));
  assert.equal(cp.generation,1);
 }
 assert.deepEqual(modes,['recent_refresh','initial_backfill','recent_refresh','initial_backfill','recent_refresh','initial_backfill','recent_refresh']);
 assert.deepEqual(offsets,[0,2,1,4,3],'resumed pages still validate the preceding ID');
 const cp=db.sqlite.prepare("SELECT * FROM vistos_sync_checkpoints WHERE mode='initial_backfill'").get();
 assert.equal(cp.status,'compared');assert.equal(cp.expected_count,6);
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_sync_seen WHERE checkpoint_id=? AND generation=?").get(cp.id,cp.generation).n,6);
 assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM vistos_source_records WHERE company_id='1'").get().n,6);
 assert.equal(db.sqlite.prepare("SELECT COUNT(DISTINCT source_id) n FROM vistos_source_records WHERE company_id='1'").get().n,6);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);
 db.sqlite.close();
});

test('deferred history follows pending parents, shares their lease and excludes foreign companies',async()=>{
 const {db,contract}=refreshQueueFixture(2),clock=Date.parse('2026-12-16T10:00:00Z'),calls=[],sessions=[];
 const env={DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db};
 const reads=await runJobsReadQueue(env,db,contract,{maxBatches:4,clock:()=>clock,deadline:clock+80000,syncBatch:async(readEnv,args)=>{
  calls.push(args.mode);sessions.push(readEnv.vistosJobReadSessions);
  assert.deepEqual(await runJobsReadQueue(env,db,contract,{clock:()=>clock,deadline:clock+80000}),[],'installation lease covers the deferred page too');
  return {status:'partial'};
 }});
 assert.deepEqual(calls,['recent_refresh','parent:2','parent:1','initial_backfill']);
 assert.equal(reads.length,4);assert.ok(sessions.every(session=>session===sessions[0]));
 assert.equal(sessions[0].size,0);
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);
 db.sqlite.close();
});

test('deferred headers preserve current planning and priority precedence ahead of history',async()=>{
 const {db,contract}=refreshQueueFixture(),clock=Date.parse('2026-12-16T10:00:00Z');
 Object.assign(contract.entities.ServiceList,{plannedFilterVerified:true,plannedDateRange:true,plannedField:'DateStart',plannedEndField:'DateEnd',verifiedFields:['DateStart','DateEnd']});
 const collect=async()=>{const calls=[];await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{clock:()=>clock,deadline:clock+80000,syncBatch:async(_env,args)=>{calls.push(args.mode);return {status:'partial'};}});return calls;};
 assert.deepEqual(await collect(),['recent_refresh','current_planned']);
 db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,window_from,window_to,updated_at) VALUES('refresh-planned','test','ServiceList','current_planned','compared','2026-12-15T00:00:00','2026-12-17T00:00:00','2026-12-16T10:00:00Z')").run();
 db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET window_to='2026-12-31T00:00:00' WHERE id='refresh-priority'").run();
 assert.deepEqual(await collect(),['recent_refresh','priority_backfill']);
 db.sqlite.prepare("UPDATE vistos_sync_checkpoints SET window_to='2027-01-01T00:00:00' WHERE id='refresh-priority'").run();
 assert.deepEqual(await collect(),['recent_refresh','initial_backfill']);
 db.sqlite.close();
});

test('a stopped header or parent cannot fall through to deferred history',async()=>{
 for(const phase of ['header','parent'])for(const result of [
  ...['vistos_request_budget_exhausted','writer_deadline_exceeded','vistos_target_capacity_exceeded','d1_bulk_capacity_blocked'].map(code=>({status:'blocked',code})),
  {status:'partial',joined:true}
 ]){
  const {db,contract}=refreshQueueFixture(1),clock=Date.parse('2026-12-16T10:00:00Z'),calls=[];
  await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{clock:()=>clock,deadline:clock+80000,syncBatch:async(_env,args)=>{
   calls.push(args.mode);return (phase==='header'||args.entity==='ServiceListItem')?result:{status:'partial'};
  }});
  assert.deepEqual(calls,phase==='header'?['recent_refresh']:['recent_refresh','parent:1']);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);db.sqlite.close();
 }
});

test('deferred history keeps the run deadline, batch ceiling and fresh scoped backlog gate',async()=>{
 for(const scenario of ['one-batch','deadline','full-batches','backlog-79','backlog-80','capacity']){
  const {db,contract}=refreshQueueFixture(scenario==='full-batches'?20:0),calls=[];
  let clock=Date.parse('2026-12-16T10:00:00Z');const deadline=clock+80000;
  const env={DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db,...(scenario==='capacity'?{D1_CAPACITY_BLOCK_BULK_WRITES:'true'}:{})};
  const add=db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version) VALUES(?,'test','ServiceList',?,'1','{}','new-fp','2026-12-16T10:00:00Z','test')");
  const reads=await runJobsReadQueue(env,db,contract,{maxBatches:scenario==='one-batch'?1:100,clock:()=>clock,deadline,syncBatch:async(_env,args)=>{
   calls.push(args.mode);
   if(args.mode==='recent_refresh'){
    if(scenario==='deadline')clock+=75000;
    if(scenario.startsWith('backlog-'))for(let i=1;i<=Number(scenario.slice(8));i++)add.run('arrived-'+i,String(i));
   }
   return {status:'partial'};
  }});
  assert.ok(calls.length<=12);
  if(scenario==='capacity'){assert.equal(calls.length,0);assert.equal(reads[0].code,'d1_bulk_capacity_blocked');}
  else if(['one-batch','deadline'].includes(scenario))assert.deepEqual(calls,['recent_refresh']);
  else if(scenario==='full-batches')assert.equal(calls.length,12);
  else {
   // Leave no parent slots by making parent reads clear the pending rows in a
   // separate fixture below; here a large queue must consume the run first.
   assert.ok(!calls.includes('initial_backfill'));assert.equal(calls.length,12);
  }
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM vistos_sync_entity_locks').get().n,0);db.sqlite.close();
 }
 // Parents can finish and then new headers arrive concurrently. The final gate
 // must inspect current scoped metadata, including fingerprints, not its first count.
 for(const count of [79,80]){
  const {db,contract}=refreshQueueFixture(1),clock=Date.parse('2026-12-16T10:00:00Z'),calls=[];
  const add=db.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version) VALUES(?,'test','ServiceList',?,'1','{}','fp','2026-12-16T10:00:00Z','test')");
  await runJobsReadQueue({DB_CORE:db,DB_ARCHIVE:db,DB_AUDIT:db},db,contract,{clock:()=>clock,deadline:clock+80000,syncBatch:async(_env,args)=>{
   calls.push(args.mode);
   if(args.entity==='ServiceListItem'){
    db.sqlite.prepare("INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,status,comparison_json,last_success_at,updated_at) VALUES('finished-parent','test','ServiceListItem','parent:1','compared','{\"parentFingerprint\":\"fp1\"}','2026-12-16T10:00:00Z','2026-12-16T10:00:00Z')").run();
    for(let i=2;i<=count+1;i++)add.run('new-'+i,String(i));
   }
   return {status:'compared'};
  }});
  assert.deepEqual(calls,count===79?['recent_refresh','parent:1','initial_backfill']:['recent_refresh','parent:1']);
  db.sqlite.close();
 }
});
