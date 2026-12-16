import { getArchiveDatabase } from './databases.js';
import { ccsWindow } from './ccs-monthly.js';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const parse = value => { try { return JSON.parse(value); } catch { fail('ccs_revision_request_invalid'); } };
const accountOf = env => /^D\d{6}$/.test(env.CCS_ACCOUNT_ID || '') ? env.CCS_ACCOUNT_ID : fail('ccs_account_not_configured');
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,256}$/.test(value);
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = async value => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
const jobIdOf = (account, requestId) => `revision:${account}:${requestId}`;

export function ccsRevisionMatchesReceipt(revision, receipt) {
  return Boolean(receipt && receipt.job_id === revision.expectedJobId && receipt.file_hash === revision.expectedFileHash);
}
export async function ccsPeriodReceipt(db, account, from, to) {
  return db.prepare('SELECT * FROM ccs_completed_periods WHERE account=? AND from_date=? AND to_date=?').bind(account, from, to).first();
}
export function ccsRevisionBaselineFence(db, account, revision) {
  const check = crypto.randomUUID();
  return [
    db.prepare(`INSERT INTO ccs_fence_checks VALUES(?,(SELECT COUNT(*) FROM ccs_completed_periods WHERE account=? AND from_date=? AND to_date=? AND job_id=? AND file_hash=?))`).bind(check, account, revision.from, revision.to, revision.expectedJobId, revision.expectedFileHash),
    db.prepare('DELETE FROM ccs_fence_checks WHERE id=?').bind(check)
  ];
}

// Only an immutable request event authorizes a completed-month re-acquisition.
// A job ID prefix by itself never bypasses the normal completed-period guard.
export async function loadCcsRevision(db, account, job) {
  const event = await db.prepare(`SELECT actor,created_at,detail_json FROM ccs_events WHERE account=? AND subject=? AND action='period_revision_requested' ORDER BY created_at,id LIMIT 1`).bind(account, job.id).first();
  if (!event) return null;
  const revision = parse(event.detail_json);
  if (revision.version !== 1 || job.trigger !== 'manual' || !/^[a-zA-Z0-9._:-]{8,128}$/.test(revision.requestId || '') ||
    job.id !== jobIdOf(account, revision.requestId) || revision.from !== job.from_date || revision.to !== job.to_date ||
    !validHash(revision.expectedFileHash) || !validId(revision.expectedJobId) ||
    typeof revision.evidence !== 'string' || revision.evidence.trim().length < 8 || revision.evidence.length > 2000 ||
    !validHash(revision.requestHash) || typeof event.actor !== 'string' || !event.actor) fail('ccs_revision_request_invalid');
  return { ...revision, actor: event.actor, requestedAt: event.created_at };
}

function response(job, revision, requested) {
  return { requested, alreadyCompleted: job.status === 'succeeded', revision: true, jobId: job.id,
    status: job.status, from: revision.from, to: revision.to, requestId: revision.requestId };
}

export async function enqueueCcsRevision(env, input, actor, now = Date.now()) {
  const account = accountOf(env), binding = getArchiveDatabase(env), db = typeof binding.withSession === 'function' ? binding.withSession('first-primary') : binding, at = new Date(now).toISOString();
  if (!input || !/^[a-zA-Z0-9._:-]{8,128}$/.test(input.requestId || '') || !validHash(input.expectedFileHash) || !validId(input.expectedJobId) ||
    typeof input.evidence !== 'string' || input.evidence.trim().length < 8 || input.evidence.length > 2000 || typeof actor !== 'string' || !actor || actor.length > 256) fail('ccs_revision_request_invalid');
  let window;
  try { window = ccsWindow(null, now, { from: input.from, to: input.to }); } catch { fail('ccs_revision_request_invalid'); }
  if (!window.month || input.from !== window.from || input.to !== window.to) fail('ccs_revision_request_invalid');
  const revision = { version: 1, requestId: input.requestId, from: window.from, to: window.to,
    expectedFileHash: input.expectedFileHash, expectedJobId: input.expectedJobId, evidence: input.evidence.trim() };
  revision.requestHash = await hash(JSON.stringify({ ...revision, actor }));
  const jobId = jobIdOf(account, revision.requestId);
  const findJob = () => db.prepare('SELECT * FROM ccs_jobs WHERE id=? AND account=?').bind(jobId, account).first();
  const checkExisting = async () => {
    const job = await findJob();
    if (!job) return null;
    const prior = await loadCcsRevision(db, account, job);
    if (!prior || prior.requestHash !== revision.requestHash) fail('ccs_revision_conflict');
    return job;
  };
  let existing = await checkExisting();
  if (existing && ['queued','running','succeeded'].includes(existing.status)) return response(existing, revision, false);
  const receipt = await ccsPeriodReceipt(db, account, window.from, window.to);
  if (!receipt) fail('ccs_revision_not_completed');
  if (!ccsRevisionMatchesReceipt(revision, receipt)) fail('ccs_revision_conflict');
  const check = crypto.randomUUID();
  const statements = ccsRevisionBaselineFence(db, account, revision);
  if (existing) {
    statements.push(db.prepare(`UPDATE ccs_jobs SET status='queued',trigger='manual',due_at=?,finished_at=NULL,error_code=NULL,owner=NULL,lease_until=NULL WHERE id=? AND account=? AND status IN ('retry','blocked') AND NOT EXISTS(SELECT 1 FROM ccs_jobs other WHERE other.account=? AND other.from_date=? AND other.to_date=? AND other.id<>? AND other.status IN ('queued','retry','running'))`).bind(at, jobId, account, account, window.from, window.to, jobId));
  } else {
    statements.push(db.prepare(`INSERT INTO ccs_jobs(id,account,trigger,status,created_at,due_at,from_date,to_date) SELECT ?,?,'manual','queued',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ccs_jobs WHERE account=? AND from_date=? AND to_date=? AND status IN ('queued','retry','running'))`).bind(jobId, account, at, at, window.from, window.to, account, window.from, window.to));
  }
  statements.push(db.prepare('INSERT INTO ccs_fence_checks VALUES(?,changes())').bind(check));
  if (!existing) statements.push(db.prepare('INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)').bind(`revision-request:${account}:${revision.requestId}`, account, at, actor, 'period_revision_requested', jobId, JSON.stringify(revision)));
  statements.push(
    db.prepare('INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)').bind(crypto.randomUUID(), account, at, actor, existing ? 'sync_requeued' : 'sync_requested', jobId, JSON.stringify({ trigger: 'manual', from: window.from, to: window.to, revisionRequestId: revision.requestId })),
    db.prepare('DELETE FROM ccs_fence_checks WHERE id=?').bind(check)
  );
  try {
    const result = await db.batch(statements);
    if (!Array.isArray(result) || result.length !== statements.length || result.some(item => item?.success !== true)) fail('ccs_storage_unavailable');
  } catch (error) {
    // Both concurrent delivery and a lost successful write reply are resolved
    // by the immutable request event and its exact content hash.
    const recovered = await checkExisting();
    if (recovered && ['queued','running','succeeded'].includes(recovered.status)) return response(recovered, revision, false);
    if (/constraint|SQLITE_CONSTRAINT/i.test(`${error?.message || ''} ${error?.cause?.message || ''}`)) {
      // Another pending job or changed baseline needs a fresh review.
      fail('ccs_revision_conflict');
    }
    throw error;
  }
  const actual = await findJob();
  if (!actual) fail('ccs_storage_unavailable');
  return response(actual, revision, true);
}

export function ccsRevisionCommitStatements(db, account, revision, previous, next) {
  if (!ccsRevisionMatchesReceipt(revision, previous)) fail('ccs_revision_conflict');
  const check = crypto.randomUUID();
  const detail = { requestId: revision.requestId, previousReceipt: { jobId: previous.job_id, fileHash: previous.file_hash,
    completedAt: previous.completed_at, evidence: parse(previous.evidence_json) }, fileHash: next.hash,
    unchangedFile: previous.file_hash === next.hash, loaded: next.loaded, inserted: next.inserted, review: next.review };
  return [
    ...ccsRevisionBaselineFence(db, account, revision),
    db.prepare('INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)').bind(crypto.randomUUID(), account, next.at, 'runner', 'period_revision_committed', next.jobId, JSON.stringify(detail)),
    db.prepare('UPDATE ccs_completed_periods SET job_id=?,file_hash=?,completed_at=?,evidence_json=? WHERE account=? AND from_date=? AND to_date=? AND job_id=? AND file_hash=?').bind(next.jobId, next.hash, next.at, JSON.stringify(next.evidence), account, revision.from, revision.to, revision.expectedJobId, revision.expectedFileHash),
    db.prepare('INSERT INTO ccs_fence_checks VALUES(?,changes())').bind(check),
    db.prepare('DELETE FROM ccs_fence_checks WHERE id=?').bind(check)
  ];
}
