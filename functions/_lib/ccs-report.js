import { getArchiveDatabase, getCoreDatabase } from './databases.js';
import { ccsAccount, ccsError } from './ccs-store.js';
import { loadFuelIdentityCandidates, loadFuelIdentityAssignments, resolveFuelIdentityAt } from './fleet-fuel-identities.js';
import { hasPermission } from '../../src/permissions.js';
import { readCcsSourceContract, applyCcsSourceContract } from './ccs-source-contract.js';
import { CCS_HEADERS, ccsSameSourceTime } from './ccs-import.js';
const all = async stmt => (await stmt.all()).results || [];
const CCS_READ_LIMIT = 20000;
const CORRECTION_REASONS = new Set(['review_source_correction', 'review_revision']);
const PRIVATE_SOURCE_FIELDS = new Set(['Jmeno', 'Poznámka']);
const personalAccess = user => Boolean(user?.id && hasPermission(user, 'ccs-fuel', 'view_personal'));
const adminAccess = user => { if (!user?.id || !hasPermission(user, '*', '*')) throw ccsError('ccs_forbidden'); };
export function ccsQuery(params, CCS_ACCOUNT) {
  const conditions = ['account=?'], args = [CCS_ACCOUNT];
  for (const [key, column, op] of [['from','day','>='],['to','day','<='],['plate','plate','='],['product','product','='],['driver','driver_id','=']]) {
    const value = params.get(key); if (!value) continue;
    if (value.length > 160 || (['from','to'].includes(key) && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))))) throw ccsError('ccs_invalid_query');
    conditions.push(`${column}${op}?`); args.push(value);
  }
  if (params.get('from') && params.get('to') && params.get('from') > params.get('to')) throw ccsError('ccs_invalid_query');
  const card = params.get('card');
  if (card) { if (!/^\d{4,19}$/.test(card)) throw ccsError('ccs_invalid_query'); conditions.push('card LIKE ?'); args.push('%' + card); }
  const state = params.get('state'); if (state) { if (!['accepted','review','duplicate'].includes(state)) throw ccsError('ccs_invalid_query'); conditions.push('state=?'); args.push(state); }
  const offset = Number(params.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) throw ccsError('ccs_invalid_query');
  return { where: conditions.join(' AND '), args, offset };
}
function manualIdentity(record, payload, kind) {
  const resolution = payload.identityResolution?.[kind];
  const storedId = kind === 'vehicle' ? record.vehicle_id : record.driver_id;
  if (resolution?.method === 'manual') return { status: resolution.targetId ? 'confirmed' : 'unmatched', targetId: resolution.targetId || null, method: 'manual' };
  if (resolution?.method === 'legacy_manual') return { status: resolution.targetId ? 'legacy_unverified' : 'unmatched', targetId: resolution.targetId || null, method: 'legacy_manual' };
  // Before KAI-35 automatic import never populated vehicle_id or driver_id.
  // Preserve those historical, evidence-backed row decisions without upgrading
  // a current automatic match merely because the other branch was confirmed.
  if (!payload.fuelIdentity && record.resolution_evidence && storedId && !payload.identityResolution) return { status: 'legacy_unverified', targetId: storedId, method: 'legacy_manual' };
  return null;
}
function overlayCcsRecord(record, context) {
  const payload = JSON.parse(record.payload_json);
  if (context.contract && record.day >= context.contract.validFrom && (!context.contract.validTo || record.day <= context.contract.validTo)) {
    applyCcsSourceContract(Object.assign(payload, { accountId: record.account, product: record.product, warnings: payload.warnings || [] }), context.contract);
  }
  const verified = payload.time?.timezoneVerified === true && payload.unitVerified === true;
  const automatic = verified && context.identities.available ? resolveFuelIdentityAt(context.identities.assignments, {
    source: 'ccs', accountId: record.account, occurredAt: payload.time.utc,
    intervalFrom: payload.time.from, intervalTo: payload.time.to, timePrecision: payload.time.precision,
    signals: [{ system: 'ccs_card', value: record.card }]
  }) : { vehicle: { status: 'unmatched', targetId: null, reasons: [!verified ? 'source_contract_not_verified' : 'identity_registry_not_ready'] }, person: { status: 'unmatched', targetId: null, reasons: ['person_confirmation_required'] } };
  const vehicle = manualIdentity(record, payload, 'vehicle') || automatic.vehicle;
  // Card history never identifies a person, even when it stores a holder name.
  const person = manualIdentity(record, payload, 'person') || { status: 'unmatched', targetId: null, reasons: ['person_confirmation_required'] };
  payload.fuelIdentity = { vehicle, person, scopeVersion: context.identities.scopeVersion };
  return { ...record, vehicle_id: vehicle.targetId || null, driver_id: person.targetId || null, payload_json: JSON.stringify(payload) };
}
async function ccsReadContext(env, account) {
  return { identities: await loadFuelIdentityAssignments(env, { source: 'ccs', accountId: account }), contract: readCcsSourceContract(env, account) };
}
function publicRow(record, detail = false, canViewPersonal = false) {
  const p = JSON.parse(record.payload_json);
  const { card, payload_json, driver_id, driver_label, resolution_evidence, ...r } = record;
  const source = detail ? Object.fromEntries(CCS_HEADERS.filter(key => canViewPersonal || !PRIVATE_SOURCE_FIELDS.has(key)).map(key => [key, key === 'Číslo karty' ? '•••• ' + card.slice(-4) : p.raw?.[key] ?? ''])) : null;
  return { ...r, cardDisplay: '•••• ' + card.slice(-4), localTime: p.time.local, utcTime: p.time.utc, timezoneVerified: p.time.timezoneVerified === true, quantityMicros: p.quantityMicros, unit: p.unit, unitVerified: p.unitVerified === true, category: p.category, netMinor: p.netMinor, vatMinor: p.vatMinor, invoiceId: p.invoiceId, billing: p.billing, merchant: p.merchant,
    vehicleIdentity: p.fuelIdentity?.vehicle || { status: 'unmatched' },
    personalDataVisible: canViewPersonal,
    ...(canViewPersonal ? { driver_id, driver_label, resolution_evidence, personIdentity: p.fuelIdentity?.person || { status: 'unmatched' } } : { personIdentity: { status: 'restricted' } }),
    ...(detail ? { source, warnings: p.warnings, odometer: p.odometer, merchantAddress: p.merchantAddress } : {}) };
}
// Select only report fields. Raw notes and the complete original export are not
// copied into aggregate memory. One bounded archive query supplies page, counts,
// groups and export; the same current identity snapshot is applied to every row.
const REPORT_COLUMNS = `id,account,export_hash,source_row,day,card,plate,product,driver_label,currency,gross_minor,state,reason,linked_to,vehicle_id,driver_id,resolution_evidence,updated_at,
  json_object('time',json(json_extract(payload_json,'$.time')),'quantityMicros',json_extract(payload_json,'$.quantityMicros'),'unit',json_extract(payload_json,'$.unit'),'unitVerified',json(CASE WHEN json_extract(payload_json,'$.unitVerified')=1 THEN 'true' ELSE 'false' END),
  'category',json_extract(payload_json,'$.category'),'netMinor',json_extract(payload_json,'$.netMinor'),'vatMinor',json_extract(payload_json,'$.vatMinor'),'invoiceId',json_extract(payload_json,'$.invoiceId'),'billing',json_extract(payload_json,'$.billing'),'merchant',json_extract(payload_json,'$.merchant'),
  'identityResolution',json(json_extract(payload_json,'$.identityResolution')),'fuelIdentity',json(json_extract(payload_json,'$.fuelIdentity')),'warnings',json(COALESCE(json_extract(payload_json,'$.warnings'),'[]')),
  'raw',json_object('Datum transakce',json_extract(payload_json,'$.raw."Datum transakce"'),'Čas transakce',json_extract(payload_json,'$.raw."Čas transakce"'))) AS payload_json`;
async function ccsReadRows(env, params, canViewPersonal = false) {
  if (params.get('driver') && !canViewPersonal) throw ccsError('ccs_forbidden');
  const account = ccsAccount(env), binding = getArchiveDatabase(env), db = typeof binding.withSession === 'function' ? binding.withSession('first-primary') : binding;
  const q = ccsQuery(params, account);
  const records = await all(db.prepare(`SELECT ${REPORT_COLUMNS} FROM ccs_observations WHERE ${q.where} ORDER BY day DESC,id LIMIT ?`).bind(...q.args, CCS_READ_LIMIT + 1));
  if (records.length > CCS_READ_LIMIT) throw ccsError('ccs_export_limit');
  const context = await ccsReadContext(env, account);
  return { q, records: records.map(record => overlayCcsRecord(record, context)), context };
}
function addAmount(target, field, value) {
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(target[field] + value)) throw ccsError('ccs_sum_overflow');
  target[field] += value;
}
export async function ccsReport(env, params, user) {
  const canViewPersonal = personalAccess(user);
  const { q, records, context } = await ccsReadRows(env, params, canViewPersonal);
  const totals = new Map(), grouped = { vehicles: new Map(), drivers: new Map(), months: new Map() };
  let review = 0;
  for (const record of records) {
    if (record.state === 'review') review++;
    if (record.state !== 'accepted') continue;
    const payload = JSON.parse(record.payload_json), currency = record.currency;
    const total = totals.get(currency) || { currency, count: 0, grossMinor: 0, netMinor: 0, vatMinor: 0 }; total.count++;
    for (const [field, value] of [['grossMinor', record.gross_minor], ['netMinor', payload.netMinor], ['vatMinor', payload.vatMinor]]) addAmount(total, field, value);
    totals.set(currency, total);
    for (const [name, key] of [['vehicles', record.vehicle_id], ['drivers', record.driver_id], ['months', record.day.slice(0, 7)]]) {
      if (name === 'drivers' && !canViewPersonal) continue;
      const id = JSON.stringify([key, currency]), group = grouped[name].get(id) || { key, currency, count: 0, grossMinor: 0 };
      group.count++; addAmount(group, 'grossMinor', record.gross_minor); grouped[name].set(id, group);
    }
  }
  const groups = Object.fromEntries(Object.entries(grouped).map(([name, values]) => [name, [...values.values()].sort((a, b) => b.grossMinor - a.grossMinor || String(a.key).localeCompare(String(b.key))).slice(0, 200)]));
  const list = records.slice(q.offset, q.offset + 100);
  return { rows: list.map(r => publicRow(r, false, canViewPersonal)), total: records.length, nextOffset: q.offset + list.length < records.length ? q.offset + list.length : null,
    totals: [...totals.values()].sort((a, b) => String(a.currency).localeCompare(String(b.currency))), groups, groupLimit: 200,
    groupsTruncated: Object.values(grouped).some(values => values.size > 200), pendingReview: review,
    identityReady: context.identities.available, identityScopeVersion: context.identities.scopeVersion, readLimit: CCS_READ_LIMIT, personalDataVisible: canViewPersonal,
    fuelLitres: null, averagePricePerLitre: null, consumption: { available: false, reason: 'Nákup paliva není měřená spotřeba. Pro spotřebu chybí měřené údaje ve stejném období.' } };
}
export async function ccsDetail(env, recordId, user) {
  const CCS_ACCOUNT = ccsAccount(env);
  const row = await getArchiveDatabase(env).prepare('SELECT * FROM ccs_observations WHERE account=? AND id=?').bind(CCS_ACCOUNT, recordId).first();
  if (!row) throw ccsError('ccs_not_found');
  return publicRow(overlayCcsRecord(row, await ccsReadContext(env, CCS_ACCOUNT)), true, personalAccess(user));
}
export async function ccsOptions(env, user) {
  if (!user?.id || !hasPermission(user, '*', '*')) return { vehicles: [], drivers: [], canManage: false, vehiclesReady: false, personsReady: false, reason: 'personal_directory_restricted' };
  const candidates = await loadFuelIdentityCandidates(env, user);
  return { ...candidates, drivers: candidates.persons, canManage: true };
}
export async function resolveCcsObservation(env, input, user, now = Date.now()) {
  adminAccess(user);
  const CCS_ACCOUNT = ccsAccount(env), db = getArchiveDatabase(env), actor = user?.id;
  if (!input || !['accept_new','duplicate','assign','replace'].includes(input.action) || typeof input.evidence !== 'string' || input.evidence.trim().length < 8 || input.evidence.length > 2000) throw ccsError('ccs_resolution_evidence_required');
  if (input.action === 'replace') return replaceCcsObservation(env, input, user, now);
  const row = await db.prepare('SELECT * FROM ccs_observations WHERE account=? AND id=?').bind(CCS_ACCOUNT, input.id).first();
  if (!row) throw ccsError('ccs_not_found');
  if (input.expectedUpdatedAt !== row.updated_at) throw ccsError('ccs_resolution_conflict');
  let vehicle = row.vehicle_id, driver = row.driver_id, state = row.state, linked = row.linked_to;
  const payload = JSON.parse(row.payload_json);
  if (input.action === 'assign') {
    const candidates = await loadFuelIdentityCandidates(env, user);
    if (!payload.fuelIdentity && row.resolution_evidence && !payload.identityResolution) {
      payload.identityResolution = {};
      for (const [kind, targetId] of [['vehicle', row.vehicle_id], ['person', row.driver_id]]) {
        if (targetId) payload.identityResolution[kind] = { method: 'legacy_manual', targetId, evidenceId: row.resolution_evidence, confirmedAt: row.updated_at, legacyEvidence: true };
      }
    }
    payload.identityResolution ||= {};
    if (Object.hasOwn(input, 'vehicleId')) {
      if (input.vehicleId && (!candidates.vehiclesReady || !candidates.vehicles.some(candidate => candidate.id === input.vehicleId))) throw ccsError('ccs_vehicle_not_found');
      vehicle = input.vehicleId || null;
    }
    if (Object.hasOwn(input, 'driverId')) {
      if (input.driverId && (!candidates.personsReady || !candidates.persons.some(candidate => candidate.id === input.driverId))) throw ccsError('ccs_driver_not_found');
      driver = input.driverId || null;
    }
    if (!Object.hasOwn(input, 'vehicleId') && !Object.hasOwn(input, 'driverId')) throw ccsError('ccs_invalid_query');
    if (Object.hasOwn(input, 'vehicleId')) payload.identityResolution.vehicle = { method: 'manual', targetId: vehicle, confirmedByUserId: actor, evidenceId: input.evidence.trim() };
    if (Object.hasOwn(input, 'driverId')) payload.identityResolution.person = { method: 'manual', targetId: driver, confirmedByUserId: actor, evidenceId: input.evidence.trim() };
  } else {
    if (row.state !== 'review') throw ccsError('ccs_resolution_conflict');
    if (input.action === 'accept_new' && CORRECTION_REASONS.has(row.reason)) throw ccsError('ccs_correction_requires_replacement');
    if (input.action === 'duplicate') {
      const target = await db.prepare(`SELECT id FROM ccs_observations WHERE account=? AND id=? AND state='accepted' AND id<>?`).bind(CCS_ACCOUNT, input.targetId || '', row.id).first();
      if (!target) throw ccsError('ccs_duplicate_target_invalid');
      linked = target.id; state = 'duplicate';
    } else { state = 'accepted'; }
  }
  const event = crypto.randomUUID(), at = new Date(Math.max(now, Date.parse(row.updated_at) + 1)).toISOString();
  if (input.action === 'assign') {
    if (Object.hasOwn(input, 'vehicleId')) payload.identityResolution.vehicle.confirmedAt = at;
    if (Object.hasOwn(input, 'driverId')) payload.identityResolution.person.confirmedAt = at;
  }
  // A failed optimistic update must roll back its audit as well.
  await db.batch([
    db.prepare(`UPDATE ccs_observations SET state=?,linked_to=?,vehicle_id=?,driver_id=?,payload_json=?,resolution_evidence=?,updated_at=? WHERE id=? AND account=? AND updated_at=?`).bind(state, linked, vehicle, driver, JSON.stringify(payload), input.evidence.trim(), at, row.id, CCS_ACCOUNT, row.updated_at),
    db.prepare(`INSERT INTO ccs_fence_checks VALUES(?,changes())`).bind(event),
    db.prepare(`INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)`).bind(event, CCS_ACCOUNT, at, actor, input.action, row.id, JSON.stringify({ evidence: input.evidence.trim(), before: { state: row.state, vehicle: row.vehicle_id, driver: row.driver_id }, after: { state, vehicle, driver, linked } })),
    db.prepare(`DELETE FROM ccs_fence_checks WHERE id=?`).bind(event)
  ]);
  return ccsDetail(env, row.id, user);
}

function compatibleCorrection(original, correction) {
  if (!original || original.id === correction.id || original.account !== correction.account || original.state !== 'accepted') return false;
  const before = JSON.parse(original.payload_json), after = JSON.parse(correction.payload_json);
  // There is no provider transaction ID. Require the exact source event and
  // printed time, then a human decision identifying the two receipts. A vague
  // date-only coincidence or a new guessed UTC value cannot replace a cost.
  return Boolean(before.eventCandidateKey && before.eventCandidateKey === after.eventCandidateKey &&
    before.time?.local && after.time?.local && ccsSameSourceTime(before, after));
}
function primaryArchive(env) {
  const db = getArchiveDatabase(env);
  return typeof db.withSession === 'function' ? db.withSession('first-primary') : db;
}
export async function ccsCorrectionPreview(env, recordId, targetId, user) {
  adminAccess(user);
  const account = ccsAccount(env), db = primaryArchive(env);
  const correction = await db.prepare('SELECT * FROM ccs_observations WHERE account=? AND id=?').bind(account, recordId).first();
  if (!correction) throw ccsError('ccs_not_found');
  if (correction.state !== 'review' || !CORRECTION_REASONS.has(correction.reason)) throw ccsError('ccs_resolution_conflict');
  const originals = targetId
    ? [await db.prepare('SELECT * FROM ccs_observations WHERE account=? AND id=?').bind(account, targetId).first()].filter(Boolean)
    : await all(db.prepare("SELECT * FROM ccs_observations WHERE account=? AND day=? AND card=? AND product=? AND state='accepted' ORDER BY id LIMIT 201").bind(account, correction.day, correction.card, correction.product));
  if (originals.length > 200) throw ccsError('ccs_correction_candidates_limit');
  const candidates = originals.filter(row => compatibleCorrection(row, correction));
  if (targetId && candidates.length !== 1) throw ccsError('ccs_correction_target_invalid');
  const context = await ccsReadContext(env, account);
  return {
    correction: publicRow(overlayCcsRecord(correction, context), false, true),
    candidates: candidates.map(row => publicRow(overlayCcsRecord(row, context), false, true)),
    canReplace: candidates.length > 0,
    message: 'Potvrzení vyřadí vybraný původní řádek z nákladů a zahrne opravený řádek. Oba originály a dosavadní potvrzení zůstanou v historii.'
  };
}
function carriedIdentity(original, replacement) {
  const before = JSON.parse(original.payload_json), after = JSON.parse(replacement.payload_json);
  const resolution = { ...(after.identityResolution || {}) };
  for (const [kind, field] of [['vehicle', 'vehicle_id'], ['person', 'driver_id']]) {
    if (Object.hasOwn(resolution, kind)) continue;
    const decision = before.identityResolution?.[kind];
    if (['manual', 'legacy_manual'].includes(decision?.method)) resolution[kind] = { ...decision };
    else if (!before.fuelIdentity && !before.identityResolution && original.resolution_evidence && original[field]) {
      resolution[kind] = { method: 'legacy_manual', targetId: original[field], evidenceId: original.resolution_evidence, confirmedAt: original.updated_at, legacyEvidence: true };
    }
  }
  if (Object.keys(resolution).length) after.identityResolution = resolution;
  return { payload: after,
    vehicle: Object.hasOwn(resolution, 'vehicle') ? resolution.vehicle.targetId || null : replacement.vehicle_id,
    person: Object.hasOwn(resolution, 'person') ? resolution.person.targetId || null : replacement.driver_id };
}
async function replaceCcsObservation(env, input, user, now) {
  const account = ccsAccount(env), db = primaryArchive(env), actor = user.id;
  if (!/^[a-zA-Z0-9._:-]{8,128}$/.test(input.requestId || '') ||
    ![input.id, input.targetId, input.expectedUpdatedAt, input.expectedTargetUpdatedAt].every(value => typeof value === 'string' && value.length > 0 && value.length <= 256)) throw ccsError('ccs_correction_request_invalid');
  const request = { version: 1, action: 'replace', id: input.id, targetId: input.targetId, expectedUpdatedAt: input.expectedUpdatedAt,
    expectedTargetUpdatedAt: input.expectedTargetUpdatedAt, evidence: input.evidence.trim(), actor };
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(request)));
  const requestHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const eventId = `correction:${account}:${input.requestId}`;
  const receipt = async () => {
    const row = await db.prepare("SELECT detail_json FROM ccs_events WHERE id=? AND account=? AND action='correction_replaced'").bind(eventId, account).first();
    if (!row) return null;
    const value = JSON.parse(row.detail_json);
    if (value.requestHash !== requestHash) throw ccsError('ccs_resolution_conflict');
    return value;
  };
  const finish = async replayed => ({ ...await ccsDetail(env, input.id, user), correctionResolution: { requestId: input.requestId, originalId: input.targetId, replayed } });
  if (await receipt()) return finish(true);
  const correction = await db.prepare('SELECT * FROM ccs_observations WHERE account=? AND id=?').bind(account, input.id).first();
  const original = await db.prepare('SELECT * FROM ccs_observations WHERE account=? AND id=?').bind(account, input.targetId).first();
  if (!correction || !original) throw ccsError('ccs_not_found');
  if (correction.state !== 'review' || !CORRECTION_REASONS.has(correction.reason) || correction.updated_at !== input.expectedUpdatedAt || original.updated_at !== input.expectedTargetUpdatedAt) throw ccsError('ccs_resolution_conflict');
  if (!compatibleCorrection(original, correction)) throw ccsError('ccs_correction_target_invalid');
  const identity = carriedIdentity(original, correction);
  const at = new Date(Math.max(now, Date.parse(original.updated_at) + 1, Date.parse(correction.updated_at) + 1)).toISOString();
  const checkOriginal = crypto.randomUUID(), checkCorrection = crypto.randomUUID();
  const audit = { requestId: input.requestId, requestHash, evidence: request.evidence,
    original: { id: original.id, updatedAt: original.updated_at, grossMinor: original.gross_minor, currency: original.currency, exportHash: original.export_hash },
    correction: { id: correction.id, updatedAt: correction.updated_at, grossMinor: correction.gross_minor, currency: correction.currency, exportHash: correction.export_hash },
    identityDecisionsPreserved: true };
  try {
    await db.batch([
      db.prepare("UPDATE ccs_observations SET state='duplicate',reason='superseded_by_correction',linked_to=?,updated_at=? WHERE account=? AND id=? AND state='accepted' AND updated_at=?").bind(correction.id, at, account, original.id, input.expectedTargetUpdatedAt),
      db.prepare('INSERT INTO ccs_fence_checks VALUES(?,changes())').bind(checkOriginal),
      db.prepare("UPDATE ccs_observations SET state='accepted',reason='confirmed_source_correction',linked_to=NULL,vehicle_id=?,driver_id=?,payload_json=?,resolution_evidence=?,updated_at=? WHERE account=? AND id=? AND state='review' AND updated_at=?").bind(identity.vehicle, identity.person, JSON.stringify(identity.payload), request.evidence, at, account, correction.id, input.expectedUpdatedAt),
      db.prepare('INSERT INTO ccs_fence_checks VALUES(?,changes())').bind(checkCorrection),
      db.prepare('INSERT INTO ccs_events VALUES(?,?,?,?,?,?,?)').bind(eventId, account, at, actor, 'correction_replaced', correction.id, JSON.stringify(audit)),
      db.prepare('DELETE FROM ccs_fence_checks WHERE id IN (?,?)').bind(checkOriginal, checkCorrection)
    ]);
  } catch (error) {
    if (await receipt()) return finish(true);
    if (/constraint|SQLITE_CONSTRAINT/i.test(String(error?.message || ''))) throw ccsError('ccs_resolution_conflict');
    throw error;
  }
  if (!(await receipt())) throw ccsError('ccs_storage_unavailable');
  return finish(false);
}
export async function saveCcsCardAssignment(env, input, actor) {
  const CCS_ACCOUNT = ccsAccount(env);
  const db = getCoreDatabase(env);
  if (!/^\d{19}$/.test(input.cardId || '') || typeof input.evidence !== 'string' || input.evidence.trim().length < 8 || input.evidence.length > 2000) throw ccsError('ccs_resolution_evidence_required');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input.validFrom || '') || (input.validTo && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input.validTo))) throw ccsError('ccs_invalid_interval');
  const from = new Date(input.validFrom), to = input.validTo ? new Date(input.validTo) : null;
  if (!Number.isFinite(+from) || (to && (!Number.isFinite(+to) || +to <= +from))) throw ccsError('ccs_invalid_interval');
  if (!(await db.prepare('SELECT vehicle_id FROM fleet_vehicle_external_aliases WHERE vehicle_id=? LIMIT 1').bind(input.vehicleId).first())) throw ccsError('ccs_vehicle_not_found');
  const at = new Date().toISOString(), aliasId = crypto.randomUUID();
  const result = await db.prepare(`INSERT INTO fleet_vehicle_external_aliases(id,vehicle_id,external_system,external_key,status,match_method,confidence,valid_from,valid_to,metadata_json,created_at,updated_at) SELECT ?,?,'ccs_card',?,'active','documented_ccs_assignment','verified',?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM fleet_vehicle_external_aliases WHERE external_system='ccs_card' AND json_extract(metadata_json,'$.accountId')=? AND json_extract(metadata_json,'$.cardId')=? AND status IN ('active','historical') AND valid_from<? AND (valid_to IS NULL OR valid_to>?))`).bind(aliasId, input.vehicleId, `${CCS_ACCOUNT}:${input.cardId}:${from.toISOString()}`, from.toISOString(), to?.toISOString() || null, JSON.stringify({ accountId: CCS_ACCOUNT, cardId: input.cardId, sourceEvidenceId: input.evidence.trim(), historicalIdentityVerified: true, createdBy: actor, sourceSystem: 'ccs' }), at, at, CCS_ACCOUNT, input.cardId, to?.toISOString() || '9999-12-31', from.toISOString()).run();
  if (result.meta.changes !== 1) throw ccsError('ccs_assignment_overlap');
  return { id: aliasId, saved: true, automaticMatching: false, reason: 'Časové pásmo CCS dosud není ověřeno.' };
}
export function ccsCsvCell(value) { const s = String(value ?? ''); return '"' + (/^[\s]*[=+@-]/.test(s) ? "'" + s : s).replaceAll('"', '""') + '"'; }
export async function ccsCsv(env, params, user) {
  const canViewPersonal = personalAccess(user);
  const { records: found } = await ccsReadRows(env, params, canViewPersonal);
  const matrix = [['ID','Datum','Čas dle CCS','Čas UTC','Pásmo ověřeno','Karta','SPZ',...(canViewPersonal ? ['Jméno dle CCS'] : []),'Vozidlo ID',...(canViewPersonal ? ['Osoba ID'] : []),'Vazba vozidla',...(canViewPersonal ? ['Vazba osoby'] : []),'Produkt','Množství','Jednotka','Jednotka ověřena','Bez DPH','DPH','Celkem','Měna','Stav','Faktura']];
  for (const r of found) { const p = publicRow(r, false, canViewPersonal); matrix.push([r.id,r.day,p.localTime,p.utcTime,p.timezoneVerified?'ano':'ne',p.cardDisplay,r.plate,...(canViewPersonal ? [p.driver_label] : []),r.vehicle_id,...(canViewPersonal ? [p.driver_id] : []),p.vehicleIdentity.status,...(canViewPersonal ? [p.personIdentity.status] : []),r.product,p.quantityMicros/1e6,p.unit,p.unitVerified?'ano':'ne',p.netMinor/100,p.vatMinor/100,r.gross_minor/100,r.currency,r.state,p.invoiceId]); }
  return '\uFEFF' + matrix.map(r => r.map(ccsCsvCell).join(';')).join('\r\n');
}
