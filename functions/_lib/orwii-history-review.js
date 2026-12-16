import { getArchiveDatabase, getAuditDatabase } from './databases.js';
import { fetchOrwiiFuelHistoryWindow, normalizeOrwiiFuelTransaction, OrwiiFuelStoreError } from './orwii-fuel-store.js';
import { normalizeOrwiiPerson } from './fleet-fuel-identities.js';

const MAX_ROWS = 2000;
const text = value => String(value ?? '').trim();
const number = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const shiftDay = (day, offset) => new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
const validDay = day => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
const schemaMissing = error => /no such table.*fleet_orwii_history_review_/i.test(text(error?.message));
const fail = code => { throw new OrwiiFuelStoreError('Historickou kontrolu ORWII se nepodařilo spolehlivě dokončit.', 503, code); };
const primary = db => typeof db.withSession === 'function' ? db.withSession('first-primary') : db;
const READ_COLUMNS = `external_id,occurred_at,fuel_type,liters,unit_price,total_price,odometer_km,license_plate,orwii_vehicle_id,fuel_chip_id,
  COALESCE(json_extract(source_payload_json,'$.driver.id'),json_extract(source_payload_json,'$.driverId'),json_extract(source_payload_json,'$.driver_id')) AS person_id,
  COALESCE(json_extract(source_payload_json,'$.driverIdentifierValue'),json_extract(source_payload_json,'$.driverChipId'),json_extract(source_payload_json,'$.driver_chip_id')) AS person_chip,
  COALESCE(NULLIF(json_extract(source_payload_json,'$.driver.name'),''),NULLIF(json_extract(source_payload_json,'$.driver.fullName'),''),NULLIF(trim(COALESCE(json_extract(source_payload_json,'$.driver.firstName'),'')||' '||COALESCE(json_extract(source_payload_json,'$.driver.lastName'),'')),''),json_extract(source_payload_json,'$.driverName'),json_extract(source_payload_json,'$.driver_name')) AS person_name`;

function configuration(env, now) {
  const enabled = env.ORWII_HISTORY_REVIEW_MODE === 'enabled';
  const accountId = text(env.ORWII_IDENTITY_ACCOUNT_ID), from = text(env.ORWII_HISTORY_REVIEW_FROM);
  const reason = !accountId || accountId.length > 160 || /[\u0000-\u001f\u007f]/.test(accountId) ? 'orwii_history_review_account_missing'
    : !validDay(from) || from > now.toISOString().slice(0, 10) ? 'orwii_history_review_from_invalid' : null;
  return { enabled, accountId, from, reason };
}
function publicRun(row) {
  if (!row) return null;
  return { runId: row.id, recentRunId: row.recent_run_id, day: row.window_day, cycle: row.cycle, status: row.status,
    startedAt: row.started_at, finishedAt: row.finished_at || null, sourceCount: row.source_count ?? null, storedCount: row.stored_count ?? null,
    missingCount: row.missing_count ?? null, unexpectedCount: row.unexpected_count ?? null, changedCount: row.changed_count ?? null,
    sourceSha256: row.source_sha256 || null, storedSha256: row.stored_sha256 || null, errorCode: row.error_code || null,
    timeZone: 'UTC', sourceRowsWritten: 0, identityRowsWritten: 0 };
}
async function hash(rows) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(rows)));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
function projection(transaction) {
  const timestamp = Date.parse(transaction.timestamp);
  return { id: text(transaction.externalId), at: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : text(transaction.timestamp), product: text(transaction.fuelType), liters: number(transaction.liters),
    unitPrice: number(transaction.unitPrice), totalPrice: number(transaction.totalPrice), odometerKm: number(transaction.odometerKm),
    plate: text(transaction.licensePlate), vehicleId: text(transaction.vehicleExternalId), vehicleChip: text(transaction.chipId),
    personId: text(transaction.personExternalId), personChip: text(transaction.personChipId), personName: text(transaction.personName) };
}
function storedProjection(row) {
  return projection({ externalId: row.external_id, timestamp: row.occurred_at, fuelType: row.fuel_type, liters: row.liters,
    unitPrice: row.unit_price, totalPrice: row.total_price, odometerKm: row.odometer_km, licensePlate: row.license_plate,
    vehicleExternalId: row.orwii_vehicle_id, chipId: row.fuel_chip_id,
    ...normalizeOrwiiPerson({ driver: { id: row.person_id, name: row.person_name }, driverIdentifierValue: row.person_chip }) });
}
async function compareWindow(env, day, deadline) {
  const sourceRows = await fetchOrwiiFuelHistoryWindow(env, { day, deadline });
  const source = sourceRows.map(normalizeOrwiiFuelTransaction).map(projection).sort((a, b) => a.id.localeCompare(b.id));
  const archive = primary(getArchiveDatabase(env));
  const result = await archive.prepare(`SELECT ${READ_COLUMNS} FROM fleet_orwii_fuel_transactions
    WHERE julianday(occurred_at) >= julianday(?) AND julianday(occurred_at) < julianday(?) ORDER BY external_id LIMIT ?`).bind(`${day}T00:00:00.000Z`, `${shiftDay(day, 1)}T00:00:00.000Z`, MAX_ROWS + 1).all();
  if (result?.success === false || !Array.isArray(result?.results)) fail('orwii_history_review_archive_unavailable');
  if (result.results.length > MAX_ROWS) fail('orwii_history_review_row_limit');
  const stored = result.results.map(storedProjection).sort((a, b) => a.id.localeCompare(b.id));
  const bySource = new Map(source.map(row => [row.id, row])), byStored = new Map(stored.map(row => [row.id, row]));
  const missingCount = source.filter(row => !byStored.has(row.id)).length;
  const unexpectedCount = stored.filter(row => !bySource.has(row.id)).length;
  const changedCount = source.filter(row => byStored.has(row.id) && JSON.stringify(row) !== JSON.stringify(byStored.get(row.id))).length;
  return { status: missingCount || unexpectedCount || changedCount ? 'changed' : 'matched', sourceCount: source.length, storedCount: stored.length,
    missingCount, unexpectedCount, changedCount, sourceSha256: await hash(source), storedSha256: await hash(stored) };
}
function safeCode(error) {
  return error instanceof OrwiiFuelStoreError && /^orwii_[a-z0-9_]{1,90}$/.test(error.code || '') ? error.code : 'orwii_history_review_failed';
}
async function findRun(db, accountId, recentRunId) {
  return db.prepare('SELECT * FROM fleet_orwii_history_review_runs WHERE account_id=? AND recent_run_id=?').bind(accountId, recentRunId).first();
}
async function stateFor(db, accountId) {
  return db.prepare('SELECT * FROM fleet_orwii_history_review_state WHERE account_id=?').bind(accountId).first();
}
async function claimWindow(db, config, recentRunId, cutoff, now) {
  const existing = await findRun(db, config.accountId, recentRunId);
  if (existing) return { replay: publicRun(existing) };
  const current = await stateFor(db, config.accountId), at = now.toISOString();
  if (current && current.history_from !== config.from) return { blocked: 'orwii_history_review_config_changed' };
  if (current?.lease_run_id && current.lease_until > at) return { blocked: 'orwii_history_review_busy' };
  let day = current?.next_day || config.from, cycle = Number(current?.cycle || 1);
  if (!validDay(day)) return { blocked: 'orwii_history_review_checkpoint_invalid' };
  if (day > cutoff) { day = config.from; if (current) cycle++; }
  if (day > cutoff) return { blocked: 'orwii_history_review_no_older_window' };
  const expectedRevision = Number(current?.revision || 0), id = crypto.randomUUID();
  const leaseUntil = new Date(now.getTime() + 5 * 60000).toISOString();
  const statements = [
    db.prepare('INSERT OR IGNORE INTO fleet_orwii_history_review_state(account_id,history_from,next_day,cycle,revision,updated_at) VALUES(?,?,?,1,0,?)').bind(config.accountId, config.from, config.from, at),
    db.prepare(`UPDATE fleet_orwii_history_review_state SET next_day=?,cycle=?,lease_run_id=?,lease_until=?,revision=revision+1,updated_at=?
      WHERE account_id=? AND history_from=? AND revision=? AND (lease_run_id IS NULL OR lease_until<=?)`).bind(day, cycle, id, leaseUntil, at, config.accountId, config.from, expectedRevision, at),
    db.prepare(`INSERT INTO fleet_orwii_history_review_runs(id,account_id,recent_run_id,window_day,cycle,status,started_at,ownership_guard)
      VALUES(?,?,?,?,?,'running',?,CASE WHEN EXISTS(SELECT 1 FROM fleet_orwii_history_review_state WHERE account_id=? AND lease_run_id=? AND revision=?) THEN 1 ELSE 0 END)`).bind(id, config.accountId, recentRunId, day, cycle, at, config.accountId, id, expectedRevision + 1),
    db.prepare(`UPDATE fleet_orwii_history_review_runs SET status='abandoned',finished_at=?,error_code='orwii_history_review_abandoned'
      WHERE account_id=? AND status='running' AND id<>?`).bind(at, config.accountId, id)
  ];
  try {
    const results = await db.batch(statements);
    if (results.some(result => result?.success === false)) fail('orwii_history_review_claim_failed');
  } catch (error) {
    const recovered = await findRun(db, config.accountId, recentRunId);
    const state = await stateFor(db, config.accountId);
    if (recovered?.id === id && recovered.status === 'running' && state?.lease_run_id === id) return { id, day, cycle, revision: expectedRevision + 1 };
    if (recovered) return { replay: publicRun(recovered) };
    if (state?.lease_run_id || Number(state?.revision || 0) !== expectedRevision) return { blocked: 'orwii_history_review_busy' };
    throw error;
  }
  const saved = await findRun(db, config.accountId, recentRunId), state = await stateFor(db, config.accountId);
  if (saved?.id !== id || state?.lease_run_id !== id || Number(state.revision) !== expectedRevision + 1) fail('orwii_history_review_claim_unverified');
  return { id, day, cycle, revision: expectedRevision + 1 };
}
async function finishWindow(db, config, claim, recentRunId, outcome, now) {
  const at = now.toISOString(), checked = outcome.status === 'matched' || outcome.status === 'changed';
  const nextDay = checked ? shiftDay(claim.day, 1) : claim.day;
  const statements = [
    db.prepare(`UPDATE fleet_orwii_history_review_runs SET status=?,finished_at=?,source_count=?,stored_count=?,missing_count=?,unexpected_count=?,changed_count=?,source_sha256=?,stored_sha256=?,error_code=?,
      ownership_guard=CASE WHEN EXISTS(SELECT 1 FROM fleet_orwii_history_review_state WHERE account_id=? AND lease_run_id=? AND revision=?) THEN 1 ELSE 0 END
      WHERE id=? AND status='running'`).bind(outcome.status, at, outcome.sourceCount ?? null, outcome.storedCount ?? null, outcome.missingCount ?? null, outcome.unexpectedCount ?? null, outcome.changedCount ?? null, outcome.sourceSha256 || null, outcome.storedSha256 || null, outcome.errorCode || null, config.accountId, claim.id, claim.revision, claim.id),
    db.prepare(`UPDATE fleet_orwii_history_review_state SET next_day=?,lease_run_id=NULL,lease_until=NULL,last_run_id=?,
      last_checked_at=CASE WHEN ?=1 THEN ? ELSE last_checked_at END,last_error_code=?,revision=revision+1,updated_at=?
      WHERE account_id=? AND lease_run_id=? AND revision=?`).bind(nextDay, claim.id, checked ? 1 : 0, at, outcome.errorCode || null, at, config.accountId, claim.id, claim.revision)
  ];
  let commitError;
  try {
    const results = await db.batch(statements);
    if (results.some(result => result?.success === false)) fail('orwii_history_review_commit_failed');
  } catch (error) { commitError = error; }
  const saved = await findRun(db, config.accountId, recentRunId), state = await stateFor(db, config.accountId);
  const receipt = publicRun(saved);
  if (!receipt || receipt.runId !== claim.id || receipt.status !== outcome.status
    || receipt.sourceSha256 !== (outcome.sourceSha256 || null) || receipt.storedSha256 !== (outcome.storedSha256 || null)
    || receipt.errorCode !== (outcome.errorCode || null) || Number(state?.revision || 0) < claim.revision + 1) {
    if (commitError) throw commitError;
    fail('orwii_history_review_commit_unverified');
  }
  return { ...receipt, checkpoint: { nextDay: state.next_day, cycle: state.cycle, revision: state.revision }, commitReadback: true, crossSystemAtomicSnapshot: false };
}

/** One old UTC day, only after the supplied durable recent run reached today. */
export async function runOrwiiHistoryReview(env, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(), config = configuration(env, now);
  if (!config.enabled) return { status: 'disabled', reason: 'orwii_history_review_disabled', sourceRowsWritten: 0 };
  if (config.reason) return { status: 'blocked', reason: config.reason, sourceRowsWritten: 0 };
  const recentRunId = text(options.recentRunId);
  if (!recentRunId) return { status: 'skipped', reason: 'orwii_history_review_recent_required' };
  const deadline = Math.min(Number(options.deadline) || Date.now() + 30000, Date.now() + 30000);
  if (deadline - Date.now() < 5000) return { status: 'skipped', reason: 'orwii_history_review_no_time' };
  try {
    const db = primary(getAuditDatabase(env));
    const recent = await db.prepare('SELECT status,requested_from,requested_to,finished_at FROM fleet_orwii_fuel_sync_runs WHERE id=?').bind(recentRunId).first();
    if (recent?.status !== 'completed' || !recent.finished_at || recent.requested_to !== now.toISOString().slice(0, 10) || !validDay(text(recent.requested_from)) || recent.requested_from > recent.requested_to) return { status: 'skipped', reason: 'orwii_history_review_recent_required' };
    const claim = await claimWindow(db, config, recentRunId, shiftDay(recent.requested_from, -1), now);
    if (claim.replay) return { ...claim.replay, replayed: true };
    if (claim.blocked) return { status: 'skipped', reason: claim.blocked };
    let outcome;
    try { outcome = await compareWindow(env, claim.day, deadline); }
    catch (error) { outcome = { status: 'error', errorCode: safeCode(error) }; }
    return await finishWindow(db, config, claim, recentRunId, outcome, options.now instanceof Date ? options.now : new Date());
  } catch (error) {
    return { status: 'unavailable', reason: schemaMissing(error) ? 'orwii_history_review_schema_missing' : safeCode(error), sourceRowsWritten: 0 };
  }
}

/** Safe operational metadata only: no source rows, names, chip IDs or card IDs. */
export async function readOrwiiHistoryReviewStatus(env, now = new Date()) {
  const config = configuration(env, now);
  const base = { enabled: config.enabled, sourceRowsWritten: 0, identityRowsWritten: 0, schedule: 'after_hourly_recent_success', timeZone: 'UTC', windowDays: 1, rowLimit: MAX_ROWS };
  if (config.reason) return { ...base, status: config.enabled ? 'blocked' : 'disabled', reason: config.enabled ? config.reason : 'orwii_history_review_disabled' };
  try {
    const db = primary(getAuditDatabase(env)), state = await stateFor(db, config.accountId);
    if (!state) return { ...base, status: config.enabled ? 'not_started' : 'disabled', from: config.from };
    const latest = await db.prepare('SELECT * FROM fleet_orwii_history_review_runs WHERE account_id=? ORDER BY started_at DESC,id DESC LIMIT 1').bind(config.accountId).first();
    const unresolved = `r.account_id=? AND r.status='changed' AND NOT EXISTS(SELECT 1 FROM fleet_orwii_history_review_runs n WHERE n.account_id=r.account_id AND n.window_day=r.window_day AND n.status IN ('matched','changed') AND (n.cycle>r.cycle OR (n.cycle=r.cycle AND (n.started_at>r.started_at OR (n.started_at=r.started_at AND n.id>r.id)))))`;
    const results = await db.batch([
      db.prepare(`SELECT COUNT(*) AS count FROM fleet_orwii_history_review_runs r WHERE ${unresolved}`).bind(config.accountId),
      db.prepare(`SELECT * FROM fleet_orwii_history_review_runs r WHERE ${unresolved} ORDER BY r.window_day LIMIT 10`).bind(config.accountId)
    ]);
    if (results.some(result => result?.success === false || !Array.isArray(result?.results))) fail('orwii_history_review_read_failed');
    const age = state.last_checked_at ? now.getTime() - Date.parse(state.last_checked_at) : null;
    const mismatch = state.history_from !== config.from;
    return { ...base, status: mismatch ? 'blocked' : state.lease_run_id ? state.lease_until > now.toISOString() ? 'running' : 'stalled' : latest?.status || 'not_started',
      reason: mismatch ? 'orwii_history_review_config_changed' : null,
      from: state.history_from, nextDay: state.next_day, cycle: state.cycle, completedCycles: Math.max(0, Number(state.cycle) - 1), lastCheckedAt: state.last_checked_at || null,
      stale: age == null || !Number.isFinite(age) || age < 0 || age > 2 * 3600000, lastRun: publicRun(latest),
      changedWindows: { count: Number(results[0].results[0]?.count || 0), first: results[1].results.map(publicRun) },
      crossSystemAtomicSnapshot: false, requiresExplicitCorrection: true };
  } catch (error) {
    return { ...base, status: config.enabled ? 'unavailable' : 'disabled', reason: schemaMissing(error) ? 'orwii_history_review_schema_missing' : 'orwii_history_review_read_failed' };
  }
}
