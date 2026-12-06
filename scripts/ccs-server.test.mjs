import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { CCS_HEADERS } from '../functions/_lib/ccs-import.js';
import { readCcsXlsx } from '../functions/_lib/ccs-xlsx.js';
import { CCS_SCHEMA, CCS_MONTHLY_SCHEMA, CCS_CRON, CCS_RECOVERY_CRON, CCS_BLOCKER, ccsWindow, nextCcsRun, enqueueCcs, runCcsQueue, ccsStatus, ccsScheduled, ingestCcsExport } from '../functions/_lib/ccs-store.js';
import { ccsMonthlyDue } from '../functions/_lib/ccs-monthly.js';
import { ccsReport, ccsDetail, resolveCcsObservation, saveCcsCardAssignment, ccsCsvCell } from '../functions/_lib/ccs-report.js';
import { onRequestGet, onRequestPost } from '../functions/api/ccs/index.js';
import { bindSmartConnectorActor } from '../functions/_lib/smart-connector-actor.js';
const CCS_ACCOUNT = 'D000001';
class D1 {
  constructor() { this.db = new DatabaseSync(':memory:'); this.pendingBatch = Promise.resolve(); }
  prepare(sql) { const self = this; const stmt = args => ({ bind: (...next) => stmt(next), all: async () => ({ results:self.db.prepare(sql).all(...args) }), first: async () => self.db.prepare(sql).get(...args) || null, run: async () => ({ meta:self.db.prepare(sql).run(...args) }) }); return stmt([]); }
  batch(statements) {
    const task = this.pendingBatch.then(async () => { this.db.exec('BEGIN'); try { const out = []; for (const s of statements) out.push(await s.run()); this.db.exec('COMMIT'); return out; } catch (e) { this.db.exec('ROLLBACK'); throw e; } });
    this.pendingBatch = task.catch(() => {}); return task;
  }
}
function env() {
  const archive = new D1(), core = new D1(); archive.db.exec([...CCS_SCHEMA, ...CCS_MONTHLY_SCHEMA].join(';'));
  core.db.exec(`CREATE TABLE fleet_vehicle_external_aliases(id TEXT PRIMARY KEY,vehicle_id TEXT,external_system TEXT,external_key TEXT UNIQUE,normalized_license_plate TEXT,status TEXT,match_method TEXT,confidence TEXT,valid_from TEXT,valid_to TEXT,metadata_json TEXT,created_at TEXT,updated_at TEXT); CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,role TEXT); INSERT INTO users VALUES('driver-1','Test řidič','ridic'); INSERT INTO fleet_vehicle_external_aliases(id,vehicle_id,external_system,external_key,status,metadata_json) VALUES('master','vehicle-1','vistos','vehicle-1','active','{}');`);
  const objects = new Map(); return { CCS_ACCOUNT_ID:CCS_ACCOUNT, DB_ARCHIVE:archive, DB_CORE:core, R2_ARCHIVE:{ put:async (k,v) => objects.set(k,v), get:async k => objects.has(k) ? { arrayBuffer:async () => objects.get(k).slice().buffer } : null }, objects };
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
  await assert.rejects(ingestCcsExport(e,job,'dead',proof,n),/CHECK constraint failed/);
  assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n,1);
});
test('concurrent runner returns busy, queued request is not duplicated',async () => { const e=env(),n=clock(); await enqueueCcs(e,{now:n}); await enqueueCcs(e,{now:n+60000}); assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_jobs').get().n,1); e.DB_ARCHIVE.db.prepare('INSERT INTO ccs_leases VALUES(?,?,?)').run(CCS_ACCOUNT,'other',new Date(n+600000).toISOString()); assert.equal((await runCcsQueue(e,{now:n})).status,'busy'); });
test('archive readback failure leaves no partially imported rows',async () => { const e=env();e.R2_ARCHIVE.get=async()=>null;const r=await importOne(e);assert.equal(r.status,'retry');assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_exports').get().n,0);assert.equal(e.DB_ARCHIVE.db.prepare('SELECT COUNT(*) n FROM ccs_observations').get().n,0); });
test('manual identity uses existing records, proof and optimistic version',async () => { const e=env();await importOne(e);const r=(await ccsReport(e,new URLSearchParams())).rows[0]; const input={action:'assign',id:r.id,expectedUpdatedAt:r.updated_at,vehicleId:'vehicle-1',driverId:'driver-1',evidence:'signed dated assignment document'}; const saved=await resolveCcsObservation(e,input,'admin',Date.parse(r.updated_at)+10);assert.equal(saved.vehicle_id,'vehicle-1');assert.equal(saved.driver_id,'driver-1');await assert.rejects(resolveCcsObservation(e,input,'admin'));await assert.rejects(resolveCcsObservation(e,{...input,expectedUpdatedAt:saved.updated_at,vehicleId:'invented'},'admin')); });
test('card history prevents overlapping reassignment and preserves existing aliases',async () => { const e=env(),input={cardId:fixture()[6],vehicleId:'vehicle-1',validFrom:'2026-01-01T00:00:00Z',validTo:'2026-10-01T00:00:00Z',evidence:'historical assignment signed'};await saveCcsCardAssignment(e,input,'admin');await assert.rejects(saveCcsCardAssignment(e,{...input,validFrom:'2026-09-30T00:00:00Z'},'admin'));await saveCcsCardAssignment(e,{...input,validFrom:'2026-10-01T00:00:00Z',validTo:null},'admin');assert.equal(e.DB_CORE.db.prepare('SELECT COUNT(*) n FROM fleet_vehicle_external_aliases').get().n,3); });
test('manual review preserves both observations, only accepted costs count',async()=>{const e=env();await importOne(e,xlsx([fixture(),fixture()]));const r=(await ccsReport(e,new URLSearchParams())).rows; const base={evidence:'Reviewed separate receipts'};const first=await resolveCcsObservation(e,{...base,id:r[0].id,expectedUpdatedAt:r[0].updated_at,action:'accept_new'},'admin');await resolveCcsObservation(e,{...base,id:r[1].id,expectedUpdatedAt:r[1].updated_at,action:'duplicate',targetId:first.id},'admin');const report=await ccsReport(e,new URLSearchParams());assert.equal(report.total,2);assert.equal(report.totals[0].grossMinor,36300);assert.equal(report.pendingReview,0); });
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
test('750 source rows commit; 751 preserve the unfinished period and are blocked',async()=>{
  const n=futureDue();
  for(const count of [750,751]){
    const e=env(),input=Array.from({length:count},(_,i)=>{const r=fixture(n);r[6]=(7000000000000000001n+BigInt(i)).toString();return r;});
    const result=await importOne(e,xlsx(input),n);assert.equal(result.status,count===750?'succeeded':'blocked');
    if(count===751){assert.equal(result.code,'ccs_batch_requires_smaller_window');assert.equal((await ccsStatus(e,n)).lastSuccess,null);assert.equal(e.objects.size,0);}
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
if (process.env.CCS_TEST_XLSX && process.env.CCS_TEST_EXPECTED_JSON) test('private export matches supplied control totals; repeat period does not redownload',async()=>{
  const e=env(),bytes=new Uint8Array(readFileSync(process.env.CCS_TEST_XLSX)),expected=JSON.parse(readFileSync(process.env.CCS_TEST_EXPECTED_JSON)),n=clock();
  const matrix=await readCcsXlsx(bytes);e.CCS_ACCOUNT_ID=expected.account;assert.equal(matrix.length,expected.rows+1);assert.equal(new Set(matrix.slice(1).map(r=>r[6])).size,expected.cards);
  const dates=matrix.slice(1).map(r=>{const [d,m,y]=r[4].split('.');return `${y}-${m}-${d}`;}).sort();
  const period={from:expected.from||dates[0],to:expected.to||dates.at(-1)};
  const result=await importOne(e,bytes,n,period);assert.equal(result.inserted,expected.rows);const r=await ccsReport(e,new URLSearchParams());
  assert.equal(r.totals[0].grossMinor,expected.grossMinor);assert.equal(r.totals[0].netMinor,expected.netMinor);assert.equal(r.totals[0].vatMinor,expected.vatMinor);
  assert.equal((await importOne(e,bytes,n+60001,period)).inserted,0);
});
