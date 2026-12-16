import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { before, after } from 'node:test';
import {
  closeFuelIdentityAssignment, loadFuelIdentityAssignments, loadFuelIdentityCandidates, loadFuelIdentityProposals,
  normalizeFuelIdentityAssignment, normalizeOrwiiPerson, orwiiFuelIdentityInput,
  previewFuelIdentityAssignment, resolveFuelIdentityAt, revokeFuelIdentityAssignment,
  saveFuelIdentityAssignment
} from '../functions/_lib/fleet-fuel-identities.js';
import { normalizeOrwiiFuelTransaction, reconcileStoredOrwiiFuelTransactions, runOrwiiFuelSyncAutomation } from '../functions/_lib/orwii-fuel-store.js';
import { loadFleetVehiclesFromAliases } from '../functions/_lib/fleet-vehicle-aliases.js';

const sourceFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = async (url, init = {}) => {
    assert.equal(new URL(String(url)).origin, 'https://synthetic-vistos.invalid', 'identity tests must not contact a real source');
    const body = JSON.parse(init.body);
    if (body.LoginParam) return Response.json({ status: 'OK' }, { headers: { 'Set-Cookie': 'VistosAccessToken=synthetic-only; Path=/; Secure' } });
    assert.ok(body.GetPageParam, 'minimal identity directory only uses Login and GetPage');
    const page = body.GetPageParam;
    assert.equal(page.EntityName, 'Vehicle');
    assert.equal(page.Filter, undefined, 'historical vehicles must not be excluded');
    assert.deepEqual(page.SortOrder, [{ ColumnName: 'Id', Direction: 'asc' }]);
    const vehicles = [
      { Id: '1', Name: 'Synthetic vehicle', RegistrationPlate: '1ZZ 0001', IsActive: true, Archived: false },
      { Id: '2', Name: 'Synthetic retired vehicle', RegistrationPlate: '2ZZ 0002', IsActive: false, Archived: true },
      { Id: '3', Name: 'Synthetic machine', RegistrationPlate: '', IsActive: true, Archived: false }
    ];
    return Response.json({ status: 'OK', data: { recordsTotal: vehicles.length, recordsFiltered: vehicles.length, data: vehicles.slice(page.Start, page.Start + page.Length) } });
  };
});
after(() => { globalThis.fetch = sourceFetch; });

class Statement {
  constructor(db, sql, values = []) { this.db = db; this.sql = sql; this.values = values; }
  bind(...values) { return new Statement(this.db, this.sql, values); }
  async all() { const results = this.db.sqlite.prepare(this.sql).all(...this.values); this.db.afterRead?.(this.sql); return { success: true, results }; }
  async first() { return this.db.sqlite.prepare(this.sql).get(...this.values) || null; }
  async run() { return { success: true, meta: this.db.sqlite.prepare(this.sql).run(...this.values) }; }
}
class D1 {
  constructor() { this.sqlite = new DatabaseSync(':memory:'); this.sqlite.exec('PRAGMA foreign_keys=ON'); }
  prepare(sql) { return new Statement(this, sql); }
  async batch(statements) {
    const mutates = statements.some(statement => !/^\s*SELECT\b/i.test(statement.sql));
    if (mutates) { this.beforeBatch?.(); this.beforeBatch = null; }
    this.sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await (/^\s*SELECT\b/i.test(statement.sql) ? statement.all() : statement.run()));
      this.sqlite.exec('COMMIT');
      if (mutates && this.loseReply) { this.loseReply = false; throw new Error('test-only lost commit reply'); }
      return results;
    } catch (error) {
      if (this.sqlite.isTransaction) this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}
const actor = { id: 'synthetic-reviewer', role: 'admin', active: true };
const schema = readFileSync(new URL('../migrations/modular/core/0012_fleet_fuel_identity_assignments.sql', import.meta.url), 'utf8');
const transactionSchema = readFileSync(new URL('../migrations/0033_create_orwii_fuel_sync.sql', import.meta.url), 'utf8');
function fixture() {
  const core = new D1(), archive = new D1();
  core.sqlite.exec(schema);
  core.sqlite.exec(`CREATE TABLE employee_cards(id TEXT PRIMARY KEY,first_name TEXT,last_name TEXT,employment_status TEXT,start_date TEXT,source_system TEXT);
    INSERT INTO employee_cards VALUES('person-1','Synthetic','Active','active','2020-01-01','hr');
    INSERT INTO employee_cards VALUES('person-old','Synthetic','Former','inactive','2010-01-01','hr');`);
  archive.sqlite.exec(transactionSchema);
  archive.sqlite.exec(readFileSync(new URL('../migrations/modular/archive/20261215_orwii_read_revision.sql', import.meta.url), 'utf8'));
  const insert = archive.sqlite.prepare(`INSERT INTO fleet_orwii_fuel_transactions(external_id,occurred_at,fuel_type,liters,license_plate,orwii_vehicle_id,fuel_chip_id,matched_vehicle_id,match_status,match_method,source_payload_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const [id, at, liters, chip, plate, person] of [
    ['tx-1','2026-07-14T08:00:00.000Z',40,'00-AA','1ZZ 0001','001'],
    ['tx-2','2026-07-15T08:00:00.000Z',20,'00-AA','1ZZ 0001','001'],
    ['tx-other','2026-07-15T09:00:00.000Z',10,'00-BB','2ZZ 0002','002']
  ]) insert.run(id,at,'Nafta',liters,plate,'orwii-'+id,chip,null,'unmatched',null,JSON.stringify({driver:{id:person,name:'Synthetic Driver'},driverIdentifierValue:'000123'}),'2026-07-16T00:00:00.000Z');
  const env = { DB_CORE: core, DB_ARCHIVE: archive, ORWII_IDENTITY_ACCOUNT_ID: 'orwii-synthetic-account', CCS_ACCOUNT_ID: 'D000001', APP_ENV: 'test',
    VISTOS_API_BASE_URL: 'https://synthetic-vistos.invalid', VISTOS_API_USERNAME: 'synthetic-only', VISTOS_API_PASSWORD: 'synthetic-only' };
  return { core, archive, env };
}
function assignment(changes = {}) {
  return { source: 'orwii', accountId: 'orwii-synthetic-account', system: 'orwii_fuel_chip', externalKey: '00-AA', targetType: 'vehicle', targetId: 'vistos-1', validFrom: '2026-07-01T00:00:00Z', validTo: null, evidenceId: 'synthetic-document-01', ...changes };
}
async function confirm(env, input, requestId = crypto.randomUUID()) {
  const preview = await previewFuelIdentityAssignment(env, actor, input);
  const request = { ...input, requestId, previewToken: preview.previewToken, expectedScopeVersion: preview.scopeVersion };
  return { preview, request, saved: await saveFuelIdentityAssignment(env, actor, request) };
}
function evidence(changes = {}) {
  return { ...normalizeFuelIdentityAssignment(assignment()), id: 'assignment-1', confirmedByUserId: actor.id, confirmedAt: '2026-07-20T00:00:00.000Z', status: 'confirmed', ...changes };
}

test('source person identifiers survive normalization, independently of vehicles or accounts', () => {
  const person = normalizeOrwiiPerson({ driver: { id: '000000010', name: 'Synthetic Driver' }, driverIdentifierValue: '00001234000000000001' });
  assert.equal(person.personExternalId, '000000010');
  assert.equal(person.personChipId, '00001234000000000001');
  assert.equal(person.personIdentityConfirmed, false);
  const normalized = normalizeOrwiiFuelTransaction({ id: 'source-1', from: Date.parse('2026-07-14T08:00:00Z'), volumeInLitres: 5, driver: { id: '001', name: 'Synthetic Driver' }, driverIdentifierValue: '0000123' });
  assert.equal(normalized.personExternalId, '001');
  assert.equal(normalized.personChipId, '0000123');
  assert.equal(normalized.vehicleExternalId, '');
  assert.equal(normalizeOrwiiPerson({ driver: { id: 9007199254740992 } }).personExternalId, '', 'unsafe numeric identifiers cannot be used for a match');
});

test('time and account scope are required, plate/name are never automatic evidence', () => {
  const input = { source: 'orwii', accountId: 'orwii-synthetic-account', occurredAt: '2026-07-14T08:00:00.000Z', signals: [{system:'orwii_fuel_chip',value:'00-AA'}] };
  assert.equal(resolveFuelIdentityAt([evidence()], input).vehicle.targetId, 'vistos-1', 'Vistos-only target does not need GPS');
  assert.equal(resolveFuelIdentityAt([evidence({confirmedByUserId:''})], input).vehicle.status, 'unmatched');
  assert.equal(resolveFuelIdentityAt([evidence()], {...input,accountId:'different-customer'}).vehicle.status, 'unmatched');
  assert.equal(resolveFuelIdentityAt([evidence()], {...input,occurredAt:'2026-07-14T08:00:00'}).vehicle.status, 'unmatched');
  assert.equal(resolveFuelIdentityAt([evidence()], {...input,signals:[{system:'license_plate',value:'1ZZ0001'},{system:'name',value:'Synthetic Driver'}]}).vehicle.status, 'unmatched');
});

test('vehicle and person decisions are independent and conflicting strong vehicle signals block matching', () => {
  const normalized = normalizeOrwiiFuelTransaction({id:'s',timestamp:'2026-07-14T08:00:00.000Z',vehicleIdentifierValue:'00-AA',vehicle:{id:'vehicle-source'},driver:{id:'001',name:'Synthetic Driver'}});
  const input = orwiiFuelIdentityInput(normalized,'orwii-synthetic-account');
  const person = evidence({id:'person-link',system:'orwii_driver_id',externalKey:'001',targetType:'person',targetId:'person-old'});
  const conflicting = evidence({id:'vehicle-link',system:'orwii_vehicle_id',externalKey:'vehicle-source',targetId:'vistos-2'});
  const result = resolveFuelIdentityAt([evidence(), person, conflicting],input);
  assert.equal(result.vehicle.status,'ambiguous');
  assert.deepEqual(result.vehicle.candidateTargetIds,['vistos-1','vistos-2']);
  assert.equal(result.person.targetId,'person-old');
  const personOnly = resolveFuelIdentityAt([person],input);
  assert.equal(personOnly.vehicle.status,'unmatched');
  assert.equal(personOnly.person.targetId,'person-old');
});

test('chip transfer uses half-open intervals, and a day crossing a transfer stays ambiguous', () => {
  const cut = '2026-07-15T10:00:00.000Z';
  const links = [evidence({validTo:cut}),evidence({id:'assignment-2',targetId:'vistos-2',validFrom:cut})];
  const base = {source:'orwii',accountId:'orwii-synthetic-account',signals:[{system:'orwii_fuel_chip',value:'00-AA'}]};
  assert.equal(resolveFuelIdentityAt(links,{...base,occurredAt:'2026-07-15T09:59:59.999Z'}).vehicle.targetId,'vistos-1');
  assert.equal(resolveFuelIdentityAt(links,{...base,occurredAt:cut}).vehicle.targetId,'vistos-2');
  const day = {...base,timePrecision:'day',intervalFrom:'2026-07-14T22:00:00.000Z',intervalTo:'2026-07-15T22:00:00.000Z'};
  assert.equal(resolveFuelIdentityAt(links,day).vehicle.status,'ambiguous');
  assert.equal(resolveFuelIdentityAt([links[0]],day).vehicle.status,'unmatched');
});

test('CCS card preserves all 19 digits and never identifies a person', () => {
  const card = normalizeFuelIdentityAssignment(assignment({source:'ccs',accountId:'D000001',system:'ccs_card',externalKey:'0000000000000000123'}));
  assert.equal(card.externalKey,'0000000000000000123');
  assert.throws(()=>normalizeFuelIdentityAssignment({...card,targetType:'person'}),error=>error.code==='fuel_identity_invalid_input');
  const resolved = resolveFuelIdentityAt([evidence(card)],{source:'ccs',accountId:'D000001',occurredAt:'2026-07-14T08:00:00.000Z',signals:[{system:'ccs_card',value:card.externalKey}]});
  assert.equal(resolved.vehicle.targetId,'vistos-1');
  assert.equal(resolved.person.status,'unmatched');
});

test('invalid rolled-over dates and missing evidence cannot create historical links', () => {
  for (const validFrom of ['2026-02-31T00:00:00Z','2026-07-01','2026-07-01T24:00:00Z','2026-07-01T00:00:00+15:00']) assert.throws(()=>normalizeFuelIdentityAssignment(assignment({validFrom})));
  assert.throws(()=>normalizeFuelIdentityAssignment(assignment({evidenceId:'x'})));
  assert.throws(()=>normalizeFuelIdentityAssignment(assignment({validTo:'2026-07-01T00:00:00Z'})));
});

test('main directories include Vistos vehicles without TCars, machines without plates, and former employees', async () => {
  const {env} = fixture();
  const options = await loadFuelIdentityCandidates(env,actor);
  assert.equal(options.vehiclesReady,true);
  assert.equal(options.vehicles.find(v=>v.id==='vistos-1').hasTcars,null,'GPS is not fetched and is not required');
  assert.equal(options.vehicles.find(v=>v.id==='vistos-2').status,'retired');
  assert.equal(options.vehicles.find(v=>v.id==='vistos-3').plate,'');
  assert.equal(options.vehicleDirectory.complete,true);
  assert.equal(options.vehicleDirectory.includesInactive,true);
  assert.equal(options.vehicleDirectory.reportedCount,3);
  assert.ok(options.persons.some(p=>p.id==='person-old'&&p.status==='inactive'));
  assert.ok(!options.persons.some(p=>p.id==='ignored-login'));
});

test('an incomplete vehicle directory is explicit and does not disable independent personal decisions', async () => {
  const {env} = fixture(), originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    if (body.GetPageParam) return Response.json({status:'OK',data:{data:[{Id:'1',Name:'Incomplete synthetic vehicle'}]}});
    return originalFetch(url,init);
  };
  try {
    const options = await loadFuelIdentityCandidates(env,actor);
    assert.equal(options.vehiclesReady,false);
    assert.equal(options.vehicleDirectory.complete,false);
    assert.equal(options.vehicleDirectory.reason,'vistos_vehicle_directory_count_missing');
    assert.deepEqual(options.vehicles,[]);
    assert.equal(options.personsReady,true);
    assert.ok(options.persons.some(person=>person.id==='person-old'));
    const proposals = await loadFuelIdentityProposals(env,actor);
    assert.ok(proposals.rows.filter(row=>row.targetType==='vehicle').every(row=>row.canCreateAssignment===false));
    assert.ok(proposals.rows.some(row=>row.targetType==='person'&&row.canCreateAssignment===true));
    await assert.rejects(()=>previewFuelIdentityAssignment(env,actor,assignment()),error=>error.code==='fuel_identity_target_not_found');
    const person = await confirm(env,assignment({system:'orwii_driver_id',externalKey:'001',targetType:'person',targetId:'person-old'}));
    assert.equal(person.saved.saved,true);
  } finally { globalThis.fetch=originalFetch; }
});

test('preview, save, readback and replay leave every source row and total unchanged', async () => {
  const {env,core,archive} = fixture();
  const before = archive.sqlite.prepare('SELECT * FROM fleet_orwii_fuel_transactions ORDER BY external_id').all();
  const result = await confirm(env,assignment(),'synthetic-request-1');
  assert.equal(result.preview.affected.count,2);
  assert.equal(result.preview.affected.products[0].quantity,60);
  assert.equal(result.preview.sourceRowsWillBeWritten,0);
  assert.equal(result.saved.saved,true);
  assert.equal(result.saved.replayed,false);
  const replay = await saveFuelIdentityAssignment(env,actor,result.request);
  assert.equal(replay.replayed,true);
  assert.equal(replay.assignment.id,result.saved.assignment.id);
  assert.equal(core.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_fuel_identity_events').get().n,1);
  assert.deepEqual(archive.sqlite.prepare('SELECT * FROM fleet_orwii_fuel_transactions ORDER BY external_id').all(),before);
  const loaded = await loadFuelIdentityAssignments(env,{source:'orwii',accountId:'orwii-synthetic-account'});
  assert.equal(loaded.scopeVersion,1);
  assert.equal(loaded.assignments[0].targetId,'vistos-1');
  await assert.rejects(()=>saveFuelIdentityAssignment(env,actor,{...result.request,targetId:'vistos-2'}),error=>error.code==='fuel_identity_request_conflict');
});

test('overlap fails before save and also at the SQL boundary; adjacent transfer preserves earlier history', async () => {
  const {env,core} = fixture();
  const original = await confirm(env,assignment());
  const conflicting = assignment({targetId:'vistos-2',validFrom:'2026-07-15T00:00:00Z'});
  const preview = await previewFuelIdentityAssignment(env,actor,conflicting);
  assert.equal(preview.canConfirm,false);
  assert.equal(preview.overlaps.length,1);
  await assert.rejects(()=>saveFuelIdentityAssignment(env,actor,{...conflicting,requestId:crypto.randomUUID(),expectedScopeVersion:preview.scopeVersion,previewToken:preview.previewToken}),error=>error.code==='fuel_identity_overlap');
  assert.throws(()=>core.sqlite.prepare(`INSERT INTO fleet_fuel_identity_assignments SELECT 'direct-overlap',source,account_id,external_system,external_key,target_type,'vistos-2',valid_from,valid_to,evidence_id,confirmed_by_user_id,confirmed_at,updated_by_user_id,updated_at,status,version FROM fleet_fuel_identity_assignments WHERE id=?`).run(original.saved.assignment.id),/fuel_identity_assignment_overlap/);
  const closeInput = {action:'close',id:original.saved.assignment.id,expectedVersion:1,validTo:'2026-07-15T00:00:00Z',evidenceId:'synthetic-transfer-proof'};
  const closePreview = await previewFuelIdentityAssignment(env,actor,closeInput);
  assert.equal(closePreview.affected.count,1);
  const closed = await closeFuelIdentityAssignment(env,actor,{...closeInput,requestId:crypto.randomUUID(),expectedScopeVersion:closePreview.scopeVersion,previewToken:closePreview.previewToken});
  assert.equal(closed.assignment.version,2);
  await confirm(env,conflicting);
  const loaded = await loadFuelIdentityAssignments(env,{source:'orwii',accountId:'orwii-synthetic-account'});
  const base = {source:'orwii',accountId:'orwii-synthetic-account',signals:[{system:'orwii_fuel_chip',value:'00-AA'}]};
  assert.equal(resolveFuelIdentityAt(loaded.assignments,{...base,occurredAt:'2026-07-14T08:00:00.000Z'}).vehicle.targetId,'vistos-1');
  assert.equal(resolveFuelIdentityAt(loaded.assignments,{...base,occurredAt:'2026-07-15T08:00:00.000Z'}).vehicle.targetId,'vistos-2');
});

test('changed source and stale scope require a new preview; a database race rolls back the complete decision', async () => {
  const {env,archive,core} = fixture();
  const input = assignment(), preview = await previewFuelIdentityAssignment(env,actor,input);
  const request = {...input,requestId:crypto.randomUUID(),previewToken:preview.previewToken,expectedScopeVersion:preview.scopeVersion};
  archive.sqlite.exec("UPDATE fleet_orwii_fuel_transactions SET liters=41 WHERE external_id='tx-1'");
  await assert.rejects(()=>saveFuelIdentityAssignment(env,actor,request),error=>error.code==='fuel_identity_preview_changed');
  const fresh = await previewFuelIdentityAssignment(env,actor,input);
  core.beforeBatch = ()=>core.sqlite.exec("INSERT INTO fleet_fuel_identity_scopes VALUES('orwii','orwii-synthetic-account',1)");
  await assert.rejects(()=>saveFuelIdentityAssignment(env,actor,{...request,previewToken:fresh.previewToken}),error=>error.code==='fuel_identity_scope_changed');
  assert.equal(core.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_fuel_identity_assignments').get().n,0);
  assert.equal(core.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_fuel_identity_events').get().n,0);
  assert.equal(core.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_fuel_identity_fence_checks').get().n,0);
});

test('preview blocks a new chip decision conflicting with a documented second source identifier', async () => {
  const {env,core} = fixture();
  await confirm(env,assignment({system:'orwii_vehicle_id',externalKey:'orwii-tx-1',targetId:'vistos-2'}));
  const input = assignment(), preview = await previewFuelIdentityAssignment(env,actor,input);
  assert.equal(preview.overlaps.length,0,'different source identifiers are not interval overlaps');
  assert.equal(preview.affected.count,2);
  assert.equal(preview.affected.conflictedCount,1);
  assert.equal(preview.canConfirm,false);
  assert.deepEqual(preview.conflicts[0],{id:'tx-1',targetType:'vehicle',candidateTargetIds:['vistos-1','vistos-2'],reasons:['conflicting_identity_assignments']});
  await assert.rejects(()=>saveFuelIdentityAssignment(env,actor,{...input,requestId:crypto.randomUUID(),expectedScopeVersion:preview.scopeVersion,previewToken:preview.previewToken}),error=>error.code==='fuel_identity_conflicting_signals');
  assert.equal(core.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_fuel_identity_assignments').get().n,1);
  const sameTarget = await previewFuelIdentityAssignment(env,actor,assignment({targetId:'vistos-2'}));
  assert.equal(sameTarget.canConfirm,true,'agreeing independent evidence is permitted');
});

test('preview scans beyond 500 source rows and rejects a changing ORWII revision', async () => {
  const {env,archive} = fixture();
  const insert = archive.sqlite.prepare("INSERT INTO fleet_orwii_fuel_transactions(external_id,occurred_at,liters,fuel_type,fuel_chip_id) VALUES(?,'2026-07-14T08:00:00.000Z',1,'Nafta','BULK-CHIP')");
  for(let i=0;i<501;i++)insert.run('synthetic-preview-'+String(i).padStart(4,'0'));
  const preview = await previewFuelIdentityAssignment(env,actor,assignment({externalKey:'BULK-CHIP'}));
  assert.equal(preview.affected.count,501);
  assert.equal(preview.affected.products[0].quantity,501);
  archive.afterRead = sql => {
    if(!sql.includes('FROM fleet_orwii_fuel_transactions'))return;
    archive.afterRead=null;
    archive.sqlite.exec("UPDATE fleet_orwii_fuel_transactions SET liters=42 WHERE external_id='tx-1'");
  };
  await assert.rejects(()=>previewFuelIdentityAssignment(env,actor,assignment()),error=>error.code==='fuel_identity_source_changed');
});

test('CCS preview uses minimal source fields, preserves unknown units and does not infer a person', async () => {
  const {env,archive} = fixture();
  archive.sqlite.exec('CREATE TABLE ccs_observations(id TEXT PRIMARY KEY,account TEXT,day TEXT,card TEXT,product TEXT,vehicle_id TEXT,updated_at TEXT,state TEXT,payload_json TEXT)');
  const insert = archive.sqlite.prepare("INSERT INTO ccs_observations VALUES(?,'D000001','2026-07-14','0000000000000000123','Synthetic product',NULL,'2026-07-20T00:00:00Z','unmatched',?)");
  insert.run('known',JSON.stringify({time:{utc:'2026-07-14T08:00:00.000Z',from:'2026-07-14T08:00:00.000Z',to:'2026-07-14T08:01:00.000Z',timezoneVerified:true,precision:'minute'},unit:'l',quantityMicros:25500000,raw:{description:'synthetic source '.repeat(40000)}}));
  insert.run('unknown',JSON.stringify({time:{timezoneVerified:false},unit:null,quantityMicros:null,raw:{description:'unit not evidenced'}}));
  insert.run('outside',JSON.stringify({time:{from:'2026-08-02T00:00:00.000Z',to:'2026-08-03T00:00:00.000Z',timezoneVerified:true,precision:'day'},unit:'l',quantityMicros:5000000}));
  const queries=[];archive.afterRead=sql=>queries.push(sql);
  const preview=await previewFuelIdentityAssignment(env,actor,assignment({source:'ccs',accountId:'D000001',system:'ccs_card',externalKey:'0000000000000000123',validTo:'2026-08-01T00:00:00Z'}));
  assert.equal(preview.affected.count,2);
  assert.equal(preview.affected.products.find(item=>item.unit==='l').quantity,25.5);
  assert.equal(preview.affected.products.find(item=>item.unit==='unverified').count,1);
  assert.equal(preview.canConfirm,true);
  assert.equal(preview.sourceRowsWillBeWritten,0);
  assert.ok(queries.some(sql=>sql.includes('AS source_time_json')));
  assert.equal(JSON.stringify(preview).includes('synthetic source'),false);
});

test('a lost commit reply is recovered through the exact idempotent audit receipt', async () => {
  const {env,core} = fixture();
  const input = assignment(), preview = await previewFuelIdentityAssignment(env,actor,input);
  core.loseReply = true;
  const saved = await saveFuelIdentityAssignment(env,actor,{...input,requestId:crypto.randomUUID(),previewToken:preview.previewToken,expectedScopeVersion:preview.scopeVersion});
  assert.equal(saved.saved,true);
  assert.equal(saved.replayed,true);
  assert.equal(core.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_fuel_identity_assignments').get().n,1);
});

test('revocation keeps the original evidence, author and audited result and needs a fresh target decision', async () => {
  const {env,core} = fixture();
  const created = await confirm(env,assignment());
  const input = {action:'revoke',id:created.saved.assignment.id,expectedVersion:1,evidenceId:'synthetic-correction-proof'};
  const preview = await previewFuelIdentityAssignment(env,actor,input);
  const revoked = await revokeFuelIdentityAssignment(env,actor,{...input,requestId:crypto.randomUUID(),previewToken:preview.previewToken,expectedScopeVersion:preview.scopeVersion});
  assert.equal(revoked.assignment.status,'revoked');
  assert.equal(revoked.assignment.evidenceId,'synthetic-document-01');
  assert.throws(()=>core.sqlite.prepare("UPDATE fleet_fuel_identity_assignments SET target_id='vistos-2',version=version+1 WHERE id=?").run(created.saved.assignment.id),/fuel_identity_decision_immutable/);
  assert.throws(()=>core.sqlite.prepare('DELETE FROM fleet_fuel_identity_assignments WHERE id=?').run(created.saved.assignment.id),/fuel_identity_history_required/);
  assert.equal(core.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_fuel_identity_events').get().n,2);
  await confirm(env,assignment({targetId:'vistos-2'}));
});

test('missing configuration/schema and unauthorized roles do not become false successful matching', async () => {
  const {env} = fixture();
  assert.equal((await loadFuelIdentityAssignments({...env,ORWII_IDENTITY_ACCOUNT_ID:''},{source:'orwii',accountId:'x'})).available,false);
  assert.equal((await loadFuelIdentityAssignments({...env,DB_CORE:new D1()},{source:'orwii',accountId:'orwii-synthetic-account'})).reason,'fuel_identity_schema_missing');
  await assert.rejects(()=>previewFuelIdentityAssignment(env,{id:'ordinary-driver',role:'ridic',active:true},assignment()),error=>error.code==='fuel_identity_forbidden');
  await assert.rejects(()=>previewFuelIdentityAssignment(env,actor,assignment({accountId:'different-account'})),error=>error.code==='fuel_identity_scope_mismatch');
  await assert.rejects(()=>previewFuelIdentityAssignment(env,actor,assignment({targetId:'invented-vehicle'})),error=>error.code==='fuel_identity_target_not_found');
});

test('assignment rows and revision are read in one first-primary batch', async () => {
  const {env,core} = fixture();
  await confirm(env,assignment());
  const modes = [], batches = [], original = core.batch.bind(core);
  core.withSession = mode => { modes.push(mode); return core; };
  core.batch = statements => { batches.push(statements.map(statement=>statement.sql)); return original(statements); };
  const result = await loadFuelIdentityAssignments(env,{source:'orwii',accountId:'orwii-synthetic-account'});
  assert.deepEqual(modes,['first-primary']);
  assert.equal(batches.length,1);
  assert.equal(batches[0].length,2);
  assert.equal(result.assignments.length,1);
  assert.equal(result.scopeVersion,1);
});

test('review queue groups source identities, proposes Vistos-only vehicles and exact employee names without confirming them', async () => {
  const {env,core,archive} = fixture();
  archive.sqlite.exec("UPDATE fleet_orwii_fuel_transactions SET orwii_vehicle_id='source-vehicle-1' WHERE external_id IN ('tx-1','tx-2'); UPDATE fleet_orwii_fuel_transactions SET matched_vehicle_id='tcars-legacy',match_status='matched' WHERE external_id='tx-1'; UPDATE fleet_orwii_fuel_transactions SET license_plate='1ZZ0001_1' WHERE external_id='tx-other'");
  core.sqlite.exec("UPDATE employee_cards SET last_name='Driver' WHERE id='person-1'");
  const review = await loadFuelIdentityProposals(env,actor);
  assert.equal(review.summary.scannedTransactions,3);
  assert.equal(review.summary.vehiclePendingTransactions,3,'a legacy stored match remains unverified');
  const vehicle = review.rows.find(row=>row.system==='orwii_vehicle_id'&&row.externalKey==='source-vehicle-1');
  assert.equal(vehicle.transactionCount,2);
  assert.equal(vehicle.quantityByProduct[0].quantity,60);
  assert.equal(vehicle.suggestedTargetId,'vistos-1');
  assert.equal(vehicle.candidates[0].hasTcars,null,'a proposal never needs a GPS lookup');
  assert.equal(vehicle.proposalOnly,true);
  assert.equal(vehicle.validityMustBeConfirmed,true);
  const person = review.rows.find(row=>row.system==='orwii_driver_id'&&row.externalKey==='001');
  assert.equal(person.suggestedTargetId,'person-1');
  const suffix = review.rows.find(row=>row.licensePlate==='1ZZ0001_1');
  assert.equal(suffix.candidateCount,0,'a suffix is never removed globally');
  assert.ok(suffix.reasons.includes('source_plate_suffix_requires_specific_evidence'));
  assert.equal(core.sqlite.prepare('SELECT COUNT(*) AS n FROM fleet_fuel_identity_assignments').get().n,0,'reading suggestions never confirms them');
  await confirm(env,assignment({system:'orwii_vehicle_id',externalKey:'source-vehicle-1'}));
  const vehicleResolved = await loadFuelIdentityProposals(env,actor);
  assert.equal(vehicleResolved.summary.vehiclePendingTransactions,1);
  assert.equal(vehicleResolved.summary.personPendingTransactions,3);
  await confirm(env,assignment({system:'orwii_driver_id',externalKey:'001',targetType:'person',targetId:'person-old'}));
  const personResolved = await loadFuelIdentityProposals(env,actor);
  assert.equal(personResolved.summary.personPendingTransactions,1);
});

test('review scans source pages beyond 500, paginates groups, and refuses a changed source revision', async () => {
  const {env,archive} = fixture();
  const insert = archive.sqlite.prepare("INSERT INTO fleet_orwii_fuel_transactions(external_id,occurred_at,liters,fuel_type,fuel_chip_id) VALUES(?,'2026-07-14T08:00:00.000Z',1,'Nafta','BULK-CHIP')");
  for(let i=0;i<501;i++)insert.run('synthetic-bulk-'+String(i).padStart(4,'0'));
  const review = await loadFuelIdentityProposals(env,actor,{limit:2});
  assert.equal(review.summary.scannedTransactions,504);
  assert.equal(review.rows.length,2);
  assert.equal(review.pagination.nextOffset,2);
  assert.equal(review.rows.find(row=>row.externalKey==='bulkchip').transactionCount,501);
  archive.afterRead = sql => {
    if(!sql.includes('FROM fleet_orwii_fuel_transactions'))return;
    archive.afterRead=null;
    archive.sqlite.exec("UPDATE fleet_orwii_fuel_transactions SET liters=42 WHERE external_id='tx-1'");
  };
  await assert.rejects(()=>loadFuelIdentityProposals(env,actor),error=>error.code==='fuel_identity_source_changed');
});

test('legacy alias candidates no longer require TCars but do not become historical proof; manual matches survive reconciliation', async () => {
  const db = new D1();
  db.sqlite.exec(transactionSchema);
  db.sqlite.exec(`CREATE TABLE fleet_vehicle_external_aliases(id TEXT PRIMARY KEY,vehicle_id TEXT,external_system TEXT,external_key TEXT,normalized_license_plate TEXT,status TEXT,match_method TEXT,confidence TEXT,metadata_json TEXT,created_at TEXT,updated_at TEXT,valid_to TEXT, UNIQUE(external_system,external_key));
    INSERT INTO fleet_vehicle_external_aliases VALUES('vistos-alias','vistos-1','vistos','1','1ZZ0001','active','candidate','unverified','{}','','',NULL);
    INSERT INTO fleet_orwii_fuel_transactions(external_id,occurred_at,liters,license_plate,matched_vehicle_id,match_status,match_method,source_payload_json) VALUES('manual','2026-07-14T08:00:00.000Z',20,'1ZZ0001','vistos-2','matched','manual_confirmed','{"driver":{"id":"00001","name":"Synthetic Driver"}}');
    INSERT INTO fleet_orwii_fuel_transactions(external_id,occurred_at,liters,license_plate,match_status) VALUES('candidate','2026-07-14T08:00:00.000Z',10,'1ZZ0001','unmatched');`);
  const options = await loadFleetVehiclesFromAliases(db);
  assert.equal(options[0].id,'vistos-1');
  assert.equal(options[0].candidateOnly,true);
  const result = await reconcileStoredOrwiiFuelTransactions(db);
  assert.equal(db.sqlite.prepare("SELECT matched_vehicle_id FROM fleet_orwii_fuel_transactions WHERE external_id='manual'").get().matched_vehicle_id,'vistos-2');
  assert.equal(db.sqlite.prepare("SELECT match_status FROM fleet_orwii_fuel_transactions WHERE external_id='candidate'").get().match_status,'unmatched');
  assert.equal(result.transactions.find(row=>row.externalId==='manual').personExternalId,'00001');
  assert.equal(db.sqlite.prepare('SELECT SUM(liters) AS n FROM fleet_orwii_fuel_transactions').get().n,30);
});

test('a complete repeated ORWII import updates source values while preserving a manual vehicle and the separate person source', async () => {
  const db = new D1();
  db.sqlite.exec(transactionSchema);
  db.sqlite.exec(`ALTER TABLE fleet_orwii_fuel_sync_runs ADD COLUMN reprocessed_count INTEGER DEFAULT 0;
    ALTER TABLE fleet_orwii_fuel_sync_runs ADD COLUMN stored_transaction_count INTEGER DEFAULT 0;
    ALTER TABLE fleet_orwii_fuel_sync_runs ADD COLUMN stored_matched_count INTEGER DEFAULT 0;
    CREATE TABLE fleet_vehicle_external_aliases(id TEXT PRIMARY KEY,vehicle_id TEXT,external_system TEXT,external_key TEXT,normalized_license_plate TEXT,status TEXT,match_method TEXT,confidence TEXT,metadata_json TEXT,created_at TEXT,updated_at TEXT,valid_to TEXT, UNIQUE(external_system,external_key));
    CREATE TABLE module_rules(id TEXT PRIMARY KEY,last_run_at TEXT,last_run_status TEXT,last_run_message TEXT,updated_at TEXT);
    CREATE TABLE audit_events(id TEXT PRIMARY KEY,event_type TEXT,module_key TEXT,severity TEXT,actor_type TEXT,actor_id TEXT,entity_type TEXT,entity_id TEXT,idempotency_key TEXT,detail TEXT,metadata_json TEXT,created_at TEXT);
    INSERT INTO fleet_vehicle_external_aliases VALUES('tcars-alias','tcars-other','tcars','tcars-other','1ZZ0001','active','candidate','unverified','{}','','',NULL);
    INSERT INTO fleet_orwii_fuel_transactions(external_id,occurred_at,liters,license_plate,matched_vehicle_id,match_status,match_method) VALUES('manual-reimport','2026-07-14T08:00:00.000Z',20,'1ZZ0001','vistos-2','matched','manual_confirmed');`);
  const env = { DB_CORE:db, DB_ARCHIVE:db, DB_AUDIT:db, ORWII_API_USERNAME:'synthetic-only',ORWII_API_PASSWORD:'synthetic-only',ORWII_RECOVERY_FROM:'2026-07-14' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const target = new URL(String(url));
    if (target.pathname==='/getShortLivedToken') return Response.json({token:'synthetic-only'});
    if (target.pathname==='/getFillingStations') return Response.json([{id:'synthetic-station'}]);
    assert.equal(target.pathname,'/getRefuellings');
    return Response.json([{id:'manual-reimport',from:Date.parse('2026-07-14T08:00:00.000Z'),volumeInLitres:25,vehicle:{id:'source-vehicle',registrationNumber:'1ZZ0001'},driver:{id:'00001',name:'Synthetic Driver'},driverIdentifierValue:'00000012'}]);
  };
  try {
    for (let attempt=0;attempt<2;attempt++) {
      const result = await runOrwiiFuelSyncAutomation(env,{scheduledTime:Date.parse('2026-07-14T12:00:00.000Z')});
      assert.equal(result.status,'completed');
      const stored = db.sqlite.prepare("SELECT *,json_extract(source_payload_json,'$.driver.id') AS person_id FROM fleet_orwii_fuel_transactions").all();
      assert.equal(stored.length,1);
      assert.equal(stored[0].liters,25);
      assert.equal(stored[0].matched_vehicle_id,'vistos-2');
      assert.equal(stored[0].match_method,'manual_confirmed');
      assert.equal(stored[0].person_id,'00001');
    }
  } finally { globalThis.fetch=originalFetch; }
});
