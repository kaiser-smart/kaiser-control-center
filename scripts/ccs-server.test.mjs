import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { CCS_HEADERS } from '../functions/_lib/ccs-import.js';
import { readCcsXlsx } from '../functions/_lib/ccs-xlsx.js';
import { CCS_SCHEMA, CCS_MONTHLY_SCHEMA, CCS_STAGING_SCHEMA, CCS_CRON, CCS_RECOVERY_CRON, CCS_BLOCKER, ccsWindow, nextCcsRun, enqueueCcs, runCcsQueue, ccsStatus, ccsScheduled, ingestCcsExport } from '../functions/_lib/ccs-store.js';
import { CCS_EXPORT_MAX_ROWS } from '../functions/_lib/ccs-limits.js';
import { executeCcsScheduled } from '../workers/ccs-sync-runner.js';
import { ccsMonthlyDue } from '../functions/_lib/ccs-monthly.js';
import { ccsReport as reportForUser, ccsDetail as detailForUser, ccsOptions, ccsCsv as csvForUser, ccsCorrectionPreview, resolveCcsObservation, saveCcsCardAssignment, ccsCsvCell } from '../functions/_lib/ccs-report.js';
import { enqueueCcsRevision } from '../functions/_lib/ccs-revisions.js';
import { onRequestGet, onRequestPost } from '../functions/api/ccs/index.js';
import { bindSmartConnectorActor } from '../functions/_lib/smart-connector-actor.js';
const CCS_ACCOUNT = 'D000001';
const adminUser = { id: 'admin', role: 'admin', active: true };
// Existing ledger scenarios run as an administrator. API projection tests below
// explicitly supply restricted users; an omitted identity remains restricted.
const ccsReport = (e, params, user = adminUser) => reportForUser(e, params, user);
const ccsDetail = (e, recordId, user = adminUser) => detailForUser(e, recordId, user);
const ccsCsv = (e, params, user = adminUser) => csvForUser(e, params, user);
const sourceFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = async (url, init = {}) => {
    assert.equal(new URL(String(url)).origin, 'https://synthetic-vistos.invalid', 'CCS identity tests never contact a real source');
    const body = JSON.parse(init.body);
    if (body.LoginParam) return Response.json({ status: 'OK' }, { headers: { 'Set-Cookie': 'VistosAccessToken=synthetic-only; Path=/; Secure' } });
    assert.ok(body.GetPageParam); assert.equal(body.GetPageParam.EntityName, 'Vehicle'); assert.equal(body.GetPageParam.Filter, undefined);
    const vehicles = [{ Id: 'test-1', Name: 'Synthetic vehicle', RegistrationPlate: '1AB2345', IsActive: true, Archived: false }];
    return Response.json({ status: 'OK', data: { recordsTotal: vehicles.length, recordsFiltered: vehicles.length, data: vehicles.slice(body.GetPageParam.Start, body.GetPageParam.Start + body.GetPageParam.Length) } });
  };
});
after(() => { globalThis.fetch = sourceFetch; });
class D1 {
  constructor() { this.db = new DatabaseSync(':memory:'); this.pendingBatch = Promise.resolve(); }
  prepare(sql) { const self = this; const stmt = args => ({ bind: (...next) => stmt(next), all: async () => ({ success:true, results:self.db.prepare(sql).all(...args) }), first: async () => self.db.prepare(sql).get(...args) || null, run: async () => /^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(sql) ? { success:true, results:self.db.prepare(sql).all(...args), meta:{changes:0} } : { success:true, results:[], meta:self.db.prepare(sql).run(...args) } }); return stmt([]); }
  batch(statements) {
    const task = this.pendingBatch.then(async () => { this.db.exec('BEGIN'); try { const out = []; for (const s of statements) out.push(await s.run()); this.db.exec('COMMIT'); return out; } catch (e) { this.db.exec('ROLLBACK'); throw e; } });
    this.pendingBatch = task.catch(() => {}); return task;
  }
}
function env() {
  const archive = new D1(), core = new D1(); archive.db.exec([...CCS_SCHEMA, ...CCS_MONTHLY_SCHEMA, ...CCS_STAGING_SCHEMA].join(';'));
  core.db.exec(`CREATE TABLE fleet_vehicle_external_aliases(id TEXT PRIMARY KEY,vehicle_id TEXT,external_system TEXT,external_key TEXT UNIQUE,normalized_license_plate TEXT,status TEXT,match_method TEXT,confidence TEXT,valid_from TEXT,valid_to TEXT,metadata_json TEXT,created_at TEXT,updated_at TEXT); CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT); CREATE TABLE employee_cards(id TEXT PRIMARY KEY,first_name TEXT,last_name TEXT,employment_status TEXT,start_date TEXT,source_system TEXT); INSERT INTO employee_cards VALUES('driver-1','Test','Zaměstnanec','active','2020-01-01','pinya'); INSERT INTO users VALUES('driver-1','Test řidič','ridic'); INSERT INTO fleet_vehicle_external_aliases(id,vehicle_id,external_system,external_key,status,metadata_json) VALUES('master','vehicle-1','vistos','vehicle-1','active','{}');`);
  const objects = new Map(); return { APP_ENV: 'test', VISTOS_API_BASE_URL: 'https://synthetic-vistos.invalid', VISTOS_API_USERNAME: 'synthetic-only', VISTOS_API_PASSWORD: 'synthetic-only', CCS_ACCOUNT_ID:CCS_ACCOUNT, DB_ARCHIVE:archive, DB_CORE:core, R2_ARCHIVE:{ put:async (k,v) => objects.set(k,v), get:async k => objects.has(k) ? { arrayBuffer:async () => objects.get(k).slice().buffer } : null }, objects };
}
const xesc = v => String(v).replaceAll('&','&amp;').replaceAll('<','&lt;');
function zip(files) {
  const parts = [], directory = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const content = Buffer.from(text), compressed = deflateRawSync(content), n = Buffer.from(name); let crc = 0xffffffff;
    for (const b of content) { crc ^= b; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } crc = ~crc >>> 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20,4); local.writeUInt16LE(8,8); local.writeUInt32LE(crc,14); local.writeUInt32LE(compressed.length,18); local.writeUInt32LE(content.length,22); local.writeUInt16LE(n.length,26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20,6); central.writeUInt16LE(8,10); central.writeUInt32LE(crc,16); central.writeUInt32LE(compressed.length,20); central.writeUInt32LE(content.length,24); central.writeUInt16LE(n.length,28); central.writeUInt32LE(offset,42);
    parts.push(local,n,compressed); directory.push(central,n); offset += local.length+n.length+compressed.length;
  }
  const cd = Buffer.concat(directory), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(Object.keys(files).length,8); end.writeUInt16LE(Object.keys(files).length,10); end.writeUInt32LE(cd.length,12); end.writeUInt32LE(offset,16); return new Uint8Array(Buffer.concat([...parts,cd,end]));
}
const fixture = (now = clock()) => {
  const month = ccsWindow(null, now).from;
  return [CCS_ACCOUNT,'Test firma','Nevyfakturované pouze','',`25.${month.slice(5, 7)}.${month.slice(0, 4)}`,'10:42:00','7000000000000000001','Test řidič','1AB2345','','0','Nafta','Test stanice','Adresa','Město','10','36.30','0.21','300','63','363','Koruna česká','Prodej-nákup'];
};
function xlsx(input = [fixture()], change = {}) {
  const sheet = '<worksheet><sheetData>'+[CCS_HEADERS,...input].map((r,i) => `<row r="${i+1}">${r.map((v,j) => `<c r="${String.fromCharCode(65+j)}${i+1}" t="inlineStr"><is><t>${xesc(v)}</t></is></c>`).join('')}</row>`).join('')+'</sheetData></worksheet>';
  return zip({ 'xl/workbook.xml':'<workbook><sheets><sheet name="Transactions" r:id="r1"/></sheets></workbook>', 'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>', 'xl/worksheets/sheet1.xml':sheet, ...change });
}
const acquisition = bytes => async ({ from,to,account }) => {
  const matrix = await readCcsXlsx(bytes);
  const grossMinor = matrix.slice(1).reduce((sum, row) => sum + Math.round(Number(row[20].replace(',', '.')) * 100), 0);
  return { bytes,format:'xlsx',from,to,complete:true,evidence:{account,from,to,rowCount:matrix.length-1,grossMinor,currency:'CZK'} };
};
const clock = () => Date.now()+10000;
async function importOne(e, bytes = xlsx(), now = clock(), period = {}) {
  const queued = await enqueueCcs(e,{ now, ...period });
  return queued.alreadyCompleted ? { status: 'already_completed', loaded: 0, inserted: 0, review: 0 } : runCcsQueue(e,{ now },acquisition(bytes));
}
test('real SQLite schema matches deployable migration', () => assert.equal(readFileSync(new URL('../migrations/modular/archive/0004_ccs_integration.sql',import.meta.url),'utf8').split('\n').slice(1).join('\n'),CCS_SCHEMA.join(';\n')+';\n'));
test('monthly receipt migration is additive and idempotent', () => {
  const source = readFileSync(new URL('../migrations/modular/archive/20261206_ccs_monthly_import.sql',import.meta.url),'utf8');
  assert.equal(source.split('\n').slice(1).join('\n'), CCS_MONTHLY_SCHEMA.join(';\n')+';\n');
  const e=env();e.DB_ARCHIVE.db.exec(source);e.DB_ARCHIVE.db.exec(source);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_completed_periods').get().n,0);
});
test('server XLSX reader preserves all fields and leading card precision',async () => { const matrix = await readCcsXlsx(xlsx()); assert.deepEqual(matrix,[CCS_HEADERS,fixture()]); });
test('malicious or changed XLSX fails closed',async () => { await assert.rejects(readCcsXlsx(xlsx([],{'xl/vbaProject.bin':'macro'}))); await assert.rejects(readCcsXlsx(xlsx([],{'xl/worksheets/sheet1.xml':'<worksheet><f>1+1</f></worksheet>'}))); await assert.rejects(readCcsXlsx(new Uint8Array([1,2,3]))); await assert.rejects(readCcsXlsx(xlsx([],{'xl/workbook.xml':'<workbook><workbookPr date1904="true"/></workbook>'}))); });
test('monthly calendar handles Prague midnight, January, leap years and no historical replay',() => {
  assert.deepEqual(ccsWindow(null,Date.parse('2026-11-30T23:30:00Z')), {from:'2026-11-01',to:'2026-11-30',month:'2026-11',full:false});
  assert.equal(ccsWindow(null,Date.parse('2027-01-03T08:00:00Z')).from,'2026-12-01');
  assert.equal(ccsWindow(null,Date.parse('2028-03-05T07:00:00Z')).to,'2028-02-29');
  assert.deepEqual(ccsWindow({ covered_to:'2026-04-01',last_backfill:null },Date.parse('2026-12-06T08:00:00Z')),ccsWindow(null,Date.parse('2026-12-06T08:00:00Z')));
  assert.throws(()=>ccsWindow(null,Date.parse('2026-12-06T08:00:00Z'),{from:'2026-11-01'}),{code:'ccs_invalid_period'});
  assert.throws(()=>ccsWindow(null,Date.parse('2026-12-06T08:00:00Z'),{from:'2026-02-30',to:'2026-03-01'}),{code:'ccs_invalid_period'});
  assert.throws(()=>ccsWindow(null,Date.parse('2026-12-06T08:00:00Z'),{from:'2026-12-01',to:'2026-12-02'}),{code:'ccs_invalid_period'});
});
test('monthly 08:00 Prague schedule keeps local time through winter and summer',()=>{
  assert.equal(nextCcsRun(Date.parse('2027-01-01T00:00:00Z')),'2027-01-05T07:00:00.000Z');
  assert.equal(nextCcsRun(Date.parse('2027-07-01T00:00:00Z')),'2027-07-05T06:00:00.000Z');
  assert.equal(nextCcsRun(Date.parse('2027-01-05T07:00:00Z')),'2027-02-05T07:00:00.000Z');
  assert.equal(ccsMonthlyDue(Date.parse('2027-01-05T06:59:59Z')),false);
  assert.equal(ccsMonthlyDue(Date.parse('2027-01-05T07:00:00Z')),true);
  assert.equal(ccsMonthlyDue(Date.parse('2027-07-05T05:59:59Z')),false);
  assert.equal(ccsMonthlyDue(Date.parse('2027-07-05T06:00:00Z')),true);
});
test('missing source produces blocked audit, never success or invented data',async () => { const e=env(),n=clock(); await enqueueCcs(e,{now:n}); assert.equal((await runCcsQueue(e,{now:n})).status,'blocked'); const s=await ccsStatus(e,n); assert.equal(s.lastSuccess,null); assert.equal(s.sourceConnected,false); assert.equal(s.jobs[0].error_code,CCS_BLOCKER); assert.equal(e.objects.size,0); });
test('unconfigured deployment exposes inactive status without accessing storage or secrets',async () => {
  const e = { CCS_ACCOUNT_ID: 'invalid-private-setting', get DB_ARCHIVE() { throw new Error('must not read storage'); } };
  const status = await ccsStatus(e);
  assert.equal(status.storageReady,false); assert.equal(status.sourceConnected,false);
  assert.equal(status.setupReason,'ccs_account_not_configured'); assert.equal(status.lastSuccess,null);
  assert.equal(status.scheduler.nextRun,null); assert.deepEqual(status.jobs,[]);
  assert.ok(!JSON.stringify(status).includes(e.CCS_ACCOUNT_ID));
  await assert.rejects(enqueueCcs(e), {code:'ccs_account_not_configured'});
});
test('future or stale scheduler timestamp never proves a current server run',async () => {
  const e=env(),n=clock(); await enqueueCcs(e,{now:n});
  for (const at of [n+60000,n-6*3600000]) {
    e.DB_ARCHIVE.db.prepare('UPDATE ccs_state SET scheduler_seen=?').run(new Date(at).toISOString());
    assert.equal((await ccsStatus(e,n)).scheduler.verifiedRecent,false);
  }
});
test('persistent admin alert after eight hours of failure',async () => { const e=env(),n=clock(); await enqueueCcs(e,{now:n}); await runCcsQueue(e,{now:n}); await enqueueCcs(e,{now:n+9*3600000}); await runCcsQueue(e,{now:n+9*3600000}); assert.equal((await ccsStatus(e,n+9*3600000)).alert.code,CCS_BLOCKER); });
test('atomic commit archives XLSX and leaves unverified units/time/identity null',async () => { const e=env(),result=await importOne(e); assert.equal(result.status,'succeeded'); assert.equal(result.inserted,1); assert.equal(e.objects.size,1); const report=await ccsReport(e,new URLSearchParams()); assert.equal(report.totals[0].grossMinor,36300); assert.equal(report.rows[0].vehicle_id,null); assert.equal(report.rows[0].unit,null); assert.equal(report.rows[0].timezoneVerified,false); const p=JSON.parse(e.DB_ARCHIVE.db.prepare('SELECT payload_json FROM ccs_observations').get().payload_json); assert.equal(p.time.utc,null); });
test('completed month is idempotent; explicitly requested overlapping observations retain duplicate review',async () => {
  const e=env(),bytes=xlsx(),n=clock(),period=ccsWindow(null,n);await importOne(e,bytes,n);
  const again=await importOne(e,bytes,n+60001);assert.equal(again.inserted,0);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n,1);
  const duplicate=fixture();duplicate[9]='different export note';
  await importOne(e,xlsx([duplicate]),n+120002,{from:period.from,to:period.from.slice(0,8)+'25'});
  const r=await ccsReport(e,new URLSearchParams());assert.equal(r.total,2);assert.equal(r.pendingReview,1);assert.equal(r.totals[0].grossMinor,36300);
});
test('two real identical purchases are not silently discarded',async () => { const e=env(); await importOne(e,xlsx([fixture(),fixture()])); const r=await ccsReport(e,new URLSearchParams()); assert.equal(r.total,2); assert.equal(r.pendingReview,2); assert.deepEqual(r.totals,[]); });
test('source outage is retryable and backfill window remains durable',async () => { const e=env(),n=clock(); await enqueueCcs(e,{now:n}); const result=await runCcsQueue(e,{now:n},async()=>{throw new Error('do not log password=secret');}); assert.equal(result.status,'retry'); assert.equal((await ccsStatus(e,n)).jobs[0].error_code,'ccs_sync_failed'); const done=await runCcsQueue(e,{now:n+16*60000},acquisition(xlsx())); assert.equal(done.inserted,1); assert.ok(!(JSON.stringify(e.DB_ARCHIVE.db.prepare('SELECT * FROM ccs_events').all())).includes('secret')); });
test('lost process lease is reclaimed and previous owner cannot commit',async () => {
  const e=env(),n=clock();await enqueueCcs(e,{now:n});e.DB_ARCHIVE.db.prepare(`UPDATE ccs_jobs SET status='running',owner='dead',lease_until=?`).run(new Date(n-1).toISOString());
  e.DB_ARCHIVE.db.prepare('INSERT INTO ccs_leases VALUES(?,?,?)').run(CCS_ACCOUNT,'dead',new Date(n-1).toISOString());const job=e.DB_ARCHIVE.db.prepare('SELECT * FROM ccs_jobs').get();
  const result=await runCcsQueue(e,{now:n},acquisition(xlsx()));assert.equal(result.status,'succeeded');
  const proof=await acquisition(xlsx())({from:job.from_date,to:job.to_date,account:CCS_ACCOUNT});
  await assert.rejects(ingestCcsExport(e,job,'dead',proof,n),{ code: 'ccs_storage_unavailable', phase: 'commit' });
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n,1);
});
test('concurrent runner returns busy, queued request is not duplicated',async () => { const e=env(),n=clock(); await enqueueCcs(e,{now:n}); await enqueueCcs(e,{now:n+60000}); assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_jobs').get().n,1); e.DB_ARCHIVE.db.prepare('INSERT INTO ccs_leases VALUES(?,?,?)').run(CCS_ACCOUNT,'other',new Date(n+600000).toISOString()); assert.equal((await runCcsQueue(e,{now:n})).status,'busy'); });
test('archive readback failure leaves no partially imported rows',async () => { const e=env();e.R2_ARCHIVE.get=async()=>null;const r=await importOne(e);assert.equal(r.status,'retry');assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_exports').get().n,0);assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n,0); });
test('manual identity uses existing records, proof and optimistic version',async () => { const e=env();await importOne(e);const r=(await ccsReport(e,new URLSearchParams())).rows[0]; const input={action:'assign',id:r.id,expectedUpdatedAt:r.updated_at,vehicleId:'vistos-test-1',driverId:'driver-1',evidence:'signed dated assignment document'}; const saved=await resolveCcsObservation(e,input,adminUser,Date.parse(r.updated_at)+10);assert.equal(saved.vehicle_id,'vistos-test-1');assert.equal(saved.driver_id,'driver-1');await assert.rejects(resolveCcsObservation(e,input,adminUser));await assert.rejects(resolveCcsObservation(e,{...input,expectedUpdatedAt:saved.updated_at,vehicleId:'invented'},adminUser)); });
test('card history prevents overlapping reassignment and preserves existing aliases',async () => { const e=env(),input={cardId:fixture()[6],vehicleId:'vehicle-1',validFrom:'2026-01-01T00:00:00Z',validTo:'2026-10-01T00:00:00Z',evidence:'historical assignment signed'};await saveCcsCardAssignment(e,input,'admin');await assert.rejects(saveCcsCardAssignment(e,{...input,validFrom:'2026-09-30T00:00:00Z'},'admin'));await saveCcsCardAssignment(e,{...input,validFrom:'2026-10-01T00:00:00Z',validTo:null},'admin');assert.equal(e.DB_CORE.db.prepare('SELECT COUNT(*) n FROM fleet_vehicle_external_aliases').get().n,3); });
test('manual review preserves both observations, only accepted costs count',async()=>{const e=env();await importOne(e,xlsx([fixture(),fixture()]));const r=(await ccsReport(e,new URLSearchParams())).rows; const base={evidence:'Reviewed separate receipts'};const first=await resolveCcsObservation(e,{...base,id:r[0].id,expectedUpdatedAt:r[0].updated_at,action:'accept_new'},adminUser);await resolveCcsObservation(e,{...base,id:r[1].id,expectedUpdatedAt:r[1].updated_at,action:'duplicate',targetId:first.id},adminUser);const report=await ccsReport(e,new URLSearchParams());assert.equal(report.total,2);assert.equal(report.totals[0].grossMinor,36300);assert.equal(report.pendingReview,0); });
test('filter SQL is parameterized and spreadsheet export escapes formulas',async()=>{const e=env();await importOne(e);assert.equal((await ccsReport(e,new URLSearchParams({plate:"' OR 1=1 --"}))).total,0);assert.equal(ccsCsvCell('=HYPERLINK("bad")'),'"\'=HYPERLINK(""bad"")"');});
test('scheduled handler persists heartbeat but does not claim source connection',async()=>{const e=env(),n=clock();await ccsScheduled({cron:CCS_CRON,scheduledTime:n},e);const s=await ccsStatus(e,n);assert.equal(s.scheduler.verifiedRecent,true);assert.equal(s.sourceConnected,false);assert.equal(s.lastSuccess,null);});
test('API denies anonymous reads and writes before touching storage',async()=>{for(const fn of [onRequestGet,onRequestPost]){const r=await fn({request:new Request('https://smart-odpady.ai/api/ccs'),env:{APP_ENV:'production'}});assert.equal(r.status,401);assert.equal(r.headers.get('Cache-Control'),'no-store');}});
test('authenticated report and write preserve the unconfigured-account reason without accessing storage', async () => {
  const user = { id: 'ccs-admin-test', name: 'CCS test administrator', role: 'admin', active: true, status: 'active' };
  const e = { AUTH_USERS_JSON: JSON.stringify([user]), get DB_ARCHIVE() { throw new Error('archive must not be accessed without an account'); } };
  for (const [handler, method] of [[onRequestGet, 'GET'], [onRequestPost, 'POST']]) {
    const request = new Request('https://smart-odpady.ai/api/ccs', { method, ...(method === 'POST' ? { headers: { Origin: 'https://smart-odpady.ai', 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'sync' }) } : {}) });
    bindSmartConnectorActor(request, { userId: user.id, scopes: ['smart:read', 'smart:write'] });
    const response = await handler({ request, env: e, waitUntil() { throw new Error('must not start a sync'); } });
    const body = await response.json();
    assert.equal(response.status, 409);
    assert.equal(body.code, 'ccs_account_not_configured');
    assert.equal(body.setupReason, 'ccs_account_not_configured');
    assert.equal(body.storageReady, false);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
});
test('configured account still reports a genuine storage failure without exposing the cause', async () => {
  const user = { id: 'ccs-admin-test', name: 'CCS test administrator', role: 'admin', active: true, status: 'active' };
  const e = { CCS_ACCOUNT_ID: CCS_ACCOUNT, AUTH_USERS_JSON: JSON.stringify([user]), DB_ARCHIVE: { prepare() { throw new Error('private database details must not leave the server'); } } };
  const request = new Request('https://smart-odpady.ai/api/ccs');
  bindSmartConnectorActor(request, { userId: user.id, scopes: ['smart:read'] });
  const response = await onRequestGet({ request, env: e });
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.code, 'ccs_storage_unavailable');
  assert.ok(!JSON.stringify(body).includes('private database details'));
});
const configuredSource = { configured: true, channel: 'myfleetcor_portal', reason: null };
const emptyAcquisition = bytes => async ({ from,to,account }) => ({ bytes,format:'xlsx',from,to,complete:true,evidence:{account,from,to,rowCount:0,grossMinor:0,currency:'CZK'} });
const futureDue = () => Date.parse(nextCcsRun(clock()));

test('completed month has one stable job and zero additional downloads after manual or cron requests',async()=>{
  const e=env(),n=futureDue(),bytes=xlsx([fixture(n)]);let downloads=0;
  const acquire=async input=>{downloads++;return acquisition(bytes)(input);};
  const first=await enqueueCcs(e,{now:n});await runCcsQueue(e,{now:n},acquire);
  const manual=await enqueueCcs(e,{now:n+60000});assert.equal(manual.jobId,first.jobId);assert.equal(manual.alreadyCompleted,true);assert.equal(manual.requested,false);
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:n+15*60000},e,acquire,configuredSource);
  assert.equal(downloads,1);assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_jobs').get().n,1);
  assert.equal(e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='import_committed'").get().n,1);
});
test('recovery catches a missed monthly tick but does not enqueue before 08:00 Prague',async()=>{
  const e=env(),due=futureDue();let downloads=0;
  const acquire=async input=>{downloads++;return acquisition(xlsx([fixture(due)]))(input);};
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:due-15*60000},e,acquire,configuredSource);
  assert.equal(downloads,0);assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_jobs').get().n,0);
  const result=await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:due+2*86400000},e,acquire,configuredSource);
  assert.equal(result.status,'succeeded');assert.equal(downloads,1);
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:due+2*86400000+15*60000},e,acquire,configuredSource);
  assert.equal(downloads,1);
});
test('concurrent requests share one period job and only one runner downloads',async()=>{
  const e=env(),n=futureDue();const requests=await Promise.all([enqueueCcs(e,{now:n}),enqueueCcs(e,{now:n,trigger:'scheduled'})]);
  assert.equal(requests[0].jobId,requests[1].jobId);assert.equal(requests.filter(r=>r.requested).length,1);
  let downloads=0;const acquire=async input=>{downloads++;return acquisition(xlsx([fixture(n)]))(input);};
  const outcomes=await Promise.all([runCcsQueue(e,{now:n},acquire),runCcsQueue(e,{now:n},acquire)]);
  assert.equal(downloads,1);assert.deepEqual(outcomes.map(r=>r.status).sort(),['busy','succeeded']);
});
test('a later month is retained while an older job is pending; retry uses the original range',async()=>{
  const e=env(),n=futureDue(),next=Date.parse(nextCcsRun(n));
  const first=await enqueueCcs(e,{now:n});await runCcsQueue(e,{now:n},async()=>{throw new Error('temporary');});
  const second=await enqueueCcs(e,{now:next});assert.notEqual(first.jobId,second.jobId);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_jobs').get().n,2);
  let requested;const result=await runCcsQueue(e,{now:next},async input=>{requested=input;return acquisition(xlsx([fixture(n)]))(input);});
  assert.equal(result.status,'succeeded');assert.equal(requested.from,first.from);assert.equal(requested.to,first.to);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT status FROM ccs_jobs WHERE id=?').get(second.jobId).status,'queued');
});
test('MFA, CAPTCHA and unavailable transport stop automatic retries but permit explicit manual retry',async()=>{
  for(const code of ['ccs_mfa_required','ccs_captcha_required','ccs_auth_failed','ccs_auth_required','ccs_export_transport_unavailable']) {
    const e=env(),n=futureDue();let downloads=0;
    const failed=async()=>{downloads++;throw Object.assign(new Error('private response must not be persisted'),{code});};
    const blocked=await ccsScheduled({cron:CCS_CRON,scheduledTime:n},e,failed,configuredSource);assert.equal(blocked.status,'blocked');
    await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:n+15*60000},e,failed,configuredSource);assert.equal(downloads,1);
    const next=Date.parse(nextCcsRun(n));await ccsScheduled({cron:CCS_CRON,scheduledTime:next},e,failed,configuredSource);assert.equal(downloads,1);
    const period=ccsWindow(null,n);const manual=await enqueueCcs(e,{now:next+60000,from:period.from,to:period.to});assert.equal(manual.requested,true);
    const result=await runCcsQueue(e,{now:next+60000},acquisition(xlsx([fixture(n)])));assert.equal(result.status,'succeeded');
    assert.ok(!JSON.stringify(e.DB_ARCHIVE.db.prepare('SELECT * FROM ccs_events').all()).includes('private response'));
  }
});
test('MFA blocks manual jobs queued before the failure until a newer manual request exists',async()=>{
  const e=env(),n=futureDue(),older=ccsWindow(null,n-35*86400000);
  await enqueueCcs(e,{now:n,from:older.from,to:older.to});const newer=await enqueueCcs(e,{now:n});let calls=0;
  const failed=async()=>{calls++;throw Object.assign(new Error('interactive check'),{code:'ccs_mfa_required'});};
  assert.equal((await runCcsQueue(e,{now:n},failed)).status,'blocked');
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:n+15*60000},e,failed,configuredSource);assert.equal(calls,1);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT status FROM ccs_jobs WHERE id=?').get(newer.jobId).status,'blocked');
  await enqueueCcs(e,{now:n+16*60000});
  const result=await runCcsQueue(e,{now:n+16*60000},async input=>{calls++;return acquisition(xlsx([fixture(n)]))(input);});
  assert.equal(result.status,'succeeded');assert.equal(calls,2);
});
test('newly configured Worker resumes setup-blocked jobs without equating configuration with success',async()=>{
  const e=env(),n=futureDue();
  const missing={configured:false,channel:'myfleetcor_portal',reason:'ccs_source_not_configured'};
  await ccsScheduled({cron:CCS_CRON,scheduledTime:n},e,async()=>{throw Object.assign(new Error('missing'),{code:'ccs_source_not_configured'});},missing);
  const before=await ccsStatus(e,n);assert.equal(before.sourceConfigured,false);assert.equal(before.sourceConnected,false);assert.equal(before.lastSuccess,null);
  const result=await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:n+15*60000},e,acquisition(xlsx([fixture(n)])),configuredSource);
  assert.equal(result.status,'succeeded');const status=await ccsStatus(e,n+15*60000);assert.equal(status.sourceConfigured,true);assert.equal(status.sourceConnected,true);
});
test('empty months require account, exact period, zero count and zero total proof',async()=>{
  const n=futureDue(),bytes=xlsx([]);
  for(const change of [null,{account:'D999999'},{from:'2001-01-01'},{to:'2001-01-31'},{rowCount:'0'},{rowCount:1},{grossMinor:1}]) {
    const e=env();await enqueueCcs(e,{now:n});
    const result=await runCcsQueue(e,{now:n},async input=>{const data=await emptyAcquisition(bytes)(input);if(change===null)delete data.evidence;else Object.assign(data.evidence,change);return data;});
    assert.notEqual(result.status,'succeeded');assert.equal((await ccsStatus(e,n)).lastSuccess,null);
    assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_completed_periods').get().n,0);assert.equal(e.objects.size,0);
  }
});
test('nonempty exports also require source evidence before success or coverage',async()=>{
  const e=env(),n=futureDue();await enqueueCcs(e,{now:n});
  const result=await runCcsQueue(e,{now:n},async input=>{const data=await acquisition(xlsx([fixture(n)]))(input);delete data.evidence;return data;});
  assert.equal(result.code,'ccs_export_evidence_invalid');assert.equal(e.objects.size,0);
  const status=await ccsStatus(e,n);assert.equal(status.lastSuccess,null);assert.equal(status.sourceConnected,false);assert.equal(status.completedPeriods.length,0);
});
test('identical empty XLSX bytes produce separate proven monthly receipts without observations',async()=>{
  const e=env(),n=futureDue(),next=Date.parse(nextCcsRun(n)),bytes=xlsx([]);
  for(const now of [n,next]) {await enqueueCcs(e,{now});const result=await runCcsQueue(e,{now},emptyAcquisition(bytes));assert.equal(result.status,'succeeded');assert.equal(result.loaded,0);}
  assert.equal(e.objects.size,1);assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n,0);
  const receipts=e.DB_ARCHIVE.db.prepare('SELECT * FROM ccs_completed_periods ORDER BY from_date').all();assert.equal(receipts.length,2);
  assert.equal(receipts[0].file_hash,receipts[1].file_hash);assert.notEqual(receipts[0].from_date,receipts[1].from_date);
  for(const r of receipts){const p=JSON.parse(r.evidence_json);assert.equal(p.account,CCS_ACCOUNT);assert.equal(p.from,r.from_date);assert.equal(p.to,r.to_date);assert.equal(p.rowCount,0);assert.equal(p.grossMinor,0);}
});
test('recovery catches two missed monthly terms from the first receipt, one month per tick',async()=>{
  const e=env(),n=futureDue(),second=Date.parse(nextCcsRun(n)),third=Date.parse(nextCcsRun(second)),resume=third+86400000,bytes=xlsx([]);
  const downloaded=[];const acquire=async input=>{downloaded.push({from:input.from,to:input.to});return emptyAcquisition(bytes)(input);};
  await ccsScheduled({cron:CCS_CRON,scheduledTime:n},e,acquire,configuredSource);assert.equal(downloaded.length,1);
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:resume},e,acquire,configuredSource);assert.equal(downloaded.length,2);
  assert.equal(downloaded[1].from,ccsWindow(null,second).from);
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:resume+15*60000},e,acquire,configuredSource);assert.equal(downloaded.length,3);
  assert.equal(downloaded[2].from,ccsWindow(null,third).from);
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:resume+30*60000},e,acquire,configuredSource);assert.equal(downloaded.length,3);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_completed_periods').get().n,3);
  assert.equal(downloaded[0].from,ccsWindow(null,n).from);
});
test('before day five recovery catches older overdue months but waits for the newest month',async()=>{
  const e=env(),n=futureDue(),second=Date.parse(nextCcsRun(n)),third=Date.parse(nextCcsRun(second)),resume=third-3*86400000,bytes=xlsx([]);
  const downloaded=[];const acquire=async input=>{downloaded.push(input.from);return emptyAcquisition(bytes)(input);};
  await ccsScheduled({cron:CCS_CRON,scheduledTime:n},e,acquire,configuredSource);
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:resume},e,acquire,configuredSource);
  assert.deepEqual(downloaded,[ccsWindow(null,n).from,ccsWindow(null,second).from]);
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:resume+15*60000},e,acquire,configuredSource);assert.equal(downloaded.length,2);
  await ccsScheduled({cron:CCS_CRON,scheduledTime:third},e,acquire,configuredSource);assert.equal(downloaded.length,3);assert.equal(downloaded[2],ccsWindow(null,third).from);
});
test('source count and totals detect a partial-page export before archive or coverage commit',async()=>{
  const n=futureDue();
  for(const difference of [{rowCount:2},{grossMinor:36301}]){
    const e=env();await enqueueCcs(e,{now:n});const bytes=xlsx([fixture(n)]);
    const result=await runCcsQueue(e,{now:n},async input=>({...await acquisition(bytes)(input),evidence:{account:input.account,from:input.from,to:input.to,rowCount:1,grossMinor:36300,currency:'CZK',...difference}}));
    assert.equal(result.code,'ccs_export_totals_mismatch');assert.equal(e.objects.size,0);assert.equal((await ccsStatus(e,n)).lastSuccess,null);
  }
});
test('750 and larger monthly exports publish completely; bounded ceiling never publishes a partial month',async()=>{
  const n=futureDue();
  for(const count of [750,751,CCS_EXPORT_MAX_ROWS,CCS_EXPORT_MAX_ROWS+1]){
    const e=env(),input=Array.from({length:count},(_,i)=>{const r=fixture(n);r[6]=(7000000000000000001n+BigInt(i)).toString();return r;});
    const result=await importOne(e,xlsx(input),n);assert.equal(result.status,count<=CCS_EXPORT_MAX_ROWS?'succeeded':'blocked');
    if(count>CCS_EXPORT_MAX_ROWS){assert.equal(result.code,'ccs_batch_requires_smaller_window');assert.equal((await ccsStatus(e,n)).lastSuccess,null);assert.equal(e.objects.size,0);}
    else {
      assert.equal(result.inserted,count);
      assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n,count);
      assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_import_staging').get().n,0);
      assert.equal((await ccsStatus(e,n)).completedPeriods.length,1);
    }
  }
});
test('failed atomic receipt commit does not advance coverage or leave imported observations',async()=>{
  const e=env(),n=futureDue();
  e.DB_ARCHIVE.db.exec("CREATE TRIGGER reject_test_receipt BEFORE INSERT ON ccs_completed_periods BEGIN SELECT RAISE(ABORT,'simulated receipt failure'); END");
  const result=await importOne(e,xlsx([fixture(n)]),n);assert.equal(result.status,'retry');assert.equal(e.objects.size,1);
  for(const table of ['ccs_exports','ccs_observations','ccs_completed_periods'])assert.equal(e.DB_ARCHIVE.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,0);
  assert.equal((await ccsStatus(e,n)).lastSuccess,null);
});
test('explicit older period import cannot regress the latest covered date',async()=>{
  const e=env(),n=futureDue(),previous=n-35*86400000,older=ccsWindow(null,previous),newer=ccsWindow(null,n);
  await importOne(e,xlsx([fixture(n)]),n);
  const result=await importOne(e,xlsx([fixture(previous)]),n+60000,{from:older.from,to:older.to});assert.equal(result.status,'succeeded');
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT covered_to FROM ccs_state').get().covered_to,newer.to);
  assert.equal((await ccsStatus(e,n+60000)).completedPeriods.length,2);
});
test('legacy wider queued ranges are preserved and blocked for explicit review, never rewritten or downloaded',async()=>{
  const e=env(),n=futureDue(),current=ccsWindow(null,n),older=ccsWindow(null,n-70*86400000);
  e.DB_ARCHIVE.db.prepare('INSERT INTO ccs_state(account) VALUES(?)').run(CCS_ACCOUNT);
  e.DB_ARCHIVE.db.prepare("INSERT INTO ccs_jobs(id,account,trigger,status,created_at,due_at,from_date,to_date) VALUES(?,?,'scheduled','queued',?,?,?,?)").run('schedule:old-test',CCS_ACCOUNT,new Date(n).toISOString(),new Date(n).toISOString(),older.from,current.to);
  let calls=0;const result=await runCcsQueue(e,{now:n},async()=>{calls++;});assert.equal(result.code,'ccs_legacy_window_requires_review');assert.equal(calls,0);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT from_date FROM ccs_jobs').get().from_date,older.from);
  const request=await enqueueCcs(e,{now:n+60000,from:older.from,to:current.to});assert.equal(request.requested,true);assert.match(request.jobId,/^range:/);
  const explicit=await runCcsQueue(e,{now:n+60000},async input=>{calls++;return acquisition(xlsx([fixture(n)]))(input);});
  assert.equal(explicit.status,'succeeded');assert.equal(calls,1);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT from_date,status FROM ccs_jobs WHERE id=?').get('schedule:old-test').from_date,older.from);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT status FROM ccs_jobs WHERE id=?').get('schedule:old-test').status,'blocked');
});
test('Pages status uses a fresh sanitized Worker heartbeat and actual success, never local secrets',async()=>{
  const e=env(),n=futureDue();Object.defineProperty(e,'CCS_PASSWORD',{get(){throw new Error('Pages must not inspect source credentials');}});
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:n-15*60000},e,acquisition(xlsx([fixture(n)])),configuredSource);
  const configured=await ccsStatus(e,n-15*60000);assert.equal(configured.sourceConfigured,true);assert.equal(configured.sourceConnected,false);assert.equal(configured.lastSuccess,null);
  await ccsScheduled({cron:CCS_CRON,scheduledTime:n},e,acquisition(xlsx([fixture(n)])),configuredSource);
  assert.equal((await ccsStatus(e,n)).sourceConnected,true);
  const stale=await ccsStatus(e,n+46*60000);assert.equal(stale.sourceConfigured,null);assert.equal(stale.sourceConnected,false);assert.equal(stale.scheduler.verifiedRecent,false);
  e.DB_ARCHIVE.db.prepare('UPDATE ccs_state SET last_error=?').run('ccs_mfa_required');
  const blocked=await ccsStatus(e,n);assert.equal(blocked.sourceConnected,false);assert.equal(blocked.blocker,'ccs_mfa_required');assert.ok(blocked.lastSuccess);
  await ccsScheduled({cron:CCS_RECOVERY_CRON,scheduledTime:n+15*60000},e,acquisition(xlsx([fixture(n)])),{configured:false,channel:'myfleetcor_portal',reason:'ccs_source_not_configured'});
  assert.equal((await ccsStatus(e,n+15*60000)).sourceConfigured,false);
});

test('staging migration is additive, repeatable and contains no business rows', () => {
  const source = readFileSync(new URL('../migrations/modular/archive/20261215_ccs_import_staging.sql', import.meta.url), 'utf8');
  assert.equal(source.split('\n').slice(1).join('\n'), CCS_STAGING_SCHEMA.join(';\n') + ';\n');
  const e = env(); e.DB_ARCHIVE.db.exec(source); e.DB_ARCHIVE.db.exec(source);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_import_staging').get().n, 0);
});

const manyRows = (count, now) => Array.from({ length: count }, (_, index) => {
  const value = fixture(now); value[6] = (7000000000000000001n + BigInt(index)).toString(); return value;
});

test('an interrupted chunk stays invisible and a retry publishes the complete month exactly once', async () => {
  const e = env(), n = futureDue(), count = 751, bytes = xlsx(manyRows(count, n));
  e.DB_ARCHIVE.db.exec("CREATE TRIGGER reject_later_chunk BEFORE INSERT ON ccs_import_staging WHEN NEW.source_row>121 BEGIN SELECT RAISE(ABORT,'synthetic chunk failure'); END");
  const first = await importOne(e, bytes, n);
  assert.equal(first.status, 'retry'); assert.equal(first.phase, 'staging');
  assert.ok(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_import_staging').get().n > 0);
  assert.equal((await ccsReport(e, new URLSearchParams())).total, 0);
  assert.equal((await ccsStatus(e, n)).completedPeriods.length, 0);
  assert.equal((await ccsStatus(e, n)).lastSuccess, null);
  const changedRows = manyRows(count, n); changedRows[0][9] = 'synthetic updated source note';
  const changedBytes = xlsx(changedRows);
  const revised = await runCcsQueue(e, { now: n + 16 * 60000 }, acquisition(changedBytes));
  assert.equal(revised.status, 'retry');
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(DISTINCT export_hash) n FROM ccs_import_staging').get().n, 1);
  assert.ok(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_import_staging').get().n <= 120);
  e.DB_ARCHIVE.db.exec('DROP TRIGGER reject_later_chunk');
  const done = await runCcsQueue(e, { now: n + 32 * 60000 }, acquisition(changedBytes));
  assert.equal(done.status, 'succeeded'); assert.equal(done.inserted, count);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_import_staging').get().n, 0);
  const report = await ccsReport(e, new URLSearchParams());
  assert.equal(report.total, count); assert.equal(report.totals[0].grossMinor, count * 36300);
  assert.equal((await importOne(e, bytes, n + 33 * 60000)).inserted, 0);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n, count);
});

test('missing staged row or changed total rolls back the entire publication and receipt', async () => {
  for (const corruption of ["DELETE FROM ccs_import_staging WHERE source_row=100", "UPDATE ccs_import_staging SET payload_json=json_set(payload_json,'$.grossMinor',1) WHERE source_row=100"]) {
    const e = env(), n = futureDue();
    e.DB_ARCHIVE.db.exec(`CREATE TRIGGER corrupt_before_publication BEFORE INSERT ON ccs_exports BEGIN ${corruption}; END`);
    const result = await importOne(e, xlsx(manyRows(751, n)), n);
    assert.equal(result.status, 'retry'); assert.equal(result.phase, 'commit');
    for (const table of ['ccs_exports', 'ccs_observations', 'ccs_completed_periods']) assert.equal(e.DB_ARCHIVE.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0);
    assert.equal((await ccsStatus(e, n)).lastSuccess, null);
  }
});

test('a later owner fences a paused staging writer before any ledger publication', async () => {
  const e = env(), n = futureDue(), original = e.DB_ARCHIVE.batch.bind(e.DB_ARCHIVE);
  let takeover = false;
  e.DB_ARCHIVE.batch = async statements => {
    const result = await original(statements);
    if (!takeover && e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_import_staging').get().n > 0) {
      takeover = true;
      e.DB_ARCHIVE.db.prepare('UPDATE ccs_leases SET owner=?,expires_at=?').run('later-owner', new Date(n + 3600000).toISOString());
      e.DB_ARCHIVE.db.prepare("UPDATE ccs_jobs SET owner='later-owner' WHERE status='running'").run();
    }
    return result;
  };
  await assert.rejects(importOne(e, xlsx(manyRows(751, n)), n));
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n, 0);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_completed_periods').get().n, 0);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT owner FROM ccs_leases').get().owner, 'later-owner');
});

test('a lost final commit reply is proven by this owner receipt instead of reimporting costs', async () => {
  const e = env(), n = futureDue(), original = e.DB_ARCHIVE.batch.bind(e.DB_ARCHIVE);
  let lost = false;
  e.DB_ARCHIVE.batch = async statements => {
    const result = await original(statements);
    if (!lost && e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_completed_periods').get().n === 1) {
      lost = true; throw new Error('synthetic reply lost, private payload must not be logged');
    }
    return result;
  };
  const result = await importOne(e, xlsx(manyRows(751, n)), n);
  assert.equal(result.status, 'succeeded'); assert.equal(result.inserted, 751);
  assert.equal((await ccsReport(e, new URLSearchParams())).total, 751);
  assert.equal((await ccsStatus(e, n)).lastError, null);
});

test('a missing staging migration blocks a large month without publishing partial data', async () => {
  const e = env(), n = futureDue(); e.DB_ARCHIVE.db.exec('DROP TABLE ccs_import_staging');
  const result = await importOne(e, xlsx(manyRows(751, n)), n);
  assert.equal(result.status, 'blocked'); assert.equal(result.code, 'ccs_storage_schema_missing'); assert.equal(result.phase, 'staging');
  assert.equal((await ccsReport(e, new URLSearchParams())).total, 0);
  assert.equal((await ccsStatus(e, n)).completedPeriods.length, 0);
});

test('heartbeat failure retains only a bounded code and phase and rejects the scheduled promise', async () => {
  const e = env(), n = futureDue(), logs = [];
  e.DB_ARCHIVE.db.exec("CREATE TRIGGER reject_heartbeat BEFORE INSERT ON ccs_state BEGIN SELECT RAISE(ABORT,'D1 overloaded private password=must-never-leak'); END");
  await assert.rejects(executeCcsScheduled({ cron: CCS_CRON, scheduledTime: n }, e, { logger: { log: (...args) => logs.push(args), error: (...args) => logs.push(args) }, configuration: () => configuredSource }), { code: 'ccs_storage_busy', phase: 'heartbeat_write' });
  assert.deepEqual(logs, [['ccs_runner', { status: 'failed', code: 'ccs_storage_busy', phase: 'heartbeat_write' }]]);
  const records = e.DB_ARCHIVE.db.prepare("SELECT detail_json FROM ccs_events WHERE action='runner_finished'").all();
  assert.equal(records.length, 1); assert.ok(!JSON.stringify(records).includes('password'));
  const status = await ccsStatus(e, n);
  assert.equal(status.lastRunnerError, 'ccs_storage_busy'); assert.equal(status.scheduler.healthy, false);
  assert.equal(status.sourceConnected, false); assert.equal(status.lastSuccess, null);
});

test('Worker rejects retry outcomes and strips incidental source fields from logs and thrown errors', async () => {
  const logs = [], dependencies = { logger: { log: (...args) => logs.push(args), error: (...args) => logs.push(args) }, configuration: () => configuredSource,
    scheduled: async () => ({ status: 'retry', code: 'ccs_source_unavailable', phase: 'source_login', password: 'secret', response: '<private>' }) };
  await assert.rejects(executeCcsScheduled({}, {}, dependencies), error => error.code === 'ccs_source_unavailable' && error.phase === 'source_login' && !JSON.stringify(error).includes('secret'));
  assert.deepEqual(logs, [['ccs_runner', { status: 'failed', code: 'ccs_source_unavailable', phase: 'source_login' }]]);
  dependencies.scheduled = async () => ({ status: 'blocked', code: 'ccs_source_not_configured', phase: 'source_acquire' });
  assert.equal((await executeCcsScheduled({}, {}, dependencies)).status, 'blocked');
});

const sourceContract = changes => JSON.stringify({ version: 1, status: 'confirmed', accountId: CCS_ACCOUNT, timezone: 'Europe/Prague', validFrom: '2020-01-01', validTo: null, evidenceId: 'synthetic-provider-contract', confirmedBy: 'test-admin', confirmedAt: '2026-01-01T00:00:00Z', units: { Nafta: 'l' }, ...changes });
function documentedCard(e, { id = 'card-proof', target = 'vistos-test-1', card = fixture()[6], from = '2020-01-01T00:00:00.000Z', to = null } = {}) {
  e.DB_CORE.db.exec(readFileSync(new URL('../migrations/modular/core/0012_fleet_fuel_identity_assignments.sql', import.meta.url), 'utf8'));
  e.DB_CORE.db.prepare("INSERT OR IGNORE INTO fleet_fuel_identity_scopes(source,account_id) VALUES('ccs',?)").run(CCS_ACCOUNT);
  e.DB_CORE.db.prepare("INSERT INTO fleet_fuel_identity_assignments(id,source,account_id,external_system,external_key,target_type,target_id,valid_from,valid_to,evidence_id,confirmed_by_user_id,confirmed_at,updated_by_user_id,updated_at) VALUES(?,'ccs',?,'ccs_card',?,'vehicle',?,?,?,?,?,'2026-01-01T00:00:00.000Z',?,'2026-01-01T00:00:00.000Z')")
    .run(id, CCS_ACCOUNT, card, target, from, to, 'synthetic-card-proof', 'test-admin', 'test-admin');
}

test('documented CCS card is wired into import only with confirmed source timezone and product unit', async () => {
  for (const mode of ['unverified', 'verified', 'wrong-product', 'outside-contract']) {
    const e = env(), n = futureDue(); documentedCard(e);
    if (mode !== 'unverified') e.CCS_SOURCE_CONTRACT_JSON = sourceContract(mode === 'wrong-product' ? { units: { Natural: 'l' } } : mode === 'outside-contract' ? { validTo: '2020-01-02' } : {});
    const result = await importOne(e, xlsx([fixture(n)]), n); assert.equal(result.status, 'succeeded', JSON.stringify(result));
    const row = (await ccsReport(e, new URLSearchParams())).rows[0];
    assert.equal(row.vehicle_id, mode === 'verified' ? 'vistos-test-1' : null);
    assert.equal(row.driver_id, null);
    assert.equal(row.unitVerified, mode === 'verified');
    if (mode === 'verified') {
      assert.equal(new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(row.utcTime)), '10:42'); assert.equal(row.vehicleIdentity.status, 'matched');
      assert.equal((await ccsStatus(e, n)).timezoneVerified, true); assert.equal((await ccsStatus(e, n)).unitsVerified, true);
    }
  }
});

test('a card transfer during a date-only transaction remains an explicit conflict', async () => {
  const e = env(), n = futureDue(), value = fixture(n), day = `${value[4].slice(6,10)}-${value[4].slice(3,5)}-${value[4].slice(0,2)}`;
  value[5] = value[4]; e.CCS_SOURCE_CONTRACT_JSON = sourceContract({});
  documentedCard(e, { id: 'old', to: `${day}T12:00:00.000Z` });
  documentedCard(e, { id: 'new', target: 'vistos-test-2', from: `${day}T12:00:00.000Z` });
  const result = await importOne(e, xlsx([value]), n); assert.equal(result.status, 'succeeded', JSON.stringify(result));
  const row = (await ccsReport(e, new URLSearchParams())).rows[0];
  assert.equal(row.vehicle_id, null); assert.equal(row.vehicleIdentity.status, 'ambiguous'); assert.equal(row.driver_id, null);
});

test('an invalid source contract never changes source values or publishes unverified conversions', async () => {
  for (const contract of ['{broken', sourceContract({ accountId: 'D999999' }), sourceContract({ timezone: 'guessed' }), sourceContract({ evidenceId: '' }), sourceContract({ units: { Nafta: 'guessed' } })]) {
    const e = env(), n = futureDue(); e.CCS_SOURCE_CONTRACT_JSON = contract;
    const result = await importOne(e, xlsx([fixture(n)]), n);
    assert.equal(result.status, 'blocked'); assert.equal(result.code, 'ccs_source_contract_invalid');
    assert.equal(e.objects.size, 0); assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n, 0);
    await assert.rejects(ccsReport(e, new URLSearchParams()), { code: 'ccs_source_contract_invalid' });
  }
});

test('person confirmation can stand alone and survives another monthly request', async () => {
  const e = env(), n = futureDue(), bytes = xlsx([fixture(n)]); await importOne(e, bytes, n);
  const row = (await ccsReport(e, new URLSearchParams())).rows[0];
  const assigned = await resolveCcsObservation(e, { action: 'assign', id: row.id, expectedUpdatedAt: row.updated_at, vehicleId: null, driverId: 'driver-1', evidence: 'synthetic employee receipt confirmation' }, adminUser, n + 1);
  assert.equal(assigned.vehicle_id, null); assert.equal(assigned.driver_id, 'driver-1'); assert.equal(assigned.personIdentity.status, 'confirmed');
  await importOne(e, bytes, n + 60000);
  assert.equal((await ccsDetail(e, row.id)).driver_id, 'driver-1');
  await assert.rejects(resolveCcsObservation(e, { action: 'assign' }, { id: 'reader', role: 'readonly' }), { code: 'ccs_forbidden' });
});
test('CCS viewer options keep the allowed source report usable without exposing a personal directory', async () => {
  const forbidden = { get DB_CORE() { throw new Error('restricted directory must not be accessed'); } };
  assert.deepEqual(await ccsOptions(forbidden, { id: 'viewer', role: 'readonly' }), { vehicles: [], drivers: [], canManage: false, vehiclesReady: false, personsReady: false, reason: 'personal_directory_restricted' });
});
test('current shared card decisions update CCS rows, detail, groups and CSV without rewriting transactions', async () => {
  const e = env(), n = futureDue(); e.CCS_SOURCE_CONTRACT_JSON = sourceContract({}); documentedCard(e);
  await importOne(e, xlsx([fixture(n)]), n);
  const before = (await ccsReport(e, new URLSearchParams())).rows[0];
  const payload = JSON.parse(e.DB_ARCHIVE.db.prepare('SELECT payload_json FROM ccs_observations').get().payload_json);
  const boundary = new Date(Date.parse(payload.time.from) - 1000).toISOString();
  e.DB_CORE.db.prepare('UPDATE fleet_fuel_identity_assignments SET valid_to=?,version=version+1 WHERE id=?').run(boundary, 'card-proof');
  documentedCard(e, { id: 'corrected-card-proof', target: 'vistos-test-2', from: boundary });
  e.DB_CORE.db.prepare("UPDATE fleet_fuel_identity_scopes SET version=version+1 WHERE source='ccs' AND account_id=?").run(CCS_ACCOUNT);
  const report = await ccsReport(e, new URLSearchParams());
  assert.equal(report.rows[0].vehicle_id, 'vistos-test-2'); assert.equal(report.groups.vehicles[0].key, 'vistos-test-2');
  assert.equal(report.totals[0].grossMinor, 36300); assert.equal(report.total, 1);
  assert.equal((await ccsDetail(e, before.id)).vehicle_id, 'vistos-test-2');
  const csv = await ccsCsv(e, new URLSearchParams()); assert.ok(csv.includes('"vistos-test-2"')); assert.ok(!csv.includes('"vistos-test-1"'));
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT vehicle_id FROM ccs_observations').get().vehicle_id, 'vistos-test-1');
  e.DB_CORE.db.prepare("UPDATE fleet_fuel_identity_assignments SET status='revoked',version=version+1 WHERE id='corrected-card-proof'").run();
  e.DB_CORE.db.prepare("UPDATE fleet_fuel_identity_scopes SET version=version+1 WHERE source='ccs' AND account_id=?").run(CCS_ACCOUNT);
  const revoked = await ccsReport(e, new URLSearchParams());
  assert.equal(revoked.rows[0].vehicle_id, null); assert.equal(revoked.groups.vehicles[0].key, null);
  assert.equal(revoked.totals[0].grossMinor, 36300); assert.equal(revoked.total, 1);
});

test('manual person confirmation never promotes an automatic vehicle and survives its later revocation', async () => {
  const e = env(), n = futureDue(); e.CCS_SOURCE_CONTRACT_JSON = sourceContract({}); documentedCard(e);
  await importOne(e, xlsx([fixture(n)]), n);
  const before = (await ccsReport(e, new URLSearchParams())).rows[0];
  const person = await resolveCcsObservation(e, { action: 'assign', id: before.id, expectedUpdatedAt: before.updated_at, driverId: 'driver-1', evidence: 'synthetic independent person confirmation' }, adminUser, n + 1);
  assert.equal(person.personIdentity.status, 'confirmed'); assert.equal(person.vehicleIdentity.status, 'matched');
  let payload = JSON.parse(e.DB_ARCHIVE.db.prepare('SELECT payload_json FROM ccs_observations').get().payload_json);
  assert.equal(payload.identityResolution.vehicle, undefined); const personProof = structuredClone(payload.identityResolution.person);
  e.DB_CORE.db.prepare("UPDATE fleet_fuel_identity_assignments SET status='revoked',version=version+1 WHERE id='card-proof'").run();
  const revoked = await ccsDetail(e, before.id); assert.equal(revoked.vehicle_id, null); assert.equal(revoked.driver_id, 'driver-1');
  const vehicle = await resolveCcsObservation(e, { action: 'assign', id: before.id, expectedUpdatedAt: person.updated_at, vehicleId: 'vistos-test-1', evidence: 'synthetic independent vehicle confirmation' }, adminUser, n + 2);
  assert.equal(vehicle.vehicleIdentity.status, 'confirmed'); assert.equal(vehicle.personIdentity.status, 'confirmed');
  payload = JSON.parse(e.DB_ARCHIVE.db.prepare('SELECT payload_json FROM ccs_observations').get().payload_json);
  assert.deepEqual(payload.identityResolution.person, personProof);
});

test('legacy row identity remains distinguishable when only the other branch is confirmed', async () => {
  const e = env(), n = futureDue(); await importOne(e, xlsx([fixture(n)]), n);
  e.DB_ARCHIVE.db.prepare("UPDATE ccs_observations SET vehicle_id='legacy-tcars-only',resolution_evidence='legacy documented selection'").run();
  const before = (await ccsReport(e, new URLSearchParams())).rows[0];
  assert.equal(before.vehicleIdentity.status, 'legacy_unverified');
  const result = await resolveCcsObservation(e, { action: 'assign', id: before.id, expectedUpdatedAt: before.updated_at, driverId: 'driver-1', evidence: 'synthetic person-only confirmation' }, adminUser, n + 1);
  assert.equal(result.vehicle_id, 'legacy-tcars-only'); assert.equal(result.vehicleIdentity.status, 'legacy_unverified');
  assert.equal(result.driver_id, 'driver-1'); assert.equal(result.personIdentity.status, 'confirmed');
});

test('a fresh heartbeat without its terminal outcome never borrows health from an older successful run', async () => {
  const e = env(), n = futureDue();
  await ccsScheduled({ cron: CCS_CRON, scheduledTime: n }, e, acquisition(xlsx([fixture(n)])), configuredSource);
  assert.equal((await ccsStatus(e, n)).scheduler.healthy, true);
  const next = new Date(n + 15 * 60000).toISOString();
  e.DB_ARCHIVE.db.prepare('UPDATE ccs_runner_state SET seen_at=?').run(next);
  const status = await ccsStatus(e, n + 15 * 60000);
  assert.equal(status.scheduler.verifiedRecent, true); assert.equal(status.scheduler.lastResultCurrent, false);
  assert.equal(status.scheduler.healthy, false); assert.equal(status.sourceConnected, false); assert.ok(status.lastSuccess);
});

function authenticatedCcs(e, user, params, body) {
  const request = new Request(`https://smart-odpady.ai/api/ccs${params ? '?' + params : ''}`, body ? { method: 'POST', headers: { Origin: 'https://smart-odpady.ai', 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  bindSmartConnectorActor(request, { userId: user.id, scopes: ['smart:read', 'smart:write'] });
  const core = e.DB_CORE;
  const authCore = { prepare(sql) {
    if (/\busers\b/i.test(sql) || sql.includes('SELECT id, user_id, manager_id FROM employee_cards')) return { all: async () => ({ success: true, results: [] }) };
    return core.prepare(sql);
  }, batch: statements => core.batch(statements) };
  const selected = { ...e, DB_CORE: authCore, AUTH_USERS_JSON: JSON.stringify([user]) };
  return (body ? onRequestPost : onRequestGet)({ request, env: selected });
}
test('CCS API honors explicit personal-data denial across report, detail, groups, filters and CSV', async () => {
  const e = env(), n = clock(), source = fixture(n); source[7] = 'SyntheticPrivatePerson'; source[9] = 'SyntheticPrivateNote';
  await importOne(e, xlsx([source]), n);
  e.DB_ARCHIVE.db.prepare("UPDATE ccs_observations SET driver_id='private-person-id',resolution_evidence='SyntheticPrivateEvidence',payload_json=json_set(payload_json,'$.identityResolution.person',json(?))")
    .run(JSON.stringify({ method: 'manual', targetId: 'private-person-id' }));
  const id = e.DB_ARCHIVE.db.prepare('SELECT id FROM ccs_observations').get().id;
  const reader = { id: 'ccs-restricted-reader', role: 'management', active: true, permissions: [{ moduleId: 'ccs-fuel', action: 'view_personal', allowed: false }] };
  for (const query of ['view=report', `view=detail&id=${id}`, 'view=csv']) {
    const response = await authenticatedCcs(e, reader, query);
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const secret of ['SyntheticPrivatePerson', 'SyntheticPrivateNote', 'SyntheticPrivateEvidence', 'private-person-id']) assert.ok(!text.includes(secret), `${query} leaked ${secret}`);
    if (query === 'view=report') { const report = JSON.parse(text); assert.equal(report.personalDataVisible, false); assert.deepEqual(report.groups.drivers, []); assert.equal(report.rows[0].personIdentity.status, 'restricted'); }
    if (query === 'view=csv') assert.ok(!text.includes('Osoba ID') && !text.includes('Jméno dle CCS'));
  }
  for (const query of ['view=report&driver=private-person-id', 'view=csv&driver=private-person-id', `view=correction&id=${id}`]) {
    assert.equal((await authenticatedCcs(e, reader, query)).status, 403);
  }
  assert.equal((await reportForUser(e, new URLSearchParams())).personalDataVisible, false);
  const allowed = await authenticatedCcs(e, adminUser, `view=detail&id=${id}`);
  assert.ok((await allowed.text()).includes('SyntheticPrivateEvidence'));
});

function revisionInput(e, { requestId = crypto.randomUUID(), evidence = 'synthetic confirmed provider revision', ...changes } = {}) {
  const receipt = e.DB_ARCHIVE.db.prepare('SELECT * FROM ccs_completed_periods ORDER BY to_date DESC LIMIT 1').get();
  return { action: 'revise_period', requestId, evidence, from: receipt.from_date, to: receipt.to_date, expectedFileHash: receipt.file_hash, expectedJobId: receipt.job_id, ...changes };
}
async function correctionFixture(e, n = clock()) {
  await importOne(e, xlsx([fixture(n)]), n);
  const original = (await ccsReport(e, new URLSearchParams())).rows[0];
  const changed = fixture(n); changed[18] = '400'; changed[19] = '84'; changed[20] = '484';
  const request = revisionInput(e);
  await enqueueCcsRevision(e, request, adminUser.id, n + 60000);
  const result = await runCcsQueue(e, { now: n + 60000 }, acquisition(xlsx([changed])));
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.inserted, 0); assert.equal(result.review, 1);
  const correction = (await ccsReport(e, new URLSearchParams())).rows.find(row => row.reason === 'review_source_correction');
  return { n, original, correction, request };
}
test('explicit monthly revision is idempotent and changed rows wait for review without adding costs', async () => {
  const e = env(), { n, original, correction, request } = await correctionFixture(e);
  assert.equal((await ccsReport(e, new URLSearchParams())).totals[0].grossMinor, 36300);
  assert.equal((await enqueueCcsRevision(e, request, adminUser.id, n + 120000)).alreadyCompleted, true);
  await assert.rejects(enqueueCcsRevision(e, { ...request, evidence: 'different decision same request id' }, adminUser.id, n + 120000), { code: 'ccs_revision_conflict' });
  let downloads = 0;
  assert.equal((await enqueueCcs(e, { now: n + 120000 })).alreadyCompleted, true);
  assert.equal((await runCcsQueue(e, { now: n + 120000 }, async () => { downloads++; })).status, 'idle');
  assert.equal(downloads, 0); assert.equal(e.objects.size, 2);
  const events = e.DB_ARCHIVE.db.prepare("SELECT detail_json FROM ccs_events WHERE action='period_revision_committed'").all();
  assert.equal(events.length, 1);
  const audit = JSON.parse(events[0].detail_json);
  assert.equal(audit.previousReceipt.fileHash, original.export_hash);
  assert.equal(audit.fileHash, correction.export_hash); assert.equal(audit.unchangedFile, false);
});
test('an unchanged requested revision retains one ledger file and preserves the prior receipt in audit', async () => {
  const e = env(), n = clock(), bytes = xlsx([fixture(n)]); await importOne(e, bytes, n);
  const request = revisionInput(e), baseline = request.expectedJobId;
  await enqueueCcsRevision(e, request, adminUser.id, n + 60000);
  const result = await runCcsQueue(e, { now: n + 60000 }, acquisition(bytes));
  assert.equal(result.status, 'succeeded'); assert.equal(result.inserted, 0); assert.equal(result.review, 0);
  assert.equal((await ccsReport(e, new URLSearchParams())).total, 1); assert.equal(e.objects.size, 1);
  const receipt = e.DB_ARCHIVE.db.prepare('SELECT * FROM ccs_completed_periods').get();
  assert.notEqual(receipt.job_id, baseline); assert.equal(receipt.file_hash, request.expectedFileHash);
  const audit = JSON.parse(e.DB_ARCHIVE.db.prepare("SELECT detail_json FROM ccs_events WHERE action='period_revision_committed'").get().detail_json);
  assert.equal(audit.unchangedFile, true); assert.equal(audit.previousReceipt.jobId, baseline);
});
test('concurrent revision delivery shares one request, while a different pending revision is rejected', async () => {
  const e = env(), n = clock(); await importOne(e, xlsx([fixture(n)]), n);
  const request = revisionInput(e);
  const results = await Promise.all([enqueueCcsRevision(e, request, adminUser.id, n + 60000), enqueueCcsRevision(e, request, adminUser.id, n + 60000)]);
  assert.equal(results.filter(result => result.requested).length, 1); assert.equal(results[0].jobId, results[1].jobId);
  await assert.rejects(enqueueCcsRevision(e, { ...request, requestId: crypto.randomUUID() }, adminUser.id, n + 60000), { code: 'ccs_revision_conflict' });
  assert.equal(e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='period_revision_requested'").get().n, 1);
  e.DB_ARCHIVE.db.prepare("UPDATE ccs_jobs SET status='blocked' WHERE id=?").run(results[0].jobId);
  await enqueueCcsRevision(e, { ...request, requestId: crypto.randomUUID() }, adminUser.id, n + 120000);
  await assert.rejects(enqueueCcsRevision(e, request, adminUser.id, n + 180000), { code: 'ccs_revision_conflict' });
  assert.equal(e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_jobs WHERE status='queued'").get().n, 1);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT status FROM ccs_jobs WHERE id=?').get(results[0].jobId).status, 'blocked');
});
test('changed receipt blocks a queued revision before any new source acquisition', async () => {
  const e = env(), n = clock(); await importOne(e, xlsx([fixture(n)]), n);
  await enqueueCcsRevision(e, revisionInput(e), adminUser.id, n + 60000);
  e.DB_ARCHIVE.db.prepare('UPDATE ccs_completed_periods SET file_hash=?').run('b'.repeat(64));
  let downloads = 0;
  const result = await runCcsQueue(e, { now: n + 60000 }, async () => { downloads++; });
  assert.equal(result.status, 'blocked'); assert.equal(result.code, 'ccs_revision_conflict'); assert.equal(downloads, 0);
  assert.equal((await ccsReport(e, new URLSearchParams())).total, 1);
});
test('a late revision-receipt failure rolls back the new ledger, audit and receipt before a safe retry', async () => {
  const e = env(), n = clock(); await importOne(e, xlsx([fixture(n)]), n);
  const request = revisionInput(e), changed = fixture(n); changed[9] = 'synthetic revised export note';
  await enqueueCcsRevision(e, request, adminUser.id, n + 60000);
  e.DB_ARCHIVE.db.exec("CREATE TRIGGER reject_revision_receipt BEFORE UPDATE ON ccs_completed_periods BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END");
  const first = await runCcsQueue(e, { now: n + 60000 }, acquisition(xlsx([changed])));
  assert.equal(first.status, 'retry');
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT job_id FROM ccs_completed_periods').get().job_id, request.expectedJobId);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_exports').get().n, 1);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n, 1);
  assert.equal(e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='period_revision_committed'").get().n, 0);
  e.DB_ARCHIVE.db.exec('DROP TRIGGER reject_revision_receipt');
  assert.equal((await runCcsQueue(e, { now: n + 16 * 60000 }, acquisition(xlsx([changed])))).status, 'succeeded');
  assert.equal((await ccsReport(e, new URLSearchParams())).totals[0].grossMinor, 36300);
});
test('lost revision-request and final-publication replies are recovered from their exact receipts', async () => {
  const e = env(), n = clock(); await importOne(e, xlsx([fixture(n)]), n);
  const request = revisionInput(e), original = e.DB_ARCHIVE.batch.bind(e.DB_ARCHIVE); let requestLost = false, commitLost = false;
  e.DB_ARCHIVE.batch = async statements => {
    const result = await original(statements);
    if (!requestLost && e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='period_revision_requested'").get().n) { requestLost = true; throw new Error('synthetic request reply lost'); }
    if (!commitLost && e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='period_revision_committed'").get().n) { commitLost = true; throw new Error('synthetic revision commit reply lost'); }
    return result;
  };
  assert.equal((await enqueueCcsRevision(e, request, adminUser.id, n + 60000)).status, 'queued');
  const changed = fixture(n); changed[9] = 'synthetic revised export';
  assert.equal((await runCcsQueue(e, { now: n + 60000 }, acquisition(xlsx([changed])))).status, 'succeeded');
  assert.equal((await ccsReport(e, new URLSearchParams())).total, 2);
  assert.equal((await ccsReport(e, new URLSearchParams())).totals[0].grossMinor, 36300);
  assert.equal(e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='period_revision_committed'").get().n, 1);
});
test('source correction cannot be accepted as another purchase; replacement is atomic and keeps manual identity', async () => {
  const e = env(), { n, original, correction } = await correctionFixture(e);
  const assigned = await resolveCcsObservation(e, { action: 'assign', id: original.id, expectedUpdatedAt: original.updated_at, driverId: 'driver-1', evidence: 'synthetic independently confirmed person' }, adminUser, n + 60001);
  await assert.rejects(resolveCcsObservation(e, { action: 'accept_new', id: correction.id, expectedUpdatedAt: correction.updated_at, evidence: 'synthetic corrected receipt' }, adminUser), { code: 'ccs_correction_requires_replacement' });
  const preview = await ccsCorrectionPreview(e, correction.id, assigned.id, adminUser);
  assert.equal(preview.candidates[0].gross_minor, 36300); assert.equal(preview.correction.gross_minor, 48400);
  const input = { action: 'replace', requestId: crypto.randomUUID(), id: correction.id, targetId: assigned.id, expectedUpdatedAt: correction.updated_at, expectedTargetUpdatedAt: assigned.updated_at, evidence: 'synthetic corrected receipt replaces original' };
  const before = e.DB_ARCHIVE.db.prepare('SELECT payload_json FROM ccs_observations WHERE id=?').get(assigned.id).payload_json;
  const result = await resolveCcsObservation(e, input, adminUser, n + 60002);
  assert.equal(result.state, 'accepted'); assert.equal(result.driver_id, 'driver-1'); assert.equal(result.personIdentity.status, 'confirmed');
  assert.equal(result.correctionResolution.replayed, false);
  const report = await ccsReport(e, new URLSearchParams());
  assert.equal(report.total, 2); assert.equal(report.totals[0].grossMinor, 48400); assert.equal(report.totals[0].count, 1);
  const replaced = e.DB_ARCHIVE.db.prepare('SELECT * FROM ccs_observations WHERE id=?').get(assigned.id);
  assert.equal(replaced.state, 'duplicate'); assert.equal(replaced.linked_to, correction.id); assert.equal(replaced.payload_json, before);
  assert.equal((await resolveCcsObservation(e, input, adminUser, n + 60003)).correctionResolution.replayed, true);
  assert.equal(e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='correction_replaced'").get().n, 1);
  assert.equal(e.objects.size, 2);
});
test('both correction versions are checked and a failed final audit rolls back both rows', async () => {
  const e = env(), { n, original, correction } = await correctionFixture(e);
  const input = { action: 'replace', requestId: crypto.randomUUID(), id: correction.id, targetId: original.id, expectedUpdatedAt: correction.updated_at, expectedTargetUpdatedAt: original.updated_at, evidence: 'synthetic two-receipt comparison' };
  for (const changed of [{ expectedUpdatedAt: '2020-01-01T00:00:00.000Z' }, { expectedTargetUpdatedAt: '2020-01-01T00:00:00.000Z' }]) {
    await assert.rejects(resolveCcsObservation(e, { ...input, ...changed }, adminUser, n + 60002), { code: 'ccs_resolution_conflict' });
  }
  e.DB_ARCHIVE.db.exec("CREATE TRIGGER reject_correction_audit BEFORE INSERT ON ccs_events WHEN NEW.action='correction_replaced' BEGIN SELECT RAISE(ABORT,'synthetic final audit failure'); END");
  await assert.rejects(resolveCcsObservation(e, input, adminUser, n + 60002));
  assert.equal((await ccsReport(e, new URLSearchParams())).totals[0].grossMinor, 36300);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT state FROM ccs_observations WHERE id=?').get(original.id).state, 'accepted');
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT state FROM ccs_observations WHERE id=?').get(correction.id).state, 'review');
  assert.equal(e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='correction_replaced'").get().n, 0);
});
test('lost correction commit response is read back by request ID without a second financial change', async () => {
  const e = env(), { n, original, correction } = await correctionFixture(e);
  const batch = e.DB_ARCHIVE.batch.bind(e.DB_ARCHIVE); let lost = false;
  e.DB_ARCHIVE.batch = async statements => { const result = await batch(statements); if (!lost && e.DB_ARCHIVE.db.prepare("SELECT COUNT(*) n FROM ccs_events WHERE action='correction_replaced'").get().n) { lost = true; throw new Error('synthetic reply lost'); } return result; };
  const input = { action: 'replace', requestId: crypto.randomUUID(), id: correction.id, targetId: original.id, expectedUpdatedAt: correction.updated_at, expectedTargetUpdatedAt: original.updated_at, evidence: 'synthetic corrected transaction' };
  const result = await resolveCcsObservation(e, input, adminUser, n + 60002);
  assert.equal(result.correctionResolution.replayed, true); assert.equal((await ccsReport(e, new URLSearchParams())).totals[0].grossMinor, 48400);
});
if (process.env.CCS_TEST_XLSX && process.env.CCS_TEST_EXPECTED_JSON) test('private export matches supplied control totals; repeat period does not redownload',async()=>{
  const e=env(),bytes=new Uint8Array(readFileSync(process.env.CCS_TEST_XLSX)),expected=JSON.parse(readFileSync(process.env.CCS_TEST_EXPECTED_JSON)),n=clock();
  const matrix=await readCcsXlsx(bytes);e.CCS_ACCOUNT_ID=expected.account;assert.equal(matrix.length,expected.rows+1);assert.equal(new Set(matrix.slice(1).map(r=>r[6])).size,expected.cards);
  const dates=matrix.slice(1).map(r=>{const [d,m,y]=r[4].split('.');return `${y}-${m}-${d}`;}).sort();
  const period={from:expected.from||dates[0],to:expected.to||dates.at(-1)};
  const result=await importOne(e,bytes,n,period);assert.equal(result.inserted,expected.rows);const r=await ccsReport(e,new URLSearchParams());
  assert.equal(r.totals[0].grossMinor,expected.grossMinor);assert.equal(r.totals[0].netMinor,expected.netMinor);assert.equal(r.totals[0].vatMinor,expected.vatMinor);
  assert.equal((await importOne(e,bytes,n+60001,period)).inserted,0);
});
