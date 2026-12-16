import { getArchiveDatabase, getCoreDatabase } from './databases.js';
import { normalizeCcsMatrix, planCcsImport } from './ccs-import.js';
import { readCcsXlsx } from './ccs-xlsx.js';
import { ccsFailure, ccsPhase, ccsSafeRunnerResult, ccsSanitizedError } from './ccs-diagnostics.js';
import { CCS_EXPORT_MAX_ROWS, CCS_EXPORT_MAX_BYTES, CCS_ATOMIC_ROW_LIMIT, CCS_STAGING_ROWS_PER_STATEMENT, CCS_STAGING_BATCH_ROWS, CCS_STAGING_BATCH_BYTES, CCS_STAGING_MAX_ROW_BYTES, CCS_STAGING_MAX_PLAN_BYTES } from './ccs-limits.js';
import { readCcsSourceContract, applyCcsSourceContract, ccsContractEvidence } from './ccs-source-contract.js';
import { loadFuelIdentityAssignments, resolveFuelIdentityAt } from './fleet-fuel-identities.js';
import { loadCcsRevision, ccsPeriodReceipt, ccsRevisionMatchesReceipt, ccsRevisionCommitStatements } from './ccs-revisions.js';
import { CCS_CRON, CCS_RECOVERY_CRON, CCS_MONTHLY_SCHEDULE, ccsWindow, nextCcsRun, ccsPeriodJobId, nextCcsUnrequestedMonth } from './ccs-monthly.js';
export { CCS_CRON, CCS_RECOVERY_CRON, CCS_MONTHLY_SCHEDULE, ccsWindow, nextCcsRun } from './ccs-monthly.js';
export function ccsAccount(env) {
  if (!/^D[0-9]{6}$/.test(env.CCS_ACCOUNT_ID || '')) throw ccsError('ccs_account_not_configured');
  return env.CCS_ACCOUNT_ID;
}
export const CCS_BLOCKER = 'ccs_automatic_channel_not_verified';
export const CCS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ccs_state (account TEXT PRIMARY KEY, last_success TEXT, covered_to TEXT, last_backfill TEXT, scheduler_seen TEXT, last_error TEXT, failure_since TEXT)`,
  `CREATE TABLE IF NOT EXISTS ccs_jobs (id TEXT PRIMARY KEY, account TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','running','retry','blocked','succeeded')), created_at TEXT NOT NULL, due_at TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_until TEXT, from_date TEXT NOT NULL, to_date TEXT NOT NULL, finished_at TEXT, error_code TEXT, loaded INTEGER NOT NULL DEFAULT 0, inserted INTEGER NOT NULL DEFAULT 0, review INTEGER NOT NULL DEFAULT 0, file_hash TEXT)`,
  `CREATE INDEX IF NOT EXISTS ccs_jobs_due ON ccs_jobs(account,status,due_at)`,
  `CREATE TABLE IF NOT EXISTS ccs_leases (account TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ccs_fence_checks (id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid=1))`,
  `CREATE TABLE IF NOT EXISTS ccs_exports (hash TEXT PRIMARY KEY, account TEXT NOT NULL, object_key TEXT NOT NULL, received_at TEXT NOT NULL, row_count INTEGER NOT NULL, totals_json TEXT NOT NULL, from_date TEXT NOT NULL, to_date TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ccs_observations (id TEXT PRIMARY KEY, account TEXT NOT NULL, export_hash TEXT NOT NULL, source_row INTEGER NOT NULL, day TEXT NOT NULL, card TEXT NOT NULL, plate TEXT NOT NULL, product TEXT NOT NULL, driver_label TEXT, currency TEXT, gross_minor INTEGER NOT NULL, payload_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('accepted','review','duplicate')), reason TEXT NOT NULL, linked_to TEXT, vehicle_id TEXT, driver_id TEXT, resolution_evidence TEXT, updated_at TEXT NOT NULL, UNIQUE(export_hash,source_row), FOREIGN KEY(export_hash) REFERENCES ccs_exports(hash))`,
  `CREATE INDEX IF NOT EXISTS ccs_observations_period ON ccs_observations(account,day,state)`,
  `CREATE TABLE IF NOT EXISTS ccs_events (id TEXT PRIMARY KEY, account TEXT NOT NULL, created_at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL, detail_json TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ccs_alerts (account TEXT PRIMARY KEY, since_at TEXT NOT NULL, last_seen TEXT NOT NULL, code TEXT NOT NULL, resolved_at TEXT)`
];
export const CCS_MONTHLY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ccs_runner_state (account TEXT PRIMARY KEY, seen_at TEXT NOT NULL, source_configured INTEGER NOT NULL CHECK(source_configured IN (0,1)), channel TEXT, setup_reason TEXT)`,
  `CREATE TABLE IF NOT EXISTS ccs_completed_periods (account TEXT NOT NULL, from_date TEXT NOT NULL, to_date TEXT NOT NULL, job_id TEXT NOT NULL, file_hash TEXT NOT NULL, completed_at TEXT NOT NULL, evidence_json TEXT NOT NULL, PRIMARY KEY(account,from_date,to_date))`,
  `CREATE INDEX IF NOT EXISTS ccs_jobs_period ON ccs_jobs(account,from_date,to_date,status)`,
  `CREATE INDEX IF NOT EXISTS ccs_events_account_action_time ON ccs_events(account,action,created_at)`
];
export const CCS_STAGING_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ccs_import_staging (job_id TEXT NOT NULL, account TEXT NOT NULL, export_hash TEXT NOT NULL, lease_owner TEXT NOT NULL, source_row INTEGER NOT NULL, payload_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('accepted','review')), vehicle_id TEXT, PRIMARY KEY(job_id,export_hash,source_row))`,
  `CREATE INDEX IF NOT EXISTS ccs_import_staging_owner ON ccs_import_staging(account,job_id,export_hash,lease_owner)`
];
export const ccsError = code => Object.assign(new Error(code), { code });
const iso = ms => new Date(ms).toISOString();
const id = () => crypto.randomUUID();
const rows = async stmt => (await stmt.all()).results || [];
const json = s => JSON.parse(s || '{}');
export async function ccsHash(bytes) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join(''); }
export async function enqueueCcs(env, { now = Date.now(), trigger = 'manual', actor = 'system', from, to } = {}) {
  const CCS_ACCOUNT = ccsAccount(env), db = getArchiveDatabase(env), at = iso(now);
  if (!['manual', 'scheduled'].includes(trigger)) throw ccsError('ccs_invalid_period');
  const window = ccsWindow(null, now, { from, to }), jobId = ccsPeriodJobId(CCS_ACCOUNT, window);
  const completed = await db.prepare('SELECT job_id FROM ccs_completed_periods WHERE account=? AND from_date=? AND to_date=?').bind(CCS_ACCOUNT, window.from, window.to).first();
  if (completed) return { requested: false, alreadyCompleted: true, jobId: completed.job_id, status: 'succeeded', from: window.from, to: window.to };
  const select = () => db.prepare(`SELECT id,status FROM ccs_jobs WHERE account=? AND from_date=? AND to_date=? ORDER BY CASE status WHEN 'succeeded' THEN 0 WHEN 'running' THEN 1 WHEN 'retry' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END,CASE WHEN id=? THEN 0 ELSE 1 END,created_at,id LIMIT 1`).bind(CCS_ACCOUNT, window.from, window.to, jobId).first();
  const existing = await select();
  let changed = false;
  if (existing && !['running', 'succeeded'].includes(existing.status) && trigger === 'manual' && from !== undefined && !window.month && existing.id !== jobId) {
    // Keep the old audit record and range intact. Explicit approval creates the
    // canonical executable range job rather than repeatedly reviving a legacy ID.
    const result = await db.batch([
      db.prepare(`UPDATE ccs_jobs SET status='blocked',finished_at=?,error_code='ccs_legacy_window_requires_review' WHERE id=? AND account=? AND status IN ('queued','retry','blocked')`).bind(at, existing.id, CCS_ACCOUNT),
      db.prepare(`INSERT OR IGNORE INTO ccs_jobs(id,account,trigger,status,created_at,due_at,from_date,to_date) SELECT ?,?,'manual','queued',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ccs_jobs WHERE account=? AND from_date=? AND to_date=? AND status<>'blocked')`).bind(jobId, CCS_ACCOUNT, at, at, window.from, window.to, CCS_ACCOUNT, window.from, window.to),
      db.prepare(`INSERT INTO ccs_events SELECT ?,?,?,?,?,?,? WHERE changes()>0`).bind(id(), CCS_ACCOUNT, at, actor, 'sync_requested', jobId, JSON.stringify({ trigger, from: window.from, to: window.to, supersedesLegacyJobId: existing.id }))
    ]);
    changed = result[1].meta.changes === 1;
  } else if (existing && ['blocked', 'queued', 'retry'].includes(existing.status) && trigger === 'manual') {
    const result = await db.batch([
      db.prepare(`UPDATE ccs_jobs SET status='queued',trigger='manual',due_at=?,finished_at=NULL,error_code=NULL,owner=NULL,lease_until=NULL WHERE id=? AND account=? AND status IN ('blocked','queued','retry')`).bind(at, existing.id, CCS_ACCOUNT),
      db.prepare(`INSERT INTO ccs_events SELECT ?,?,?,?,?,?,? WHERE changes()>0`).bind(id(), CCS_ACCOUNT, at, actor, 'sync_requeued', existing.id, JSON.stringify({ trigger, from: window.from, to: window.to }))
    ]);
    changed = result[0].meta.changes === 1;
  } else if (!existing) {
    const result = await db.batch([
      db.prepare(`INSERT OR IGNORE INTO ccs_state(account) VALUES(?)`).bind(CCS_ACCOUNT),
      db.prepare(`INSERT OR IGNORE INTO ccs_jobs(id,account,trigger,status,created_at,due_at,from_date,to_date) SELECT ?,?,?,'queued',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ccs_jobs WHERE account=? AND from_date=? AND to_date=?)`).bind(jobId, CCS_ACCOUNT, trigger, at, at, window.from, window.to, CCS_ACCOUNT, window.from, window.to),
      db.prepare(`INSERT INTO ccs_events SELECT ?,?,?,?,?,?,? WHERE changes()>0`).bind(id(), CCS_ACCOUNT, at, actor, 'sync_requested', jobId, JSON.stringify({ trigger, from: window.from, to: window.to }))
    ]);
    changed = result[1].meta.changes === 1;
  }
  const actual = await select();
  if (!actual) throw ccsError('ccs_sync_failed');
  return { requested: changed, alreadyCompleted: actual.status === 'succeeded', jobId: actual.id, status: actual.status, from: window.from, to: window.to };
}
async function acquireLease(db, now, CCS_ACCOUNT) {
  const owner = id();
  const result = await db.prepare(`INSERT INTO ccs_leases(account,owner,expires_at) VALUES(?,?,?) ON CONFLICT(account) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE ccs_leases.expires_at<=?`).bind(CCS_ACCOUNT, owner, iso(now + 10 * 60000), iso(now)).run();
  return result.meta.changes === 1 ? owner : null;
}
function fence(db, owner, now, CCS_ACCOUNT, jobId = null) {
  const check = id(); return [db.prepare(`INSERT INTO ccs_fence_checks VALUES(?,(SELECT COUNT(*) FROM ccs_leases WHERE account=? AND owner=? AND expires_at>? AND (? IS NULL OR EXISTS(SELECT 1 FROM ccs_jobs WHERE id=? AND account=? AND owner=? AND status='running'))))`).bind(check, CCS_ACCOUNT, owner, iso(now), jobId, jobId, CCS_ACCOUNT, owner), db.prepare('DELETE FROM ccs_fence_checks WHERE id=?').bind(check)];
}
export async function loadCcsAliases(env) {
  const found = await rows(getCoreDatabase(env).prepare(`SELECT * FROM fleet_vehicle_external_aliases WHERE external_system='ccs_card' AND status IN ('active','historical')`));
  return found.map(a => { let meta = {}; try { meta = json(a.metadata_json); } catch {} return { id: a.id, accountId: meta.accountId, system: 'ccs_card', key: meta.cardId, vehicleId: a.vehicle_id, driverId: meta.driverId || null, verified: meta.historicalIdentityVerified === true, sourceEvidenceId: meta.sourceEvidenceId, validFrom: a.valid_from, validTo: a.valid_to }; });
}
// The production path deliberately has no guessed CCS endpoint or copied browser session.
export async function acquireCcsExport() { throw ccsError(CCS_BLOCKER); }
function verifiedSourceEvidence(acquisition, job, account, normalized) {
  const evidence = acquisition.evidence;
  if (!evidence || evidence.account !== account || evidence.from !== job.from_date || evidence.to !== job.to_date ||
      !Number.isSafeInteger(evidence.rowCount) || evidence.rowCount < 0 || !Number.isSafeInteger(evidence.grossMinor)) throw ccsError('ccs_export_evidence_invalid');
  const currencies = [...new Set(normalized.map(row => row.currency))];
  const currency = evidence.currency ?? (currencies.length === 1 ? currencies[0] : null);
  const grossMinor = normalized.reduce((sum, row) => sum + row.grossMinor, 0);
  if (evidence.rowCount !== normalized.length || !Number.isSafeInteger(grossMinor) || evidence.grossMinor !== grossMinor ||
      (normalized.length && (currencies.length !== 1 || !currency || currency !== currencies[0])) ||
      (currency !== null && !/^[A-Z]{3}$/.test(currency))) throw ccsError('ccs_export_totals_mismatch');
  // Only these fixed proof fields are persisted. Provider HTML, login responses,
  // cookies and incidental acquisition properties must never enter the audit.
  return { providerTotalsVerified: true, account, from: job.from_date, to: job.to_date, rowCount: evidence.rowCount, grossMinor: evidence.grossMinor, currency };
}

const acceptedCcsRow = row => row.action === 'stage_new' && row.currency && !row.warnings.includes('correction_or_transaction_type_requires_review');

async function stageCcsPlan(db, plan, job, owner, hash, now, account) {
  // Staging is private to this exact lease. A partial attempt can never enter a
  // report; a retry replaces every row before publishing under its new owner.
  const encoder = new TextEncoder();
  let bytes = 0;
  const staged = plan.rows.map(row => {
    const payload = JSON.stringify(row), size = encoder.encode(payload).length;
    bytes += size;
    if (size > CCS_STAGING_MAX_ROW_BYTES || bytes > CCS_STAGING_MAX_PLAN_BYTES) throw ccsError('ccs_batch_requires_smaller_window');
    return { row, payload, size };
  });
  // Keep failed attempts bounded even if the provider revises the file between
  // retries. These are unpublished temporary rows, never original exports or
  // completed ledger observations, and only the active job owner may clear them.
  await ccsPhase('staging', () => db.batch([
    ...fence(db, owner, Math.max(now, Date.now()), account, job.id),
    db.prepare('DELETE FROM ccs_import_staging WHERE account=? AND job_id=?').bind(account, job.id)
  ]));
  let offset = 0;
  while (offset < staged.length) {
    const chunk = []; let chunkBytes = 0;
    while (offset < staged.length && chunk.length < CCS_STAGING_BATCH_ROWS && chunkBytes + staged[offset].size <= CCS_STAGING_BATCH_BYTES) {
      chunkBytes += staged[offset].size; chunk.push(staged[offset++]);
    }
    const writes = [];
    for (let index = 0; index < chunk.length; index += CCS_STAGING_ROWS_PER_STATEMENT) {
      const slice = chunk.slice(index, index + CCS_STAGING_ROWS_PER_STATEMENT);
      const values = slice.flatMap(({ row, payload }) => [job.id, account, hash, owner, row.sourceRow, payload, acceptedCcsRow(row) ? 'accepted' : 'review', row.vehicleId || null]);
      writes.push(db.prepare(`INSERT INTO ccs_import_staging(job_id,account,export_hash,lease_owner,source_row,payload_json,state,vehicle_id) VALUES ${slice.map(() => '(?,?,?,?,?,?,?,?)').join(',')} ON CONFLICT(job_id,export_hash,source_row) DO UPDATE SET account=excluded.account,lease_owner=excluded.lease_owner,payload_json=excluded.payload_json,state=excluded.state,vehicle_id=excluded.vehicle_id`).bind(...values));
    }
    await ccsPhase('staging', () => db.batch([...fence(db, owner, Math.max(now, Date.now()), account, job.id), ...writes]));
  }
}

function stagedPublication(db, job, owner, hash, at, account, evidence) {
  const complete = id(), published = id();
  return [
    db.prepare(`INSERT INTO ccs_fence_checks(id,valid) SELECT ?,CASE WHEN COUNT(*)=? AND MIN(source_row)=2 AND MAX(source_row)=? AND SUM(json_extract(payload_json,'$.grossMinor'))=? THEN 1 ELSE 0 END FROM ccs_import_staging WHERE account=? AND job_id=? AND export_hash=? AND lease_owner=?`).bind(complete, evidence.rowCount, evidence.rowCount + 1, evidence.grossMinor, account, job.id, hash, owner),
    db.prepare(`INSERT INTO ccs_observations(id,account,export_hash,source_row,day,card,plate,product,driver_label,currency,gross_minor,payload_json,state,reason,vehicle_id,updated_at) SELECT export_hash||':'||source_row,account,export_hash,source_row,json_extract(payload_json,'$.time.date'),json_extract(payload_json,'$.cardId'),json_extract(payload_json,'$.plate'),json_extract(payload_json,'$.product'),json_extract(payload_json,'$.driverLabel'),json_extract(payload_json,'$.currency'),json_extract(payload_json,'$.grossMinor'),payload_json,state,json_extract(payload_json,'$.action'),vehicle_id,? FROM ccs_import_staging WHERE account=? AND job_id=? AND export_hash=? AND lease_owner=? ORDER BY source_row`).bind(at, account, job.id, hash, owner),
    db.prepare(`INSERT INTO ccs_fence_checks(id,valid) VALUES(?,CASE WHEN changes()=? THEN 1 ELSE 0 END)`).bind(published, evidence.rowCount),
    db.prepare('DELETE FROM ccs_fence_checks WHERE id IN (?,?)').bind(complete, published),
    db.prepare('DELETE FROM ccs_import_staging WHERE account=? AND job_id=?').bind(account, job.id)
  ];
}
export async function ingestCcsExport(env, job, owner, acquisition, now = Date.now()) {
  const CCS_ACCOUNT = ccsAccount(env), db = getArchiveDatabase(env), at = iso(now);
  const revision = await ccsPhase('period_check', () => loadCcsRevision(db, CCS_ACCOUNT, job));
  const baseline = revision ? await ccsPhase('period_check', () => ccsPeriodReceipt(db, CCS_ACCOUNT, job.from_date, job.to_date)) : null;
  if (revision && !ccsRevisionMatchesReceipt(revision, baseline)) throw ccsError('ccs_revision_conflict');
  if (!(acquisition?.bytes instanceof Uint8Array) || acquisition.format !== 'xlsx' || acquisition.from !== job.from_date || acquisition.to !== job.to_date || acquisition.complete !== true) throw ccsError('ccs_incomplete_export');
  if (!env.R2_ARCHIVE) throw ccsError('ccs_archive_unavailable');
  const bytes = acquisition.bytes;
  if (bytes.length > CCS_EXPORT_MAX_BYTES) throw ccsError('ccs_batch_requires_smaller_window');
  const hash = await ccsHash(bytes);
  const matrix = await readCcsXlsx(bytes);
  if (matrix.length > CCS_EXPORT_MAX_ROWS + 1) throw ccsError('ccs_batch_requires_smaller_window');
  // The reader has already validated the exact header. A header-only export
  // still needs independent account/period/count/amount proof from the source.
  const normalized = matrix.length === 1 ? [] : normalizeCcsMatrix(matrix, { expectedAccount: CCS_ACCOUNT, sourceFormat: 'xlsx' });
  const evidence = verifiedSourceEvidence(acquisition, job, CCS_ACCOUNT, normalized);
  if (normalized.some(r => r.time.date < job.from_date || r.time.date > job.to_date)) throw ccsError('ccs_export_outside_window');
  const contract = readCcsSourceContract(env, CCS_ACCOUNT);
  for (const row of normalized) applyCcsSourceContract(row, contract);
  evidence.sourceContract = ccsContractEvidence(normalized, contract, job);
  const previous = await db.prepare('SELECT * FROM ccs_exports WHERE hash=? AND account=?').bind(hash, CCS_ACCOUNT).first();
  let loaded = normalized.length, inserted = 0, review = 0;
  const statements = [];
  if (!previous) {
    const old = await rows(db.prepare(`SELECT payload_json FROM ccs_observations WHERE account=? AND day>=? AND day<=? AND state<>'duplicate' LIMIT 20001`).bind(CCS_ACCOUNT, job.from_date, job.to_date));
    if (old.length > 20000) throw ccsError('ccs_reconciliation_limit');
    const plan = planCcsImport(normalized, { fileHash: hash, existingRows: old.map(r => json(r.payload_json)) });
    // A changed completed-month file is evidence for review. Even apparently
    // new purchases need an explicit decision before altering accepted costs.
    if (revision) for (const row of plan.rows) if (row.action === 'stage_new') row.action = 'review_period_revision';
    if (normalized.some(row => row.time.timezoneVerified && row.unitVerified)) {
      const identities = await ccsPhase('identity_review', () => loadFuelIdentityAssignments(env, { source: 'ccs', accountId: CCS_ACCOUNT }));
      for (const row of plan.rows) {
        if (!row.time.timezoneVerified || !row.unitVerified) continue;
        row.fuelIdentity = resolveFuelIdentityAt(identities.assignments, {
          source: 'ccs', accountId: CCS_ACCOUNT, occurredAt: row.time.utc,
          intervalFrom: row.time.from, intervalTo: row.time.to, timePrecision: row.time.precision,
          signals: [{ system: 'ccs_card', value: row.cardId }]
        });
        row.vehicleId = identities.available && row.fuelIdentity.vehicle.status === 'matched' ? row.fuelIdentity.vehicle.targetId : null;
        // A card holder or printed driver label never establishes who drove.
        row.driverId = null;
        if (!identities.available) row.warnings.push('identity_registry_not_ready');
      }
    }
    const objectKey = `ccs/${CCS_ACCOUNT}/${hash}.xlsx`;
    await ccsPhase('archive_write', () => env.R2_ARCHIVE.put(objectKey, bytes, { httpMetadata: { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } }));
    const saved = await ccsPhase('archive_readback', () => env.R2_ARCHIVE.get(objectKey));
    if (!saved || await ccsHash(await saved.arrayBuffer()) !== hash) throw ccsError('ccs_archive_readback_failed');
    statements.push(db.prepare('INSERT INTO ccs_exports VALUES(?,?,?,?,?,?,?,?)').bind(hash, CCS_ACCOUNT, objectKey, at, loaded, JSON.stringify(plan.totals), job.from_date, job.to_date));
    const staged = plan.rows.length > CCS_ATOMIC_ROW_LIMIT;
    for (const row of plan.rows) {
      const accepted = acceptedCcsRow(row);
      if (accepted) inserted++; else review++;
      if (!staged) statements.push(db.prepare(`INSERT INTO ccs_observations(id,account,export_hash,source_row,day,card,plate,product,driver_label,currency,gross_minor,payload_json,state,reason,vehicle_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(`${hash}:${row.sourceRow}`, CCS_ACCOUNT, hash, row.sourceRow, row.time.date, row.cardId, row.plate, row.product, row.driverLabel, row.currency, row.grossMinor, JSON.stringify(row), accepted ? 'accepted' : 'review', row.action, row.vehicleId || null, at));
    }
    if (staged) {
      await stageCcsPlan(db, plan, job, owner, hash, now, CCS_ACCOUNT);
      statements.push(...stagedPublication(db, job, owner, hash, at, CCS_ACCOUNT, evidence));
    }
  } else {
    const saved = await ccsPhase('archive_readback', () => env.R2_ARCHIVE.get(previous.object_key));
    if (!saved || await ccsHash(await saved.arrayBuffer()) !== hash) throw ccsError('ccs_archive_readback_failed');
    // Reusing an old file must not imply that previously stored rows were
    // converted by a newly introduced source contract. Identity/time revisions
    // are separate decisions, not a side effect of another period receipt.
    if (loaded) {
      const verified = await ccsPhase('period_check', () => db.prepare(`SELECT COUNT(*) AS n,SUM(CASE WHEN json_extract(payload_json,'$.time.timezoneVerified')=1 THEN 1 ELSE 0 END) AS timezone_count,SUM(CASE WHEN json_extract(payload_json,'$.unitVerified')=1 THEN 1 ELSE 0 END) AS unit_count FROM ccs_observations WHERE account=? AND export_hash=?`).bind(CCS_ACCOUNT, hash).first());
      evidence.sourceContract = { reusedExport: true, timezoneVerified: verified?.n === loaded && verified.timezone_count === loaded, unitsVerified: verified?.n === loaded && verified.unit_count === loaded };
    }
  }
  statements.push(...(revision
    ? ccsRevisionCommitStatements(db, CCS_ACCOUNT, revision, baseline, { jobId: job.id, hash, at, evidence, loaded, inserted, review })
    : [db.prepare(`INSERT INTO ccs_completed_periods(account,from_date,to_date,job_id,file_hash,completed_at,evidence_json) VALUES(?,?,?,?,?,?,?)`).bind(CCS_ACCOUNT, job.from_date, job.to_date, job.id, hash, at, JSON.stringify(evidence))]));
  statements.push(
    db.prepare(`UPDATE ccs_jobs SET status='succeeded',finished_at=?,loaded=?,inserted=?,review=?,file_hash=?,error_code=NULL WHERE id=? AND owner=? AND status='running'`).bind(at, loaded, inserted, review, hash, job.id, owner),
    db.prepare(`UPDATE ccs_state SET last_success=?,covered_to=CASE WHEN covered_to IS NULL OR covered_to<? THEN ? ELSE covered_to END,last_error=NULL,failure_since=NULL WHERE account=?`).bind(at, job.to_date, job.to_date, CCS_ACCOUNT),
    db.prepare(`UPDATE ccs_alerts SET resolved_at=? WHERE account=?`).bind(at, CCS_ACCOUNT),
    db.prepare(`INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)`).bind(id(), CCS_ACCOUNT, at, 'runner', 'import_committed', job.id, JSON.stringify({ loaded, inserted, review, hash, from: job.from_date, to: job.to_date, evidence }))
  );
  try {
    await ccsPhase('commit', () => db.batch([...fence(db, owner, Math.max(now, Date.now()), CCS_ACCOUNT, job.id), ...statements]));
  } catch (error) {
    // A lost reply can follow an already committed D1 transaction. Confirm the
    // immutable receipt AND this attempt's owner/counters before treating that
    // uncertain response as success. Never replay a completed publication.
    const readbackDb = db.withSession ? db.withSession('first-primary') : db;
    const proof = await ccsPhase('commit_readback', () => readbackDb.prepare(`SELECT p.file_hash,p.evidence_json,j.status,j.owner,j.loaded,j.inserted,j.review FROM ccs_completed_periods p JOIN ccs_jobs j ON j.id=p.job_id AND j.account=p.account WHERE p.account=? AND p.from_date=? AND p.to_date=? AND p.job_id=?`).bind(CCS_ACCOUNT, job.from_date, job.to_date, job.id).first());
    let receipt;
    try { receipt = proof && json(proof.evidence_json); } catch {}
    if (!proof || proof.status !== 'succeeded' || proof.owner !== owner || proof.file_hash !== hash || proof.loaded !== loaded || proof.inserted !== inserted || proof.review !== review || receipt?.providerTotalsVerified !== true || receipt.account !== CCS_ACCOUNT || receipt.rowCount !== evidence.rowCount || receipt.grossMinor !== evidence.grossMinor) throw error;
  }
  return { status: 'succeeded', loaded, inserted, review, hash };
}
const CONFIGURATION_CODES = new Set([CCS_BLOCKER, 'ccs_source_not_configured', 'ccs_credentials_not_configured', 'ccs_browser_not_configured']);
const MANUAL_INTERVENTION_CODES = new Set(['ccs_mfa_required', 'ccs_captcha_required', 'ccs_authentication_failed', 'ccs_auth_required', 'ccs_auth_failed', 'ccs_export_transport_unavailable']);
const BLOCKED_CODES = new Set([...CONFIGURATION_CODES, ...MANUAL_INTERVENTION_CODES, 'ccs_invalid_period', 'ccs_legacy_window_requires_review', 'schema_changed', 'account_mismatch', 'ccs_batch_requires_smaller_window', 'ccs_storage_schema_missing', 'ccs_source_contract_invalid', 'ccs_revision_request_invalid', 'ccs_revision_conflict', 'ccs_revision_not_completed']);
const SAFE_CODES = new Set([...BLOCKED_CODES, 'ccs_incomplete_export', 'ccs_archive_unavailable', 'ccs_archive_readback_failed', 'ccs_reconciliation_limit', 'ccs_export_outside_window', 'ccs_export_evidence_invalid', 'ccs_export_totals_mismatch', 'net_vat_gross_mismatch', 'numeric_card_precision_unsafe', 'ccs_source_unavailable', 'ccs_source_timeout', 'ccs_export_unavailable', 'ccs_login_unavailable']);
export async function runCcsQueue(env, { now = Date.now() } = {}, acquire = acquireCcsExport) {
  const CCS_ACCOUNT = ccsAccount(env), db = getArchiveDatabase(env), owner = await ccsPhase('lease_acquire', () => acquireLease(db, now, CCS_ACCOUNT));
  if (!owner) return { status: 'busy' };
  try {
    await ccsPhase('queue_recover', () => db.prepare(`UPDATE ccs_jobs SET status='retry',due_at=?,error_code='ccs_process_interrupted' WHERE account=? AND status='running' AND lease_until<=?`).bind(iso(now), CCS_ACCOUNT, iso(now)).run());
    const job = await ccsPhase('queue_select', () => db.prepare(`SELECT * FROM ccs_jobs WHERE account=? AND status IN ('queued','retry') AND due_at<=? ORDER BY created_at,id LIMIT 1`).bind(CCS_ACCOUNT, iso(now)).first());
    if (!job) return { status: 'idle' };
    await ccsPhase('job_claim', () => db.prepare(`UPDATE ccs_jobs SET status='running',owner=?,lease_until=?,attempt=attempt+1 WHERE id=?`).bind(owner, iso(now + 10 * 60000), job.id).run());
    let sourceAttempted = false, phase = 'period_check';
    try {
      const revision = await loadCcsRevision(db, CCS_ACCOUNT, job);
      const completed = await ccsPeriodReceipt(db, CCS_ACCOUNT, job.from_date, job.to_date);
      if (revision && !ccsRevisionMatchesReceipt(revision, completed)) throw ccsError('ccs_revision_conflict');
      if (completed && !revision) {
        await db.batch([...fence(db, owner, Math.max(now, Date.now()), CCS_ACCOUNT, job.id),
          db.prepare(`UPDATE ccs_jobs SET status='succeeded',finished_at=?,loaded=0,inserted=0,review=0,file_hash=?,error_code=NULL WHERE id=? AND owner=? AND status='running'`).bind(iso(now), completed.file_hash, job.id, owner),
          db.prepare(`INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)`).bind(id(), CCS_ACCOUNT, iso(now), 'runner', 'period_already_completed', job.id, JSON.stringify({ completedJobId: completed.job_id }))
        ]);
        return { status: 'already_completed', loaded: 0, inserted: 0, review: 0, hash: completed.file_hash };
      }
      let window;
      try { window = ccsWindow(null, now, { from: job.from_date, to: job.to_date }); }
      catch { throw ccsError('ccs_legacy_window_requires_review'); }
      if (!window.month && job.id !== ccsPeriodJobId(CCS_ACCOUNT, window)) throw ccsError('ccs_legacy_window_requires_review');
      phase = 'source_preflight';
      const state = await db.prepare('SELECT last_success FROM ccs_state WHERE account=?').bind(CCS_ACCOUNT).first();
      const manualCodes = [...MANUAL_INTERVENTION_CODES];
      const authBlock = await db.prepare(`SELECT created_at,json_extract(detail_json,'$.code') AS code FROM ccs_events WHERE account=? AND action='source_blocked' AND json_extract(detail_json,'$.code') IN (${manualCodes.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 1`).bind(CCS_ACCOUNT, ...manualCodes).first();
      if (authBlock && (!state?.last_success || state.last_success <= authBlock.created_at)) {
        const approval = await db.prepare(`SELECT id FROM ccs_events WHERE account=? AND subject=? AND action IN ('sync_requested','sync_requeued') AND created_at>? AND json_extract(detail_json,'$.trigger')='manual' LIMIT 1`).bind(CCS_ACCOUNT, job.id, authBlock.created_at).first();
        if (!approval) throw ccsError(authBlock.code);
      }
      sourceAttempted = true;
      phase = 'source_acquire';
      const acquisition = await acquire({ from: job.from_date, to: job.to_date, account: CCS_ACCOUNT, signal: AbortSignal.timeout(120000) }, env);
      phase = 'export_validate';
      return await ingestCcsExport(env, job, owner, acquisition, Math.max(now, Date.now()));
    } catch (error) {
      const failure = ccsFailure(SAFE_CODES.has(error?.code) || error?.phase ? error : { code: 'ccs_sync_failed' }, phase);
      const { code } = failure;
      const blocked = BLOCKED_CODES.has(code);
      const failedAt = Math.max(now, Date.now());
      const due = iso(failedAt + Math.min(4 * 3600000, 60000 * 2 ** Math.min(job.attempt, 8)));
      const statements = fence(db, owner, failedAt, CCS_ACCOUNT, job.id);
      statements.push(
        db.prepare(`UPDATE ccs_jobs SET status=?,finished_at=?,error_code=?,due_at=? WHERE id=? AND owner=?`).bind(blocked ? 'blocked' : 'retry', iso(failedAt), code, blocked ? nextCcsRun(failedAt) : due, job.id, owner),
        db.prepare(`UPDATE ccs_state SET last_error=?,failure_since=COALESCE(failure_since,?) WHERE account=?`).bind(code, iso(failedAt), CCS_ACCOUNT),
        db.prepare(`INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)`).bind(id(), CCS_ACCOUNT, iso(failedAt), 'runner', blocked ? sourceAttempted ? 'source_blocked' : 'sync_blocked' : 'sync_failed', job.id, JSON.stringify(failure)),
        db.prepare(`INSERT INTO ccs_alerts SELECT account,failure_since,?,?,NULL FROM ccs_state WHERE account=? AND failure_since<=? ON CONFLICT(account) DO UPDATE SET last_seen=excluded.last_seen,code=excluded.code,resolved_at=NULL`).bind(iso(failedAt), code, CCS_ACCOUNT, iso(failedAt - 8 * 3600000))
      );
      await ccsPhase('job_failure_write', () => db.batch(statements));
      return { status: blocked ? 'blocked' : 'retry', ...failure };
    }
  } finally { await ccsPhase('lease_release', () => db.prepare('DELETE FROM ccs_leases WHERE account=? AND owner=?').bind(CCS_ACCOUNT, owner).run()); }
}
export async function ccsStatus(env, now = Date.now()) {
  // A published module can precede storage activation. Do not fabricate an empty
  // ledger, attempt schema writes, or expose a sync button in that state.
  if (!/^D[0-9]{6}$/.test(env.CCS_ACCOUNT_ID || '')) return ccsInactiveStatus('ccs_account_not_configured');
  const CCS_ACCOUNT = ccsAccount(env), db = getArchiveDatabase(env);
  const state = await db.prepare('SELECT * FROM ccs_state WHERE account=?').bind(CCS_ACCOUNT).first();
  const runner = await db.prepare('SELECT * FROM ccs_runner_state WHERE account=?').bind(CCS_ACCOUNT).first();
  const runnerEvent = await db.prepare(`SELECT created_at,detail_json FROM ccs_events WHERE account=? AND action='runner_finished' ORDER BY created_at DESC,rowid DESC LIMIT 1`).bind(CCS_ACCOUNT).first();
  let runnerResult = null;
  if (runnerEvent) {
    try { runnerResult = ccsSafeRunnerResult(json(runnerEvent.detail_json)); }
    catch { runnerResult = { status: 'failed', code: 'ccs_runner_unavailable', phase: 'runner_record' }; }
  }
  const jobs = await rows(db.prepare('SELECT id,trigger,status,created_at,due_at,from_date,to_date,attempt,finished_at,error_code,loaded,inserted,review FROM ccs_jobs WHERE account=? ORDER BY created_at DESC LIMIT 20').bind(CCS_ACCOUNT));
  const alert = await db.prepare('SELECT code,since_at FROM ccs_alerts WHERE account=? AND resolved_at IS NULL').bind(CCS_ACCOUNT).first();
  const completedPeriods = await rows(db.prepare('SELECT from_date,to_date,completed_at,job_id,file_hash FROM ccs_completed_periods WHERE account=? ORDER BY to_date DESC,from_date DESC LIMIT 12').bind(CCS_ACCOUNT));
  const seen = runner?.seen_at || null;
  const recent = Boolean(seen && now - Date.parse(seen) >= 0 && now - Date.parse(seen) < 45 * 60000);
  const sourceConfigured = recent ? runner.source_configured === 1 : null;
  const verifiedReceipt = await db.prepare(`SELECT completed_at,evidence_json FROM ccs_completed_periods WHERE account=? AND json_extract(evidence_json,'$.providerTotalsVerified')=1 ORDER BY completed_at DESC LIMIT 1`).bind(CCS_ACCOUNT).first();
  const verifiedSuccess = Boolean(verifiedReceipt?.completed_at && Date.parse(verifiedReceipt.completed_at) <= now);
  const lastRunnerError = ['failed', 'retry'].includes(runnerResult?.status) ? runnerResult.code || 'ccs_runner_unavailable' : null;
  const resultTime = Date.parse(runnerEvent?.created_at || '');
  const currentResult = Boolean(recent && Number.isFinite(resultTime) && resultTime >= Date.parse(seen) && resultTime <= now && now - resultTime < 45 * 60000);
  const lastError = lastRunnerError || state?.last_error || null;
  const blocker = lastError || (sourceConfigured === false ? runner.setup_reason || 'ccs_source_not_configured' : !verifiedSuccess ? CCS_BLOCKER : null);
  return {
    storageReady: true, sourceConfigured,
    sourceConnected: Boolean(sourceConfigured === true && currentResult && verifiedSuccess && !blocker),
    channel: runner?.channel || null, blocker,
    scheduler: { ...CCS_MONTHLY_SCHEDULE, cron: CCS_CRON, recoveryCron: CCS_RECOVERY_CRON, platform: 'Cloudflare Workers', lastSeen: seen, verifiedRecent: recent, healthy: Boolean(currentResult && runnerResult && !lastRunnerError), lastResultCurrent: currentResult, lastResultAt: runnerEvent?.created_at || null, lastResult: runnerResult, nextRun: seen ? nextCcsRun(now) : null },
    lastSuccess: state?.last_success || null, lastError, lastRunnerError, jobs, alert, completedPeriods,
    timezoneVerified: Boolean(verifiedReceipt && json(verifiedReceipt.evidence_json).sourceContract?.timezoneVerified === true), unitsVerified: Boolean(verifiedReceipt && json(verifiedReceipt.evidence_json).sourceContract?.unitsVerified === true),
    importLimits: { rows: CCS_EXPORT_MAX_ROWS, bytes: CCS_EXPORT_MAX_BYTES }
  };
}
export function ccsInactiveStatus(reason) {
  return { storageReady: false, setupReason: reason, sourceConfigured: null, sourceConnected: false, channel: null, blocker: CCS_BLOCKER, scheduler: { ...CCS_MONTHLY_SCHEDULE, cron: CCS_CRON, recoveryCron: CCS_RECOVERY_CRON, platform: 'Cloudflare Workers', lastSeen: null, verifiedRecent: false, nextRun: null }, lastSuccess: null, lastError: reason, jobs: [], alert: null, completedPeriods: [], timezoneVerified: false, unitsVerified: false };
}
async function ccsScheduledRuntime(controller, env, acquire = acquireCcsExport, configuration = {}) {
  if (![CCS_CRON, CCS_RECOVERY_CRON].includes(controller.cron)) return { status: 'ignored' };
  const CCS_ACCOUNT = ccsAccount(env), now = controller.scheduledTime || Date.now(), db = await ccsPhase('heartbeat_read', () => getArchiveDatabase(env));
  const configured = configuration.configured === true && configuration.channel === 'myfleetcor_portal';
  const channel = configuration.channel === 'myfleetcor_portal' ? configuration.channel : null;
  const reason = configured ? null : SAFE_CODES.has(configuration.reason) ? configuration.reason : CCS_BLOCKER;
  const before = await ccsPhase('heartbeat_read', () => db.prepare('SELECT source_configured FROM ccs_runner_state WHERE account=?').bind(CCS_ACCOUNT).first());
  const heartbeat = [
    db.prepare(`INSERT INTO ccs_state(account,scheduler_seen) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET scheduler_seen=excluded.scheduler_seen`).bind(CCS_ACCOUNT, iso(now)),
    db.prepare(`INSERT INTO ccs_runner_state(account,seen_at,source_configured,channel,setup_reason) VALUES(?,?,?,?,?) ON CONFLICT(account) DO UPDATE SET seen_at=excluded.seen_at,source_configured=excluded.source_configured,channel=excluded.channel,setup_reason=excluded.setup_reason`).bind(CCS_ACCOUNT, iso(now), configured ? 1 : 0, channel, reason),
    db.prepare(`INSERT INTO ccs_alerts SELECT account,failure_since,?,last_error,NULL FROM ccs_state WHERE account=? AND failure_since<=? AND last_error IS NOT NULL ON CONFLICT(account) DO UPDATE SET last_seen=excluded.last_seen,code=excluded.code,resolved_at=NULL`).bind(iso(now), CCS_ACCOUNT, iso(now - 8 * 3600000))
  ];
  if (before?.source_configured !== (configured ? 1 : 0)) heartbeat.push(db.prepare(`INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)`).bind(id(), CCS_ACCOUNT, iso(now), 'runner', 'source_configuration_reported', 'runner', JSON.stringify({ configured, channel, reason })));
  await ccsPhase('heartbeat_write', () => db.batch(heartbeat));
  // A newly configured source may resume missing-configuration jobs. Interactive
  // authentication/transport blockers require an explicit manual request.
  if (configured && before?.source_configured !== 1) {
    const codes = [...CONFIGURATION_CODES];
    await ccsPhase('recovery', () => db.batch([
      db.prepare(`UPDATE ccs_jobs SET status='queued',due_at=?,finished_at=NULL,error_code=NULL WHERE account=? AND status='blocked' AND error_code IN (${codes.map(() => '?').join(',')})`).bind(iso(now), CCS_ACCOUNT, ...codes),
      db.prepare(`INSERT INTO ccs_events SELECT ?,?,?,?,?,?,? WHERE changes()>0`).bind(id(), CCS_ACCOUNT, iso(now), 'runner', 'source_setup_recovered', 'runner', JSON.stringify({ sourceConfigured: true }))
    ]));
  }
  // Recovery queues at most one never-requested month and executes at most one
  // job. The earliest proven period anchors catch-up after a multi-month outage.
  const completed = await ccsPhase('schedule', () => rows(db.prepare('SELECT from_date,to_date FROM ccs_completed_periods WHERE account=? ORDER BY from_date').bind(CCS_ACCOUNT)));
  const known = await ccsPhase('schedule', () => rows(db.prepare('SELECT from_date,to_date FROM ccs_jobs WHERE account=?').bind(CCS_ACCOUNT)));
  const window = nextCcsUnrequestedMonth(completed, known, now);
  if (window) await ccsPhase('schedule', () => enqueueCcs(env, { now, trigger: 'scheduled', from: window.from, to: window.to }));
  return runCcsQueue(env, { now }, acquire);
}

export async function ccsScheduled(controller, env, acquire = acquireCcsExport, configuration = {}) {
  if (![CCS_CRON, CCS_RECOVERY_CRON].includes(controller.cron)) return { status: 'ignored' };
  const now = controller.scheduledTime || Date.now();
  const record = result => ccsPhase('runner_record', () => {
    const account = ccsAccount(env);
    return getArchiveDatabase(env).prepare('INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)')
      .bind(id(), account, iso(Math.max(now, Date.now())), 'runner', 'runner_finished', 'runner', JSON.stringify(ccsSafeRunnerResult(result))).run();
  });
  try {
    const result = await ccsScheduledRuntime(controller, env, acquire, configuration);
    await record(result);
    return result;
  } catch (error) {
    const failure = ccsFailure(error, 'configuration');
    // Best effort only: an unavailable/missing database must not mask the
    // original phase. The Worker also reports and rejects the sanitized error.
    try { await record({ status: 'failed', ...failure }); } catch {}
    throw ccsSanitizedError(failure, failure.phase);
  }
}
