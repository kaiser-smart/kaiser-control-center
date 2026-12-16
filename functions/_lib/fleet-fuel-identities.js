import { getArchiveDatabase, getCoreDatabase } from './databases.js';
import { hasPermission } from '../../src/permissions.js';
import { loadFuelIdentityVehicleDirectory } from './fuel-identity-vehicle-directory.js';

const MAX_ASSIGNMENTS = 20000;
const MAX_PREVIEW_ROWS = 20000;
const MAX_TARGETS = 5000;
const SYSTEMS = Object.freeze({
  orwii_vehicle_id: { source: 'orwii', targetType: 'vehicle' },
  orwii_fuel_chip: { source: 'orwii', targetType: 'vehicle' },
  orwii_driver_id: { source: 'orwii', targetType: 'person' },
  orwii_driver_chip: { source: 'orwii', targetType: 'person' },
  ccs_card: { source: 'ccs', targetType: 'vehicle' }
});
const text = value => String(value ?? '').trim();
const fields = 'id,source,account_id,external_system,external_key,target_type,target_id,valid_from,valid_to,evidence_id,confirmed_by_user_id,confirmed_at,updated_by_user_id,updated_at,status,version';

export class FuelIdentityError extends Error {
  constructor(code, status = 400) {
    super({
      fuel_identity_forbidden: 'K osobním vazbám a jejich potvrzování nemáte oprávnění.',
      fuel_identity_account_not_configured: 'Identita zákaznického účtu zdroje není potvrzená.',
      fuel_identity_scope_mismatch: 'Vazba nepatří nastavenému účtu zdroje.',
      fuel_identity_schema_missing: 'Evidence historie vazeb zatím není připravená.',
      fuel_identity_overlap: 'Ve stejném období už existuje potvrzené přidělení tohoto identifikátoru.',
      fuel_identity_conflicting_signals: 'Dotčený výdej má jiný potvrzený cíl podle druhého identifikátoru. Nejprve opravte doložený rozpor.',
      fuel_identity_preview_changed: 'Podklady se od náhledu změnily. Načtěte nový náhled.',
      fuel_identity_scope_changed: 'Historii vazeb mezitím změnil jiný požadavek. Načtěte nový náhled.',
      fuel_identity_target_not_found: 'Cíl musí být doložený v hlavní evidenci vozidel nebo zaměstnanců.',
      fuel_identity_request_conflict: 'Stejný identifikátor požadavku už patří jinému rozhodnutí.',
      fuel_identity_scan_limit: 'Rozsah překračuje bezpečný limit náhledu. Zvolte kratší období.',
      fuel_identity_source_changed: 'Během kontroly přibyly nebo se změnily zdrojové výdeje. Obnovte seznam.',
      fuel_identity_source_revision_missing: 'Evidence vyžaduje migraci kontroly změn zdrojových výdejů.',
      fuel_identity_not_found: 'Potvrzená vazba nebyla nalezena.',
      fuel_identity_read_failed: 'Podklady pro vazby se nepodařilo spolehlivě načíst.'
    }[code] || 'Neplatný požadavek na potvrzení identity.');
    this.name = 'FuelIdentityError';
    this.code = code;
    this.status = status;
  }
}
const fail = (code, status) => { throw new FuelIdentityError(code, status); };
const isMissingSchema = error => /no such table:\s*(?:main\.)?fleet_fuel_identity_/i.test(String(error?.message || ''));

function safeText(value, min = 1, max = 160) {
  if (typeof value !== 'string') fail('fuel_identity_invalid_input');
  const result = value.trim();
  if (result.length < min || result.length > max || /[\u0000-\u001f\u007f]/.test(result)) fail('fuel_identity_invalid_input');
  return result;
}
function instant(value) {
  if (typeof value !== 'string') return NaN;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts || +parts[4] > 23 || +parts[5] > 59 || +parts[6] > 59) return NaN;
  const day = `${parts[1]}-${parts[2]}-${parts[3]}`;
  const midnight = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(+midnight) || midnight.toISOString().slice(0, 10) !== day) return NaN;
  if (parts[8] !== 'Z' && (+parts[8].slice(1, 3) > 14 || +parts[8].slice(4) > 59 || (+parts[8].slice(1, 3) === 14 && +parts[8].slice(4) !== 0))) return NaN;
  return Date.parse(value);
}
function timestamp(value) {
  const ms = instant(value);
  if (!Number.isFinite(ms)) fail('fuel_identity_invalid_interval');
  return new Date(ms).toISOString();
}
export function normalizeFuelIdentityKey(system, value) {
  if (!SYSTEMS[system] || typeof value !== 'string') return '';
  const key = value.trim();
  if (!key || key.length > 160 || /[\u0000-\u001f\u007f]/.test(key)) return '';
  if (system === 'ccs_card') return /^\d{19}$/.test(key) ? key : '';
  if (system.endsWith('_chip')) return /^[a-z0-9\s:_-]+$/i.test(key) ? key.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
  return key;
}
function sourceIdentifier(value) {
  return typeof value === 'string' ? value.trim() : Number.isSafeInteger(value) ? String(value) : '';
}

/** Source fields are retained separately; a source name never confirms a person. */
export function normalizeOrwiiPerson(row = {}) {
  const driver = row?.driver && typeof row.driver === 'object' ? row.driver : {};
  return {
    personExternalId: sourceIdentifier(driver.id ?? row.driverId ?? row.driver_id),
    personChipId: sourceIdentifier(row.driverIdentifierValue ?? row.driverChipId ?? row.driver_chip_id),
    personName: text(driver.name || driver.fullName || [driver.firstName, driver.lastName].filter(Boolean).join(' ') || row.driverName || row.driver_name),
    personIdentitySource: 'orwii',
    personIdentityConfirmed: false
  };
}

export function fuelIdentityAccount(env, source) {
  if (!['orwii', 'ccs'].includes(source)) fail('fuel_identity_invalid_source');
  const value = source === 'orwii' ? text(env?.ORWII_IDENTITY_ACCOUNT_ID) : text(env?.CCS_ACCOUNT_ID);
  if (!value || value.length > 160 || /[\u0000-\u001f\u007f]/.test(value)) return '';
  return value;
}
export function fuelIdentitySources(env = {}) {
  return ['orwii', 'ccs'].map(source => ({ source, accountId: fuelIdentityAccount(env, source), configured: Boolean(fuelIdentityAccount(env, source)) }));
}
function requireScope(env, source, requestedAccount) {
  const accountId = fuelIdentityAccount(env, source);
  if (!accountId) fail('fuel_identity_account_not_configured', 409);
  if (requestedAccount !== accountId) fail('fuel_identity_scope_mismatch', 403);
  return accountId;
}
function authorize(user) {
  if (!text(user?.id) || !hasPermission(user, '*', '*')) fail('fuel_identity_forbidden', 403);
  return text(user.id);
}
function rowToAssignment(row) {
  return {
    id: row.id, source: row.source, accountId: row.account_id, system: row.external_system,
    externalKey: row.external_key, targetType: row.target_type, targetId: row.target_id,
    validFrom: row.valid_from, validTo: row.valid_to || null, evidenceId: row.evidence_id,
    confirmedByUserId: row.confirmed_by_user_id, confirmedAt: row.confirmed_at,
    updatedByUserId: row.updated_by_user_id, updatedAt: row.updated_at,
    status: row.status, version: Number(row.version)
  };
}
async function all(statement) {
  const result = await statement.all();
  if (result?.success === false || !Array.isArray(result?.results)) fail('fuel_identity_read_failed', 503);
  return result.results;
}
function primaryCore(env) {
  const db = getCoreDatabase(env);
  return typeof db.withSession === 'function' ? db.withSession('first-primary') : db;
}
async function orwiiSourceRevision(db) {
  try {
    const row = await db.prepare('SELECT CAST(revision AS TEXT) AS revision FROM fleet_orwii_fuel_revision WHERE id=1').first();
    if (!/^\d+$/.test(row?.revision || '')) fail('fuel_identity_source_revision_missing', 503);
    return row.revision;
  } catch (error) {
    if (/no such table.*fleet_orwii_fuel_revision/.test(String(error?.message || ''))) fail('fuel_identity_source_revision_missing', 503);
    throw error;
  }
}
export async function loadFuelIdentityAssignments(env, { source, accountId } = {}) {
  const configured = fuelIdentityAccount(env, source);
  if (!configured) return { available: false, assignments: [], scopeVersion: null, reason: 'fuel_identity_account_not_configured' };
  requireScope(env, source, accountId);
  try {
    const db = primaryCore(env);
    // Both reads share one transaction/snapshot. A new revision cannot be
    // attached to an older set of assignments, even with D1 read replication.
    const results = await db.batch([
      db.prepare(`SELECT ${fields} FROM fleet_fuel_identity_assignments WHERE source=? AND account_id=? ORDER BY external_system,external_key,valid_from,id LIMIT ?`).bind(source, accountId, MAX_ASSIGNMENTS + 1),
      db.prepare('SELECT version FROM fleet_fuel_identity_scopes WHERE source=? AND account_id=?').bind(source, accountId)
    ]);
    if (results.length !== 2 || results.some(result => result?.success === false || !Array.isArray(result?.results))) fail('fuel_identity_read_failed', 503);
    const rows = results[0].results;
    if (rows.length > MAX_ASSIGNMENTS) fail('fuel_identity_scan_limit', 422);
    return { available: true, assignments: rows.map(rowToAssignment), scopeVersion: Number(results[1].results[0]?.version || 0), reason: null };
  } catch (error) {
    if (isMissingSchema(error)) return { available: false, assignments: [], scopeVersion: null, reason: 'fuel_identity_schema_missing' };
    throw error;
  }
}

function transactionInterval(input) {
  if (input.timePrecision && input.timePrecision !== 'instant') {
    if (!['minute', 'day'].includes(input.timePrecision)) return null;
    const from = instant(input.intervalFrom), to = instant(input.intervalTo);
    return Number.isFinite(from) && Number.isFinite(to) && to > from ? { from, to, point: false } : null;
  }
  const from = instant(input.occurredAt);
  return Number.isFinite(from) ? { from, to: from, point: true } : null;
}
function identityResult(status, targetId = null, reasons = [], candidateTargetIds = [], evidenceIds = []) {
  return { status, targetId, reasons: [...new Set(reasons)], candidateTargetIds: [...new Set(candidateTargetIds)].sort(), evidenceIds: [...new Set(evidenceIds)].sort() };
}
/** Resolve only documented assignments, never current plates, display names or card holders. */
export function resolveFuelIdentityAt(assignments = [], input = {}) {
  const interval = transactionInterval(input);
  const result = {};
  for (const targetType of ['vehicle', 'person']) {
    if (!['orwii', 'ccs'].includes(input.source) || !text(input.accountId)) {
      result[targetType] = identityResult('unmatched', null, ['source_account_not_confirmed']); continue;
    }
    if (!interval) { result[targetType] = identityResult('unmatched', null, ['transaction_time_unverified']); continue; }
    const signals = (Array.isArray(input.signals) ? input.signals : []).flatMap(signal => {
      const rule = SYSTEMS[signal?.system], key = normalizeFuelIdentityKey(signal?.system, signal?.value);
      return rule?.source === input.source && rule.targetType === targetType && key ? [{ system: signal.system, key }] : [];
    });
    if (!signals.length) { result[targetType] = identityResult('unmatched', null, ['source_identity_missing']); continue; }
    const overlapping = [], covering = [];
    for (const assignment of assignments) {
      if (assignment?.source !== input.source || assignment.accountId !== input.accountId || assignment.targetType !== targetType
        || assignment.status !== 'confirmed' || !text(assignment.id) || !text(assignment.targetId)
        || !text(assignment.evidenceId) || !text(assignment.confirmedByUserId) || !Number.isFinite(instant(assignment.confirmedAt))) continue;
      if (!signals.some(signal => assignment.system === signal.system && normalizeFuelIdentityKey(assignment.system, assignment.externalKey) === signal.key)) continue;
      const from = instant(assignment.validFrom), to = assignment.validTo ? instant(assignment.validTo) : Infinity;
      if (!Number.isFinite(from) || !(to > from)) continue;
      const overlaps = interval.point ? interval.from >= from && interval.from < to : from < interval.to && to > interval.from;
      if (!overlaps) continue;
      overlapping.push(assignment);
      if (from <= interval.from && (interval.point ? to > interval.from : to >= interval.to)) covering.push(assignment);
    }
    const candidateIds = [...new Set(overlapping.map(item => item.targetId))];
    const evidenceIds = overlapping.map(item => item.id);
    if (candidateIds.length > 1) result[targetType] = identityResult('ambiguous', null, ['conflicting_identity_assignments'], candidateIds, evidenceIds);
    else if (!covering.length) result[targetType] = identityResult('unmatched', null, [overlapping.length ? 'assignment_does_not_cover_time_precision' : 'confirmed_assignment_at_time_missing'], candidateIds, evidenceIds);
    else result[targetType] = identityResult('matched', covering[0].targetId, [], candidateIds, covering.map(item => item.id));
  }
  return result;
}

export function orwiiFuelIdentityInput(transaction, accountId) {
  return { source: 'orwii', accountId, occurredAt: transaction.timestamp || transaction.occurredAt || transaction.occurred_at,
    timePrecision: 'instant', signals: [
      { system: 'orwii_vehicle_id', value: sourceIdentifier(transaction.vehicleExternalId ?? transaction.orwiiVehicleId ?? transaction.orwii_vehicle_id) },
      { system: 'orwii_fuel_chip', value: sourceIdentifier(transaction.chipId ?? transaction.fuelChipId ?? transaction.fuel_chip_id) },
      { system: 'orwii_driver_id', value: sourceIdentifier(transaction.personExternalId) },
      { system: 'orwii_driver_chip', value: sourceIdentifier(transaction.personChipId) }
    ] };
}

export function normalizeFuelIdentityAssignment(input = {}) {
  const source = safeText(input.source), system = safeText(input.system), rule = SYSTEMS[system];
  const externalKey = normalizeFuelIdentityKey(system, input.externalKey);
  if (!rule || rule.source !== source || rule.targetType !== input.targetType || !externalKey) fail('fuel_identity_invalid_input');
  const validFrom = timestamp(input.validFrom), validTo = input.validTo ? timestamp(input.validTo) : null;
  if (validTo && validTo <= validFrom) fail('fuel_identity_invalid_interval');
  return { source, accountId: safeText(input.accountId), system, externalKey,
    targetType: input.targetType, targetId: safeText(input.targetId), validFrom, validTo,
    evidenceId: safeText(input.evidenceId, 8, 2000) };
}

/** Uses the same Vistos master and stable employee-card identities as the main modules. */
export async function loadFuelIdentityCandidates(env, user) {
  authorize(user);
  const results = await Promise.allSettled([
    loadFuelIdentityVehicleDirectory(env),
    all(getCoreDatabase(env).prepare('SELECT id,first_name,last_name,employment_status,start_date,source_system FROM employee_cards ORDER BY last_name COLLATE NOCASE,first_name COLLATE NOCASE,id LIMIT ?').bind(MAX_TARGETS + 1))
  ]);
  const fleet = results[0].status === 'fulfilled' ? results[0].value : null;
  const vehiclesReady = fleet?.complete === true;
  const vehicles = vehiclesReady ? fleet.vehicles : [];
  if (vehicles.length > MAX_TARGETS || (results[1].status === 'fulfilled' && results[1].value.length > MAX_TARGETS)) fail('fuel_identity_scan_limit', 422);
  const personsReady = results[1].status === 'fulfilled';
  const persons = personsReady ? results[1].value.map(person => ({ id: text(person.id), name: [person.first_name, person.last_name].map(text).filter(Boolean).join(' '), status: text(person.employment_status), startDate: text(person.start_date), source: 'employees', sourceSystem: text(person.source_system) })) : [];
  return { vehicles, persons, drivers: persons, vehiclesReady, personsReady, includesFormerEmployees: true,
    vehicleDirectory: { complete: vehiclesReady, includesInactive: true, loadedCount: fleet?.loadedCount || 0,
      reportedCount: fleet?.reportedCount ?? null, limit: fleet?.limit ?? MAX_TARGETS, snapshotAtomic: false,
      reason: fleet?.reason || (!vehiclesReady ? 'vistos_master_unavailable' : null) },
    matchingByCurrentPlateOrName: 'proposal_only', reason: !vehiclesReady ? fleet?.reason || 'vistos_master_unavailable' : !personsReady ? 'employee_directory_unavailable' : null };
}

const plateKey = value => text(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
const personNameKey = value => text(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean).sort().join(' ');
function identityIndexes(directory) {
  const vehicles = new Map(), persons = new Map();
  for (const [items, index, keyForItem] of [[directory.vehicles, vehicles, item => plateKey(item.plate)], [directory.persons, persons, item => personNameKey(item.name)]]) {
    for (const item of items) {
      const key = keyForItem(item);
      if (!key) continue;
      const group = index.get(key) || [];
      group.push(item); index.set(key, group);
    }
  }
  return { vehicles, persons };
}
function addProposal(groups, transaction, type, resolution, indexes) {
  if (resolution.status === 'matched') return;
  const primarySystem = type === 'vehicle' ? 'orwii_vehicle_id' : 'orwii_driver_id';
  const chipSystem = type === 'vehicle' ? 'orwii_fuel_chip' : 'orwii_driver_chip';
  const primary = normalizeFuelIdentityKey(primarySystem, type === 'vehicle' ? transaction.vehicleExternalId : transaction.personExternalId);
  const chip = normalizeFuelIdentityKey(chipSystem, type === 'vehicle' ? transaction.chipId : transaction.personChipId);
  const system = primary ? primarySystem : chip ? chipSystem : '';
  const externalKey = primary || chip;
  const key = `${type}:${system || 'missing'}:${externalKey}`;
  const group = groups.get(key) || { key, source: 'orwii', targetType: type, system, externalKey,
    transactionCount: 0, observedFrom: '', observedTo: '', reviewStatus: system ? 'needs_evidence' : 'missing_identity',
    reasons: new Set(), sourceNames: new Set(), licensePlates: new Set(), chips: new Set(), products: new Map(), candidates: new Map(), sampleTransactionIds: [] };
  group.transactionCount++;
  if (Number.isFinite(instant(transaction.timestamp))) {
    const time = new Date(instant(transaction.timestamp)).toISOString();
    if (!group.observedFrom || time < group.observedFrom) group.observedFrom = time;
    if (!group.observedTo || time > group.observedTo) group.observedTo = time;
  }
  if (group.sampleTransactionIds.length < 5) group.sampleTransactionIds.push(transaction.externalId);
  for (const reason of resolution.reasons || []) group.reasons.add(reason);
  if (resolution.status === 'ambiguous') group.reviewStatus = 'conflict';
  if (type === 'vehicle' && transaction.licensePlate) group.licensePlates.add(transaction.licensePlate);
  const name = type === 'vehicle' ? transaction.vehicleName : transaction.personName;
  if (name) group.sourceNames.add(name);
  if (chip) group.chips.add(chip);
  const product = group.products.get(transaction.fuelType) || { product: transaction.fuelType, unit: 'l', count: 0, quantity: 0 };
  product.count++;
  if (Number.isFinite(transaction.liters)) product.quantity += transaction.liters;
  group.products.set(transaction.fuelType, product);
  const lookup = type === 'vehicle' ? plateKey(transaction.licensePlate) : personNameKey(transaction.personName);
  for (const candidate of (type === 'vehicle' ? indexes.vehicles : indexes.persons).get(lookup) || []) {
    group.candidates.set(candidate.id, { ...candidate, matchReason: type === 'vehicle' ? 'exact_current_license_plate' : 'exact_current_name_tokens', proposalOnly: true });
  }
  if (type === 'vehicle' && /_\d+$/.test(transaction.licensePlate)) group.reasons.add('source_plate_suffix_requires_specific_evidence');
  groups.set(key, group);
}

/** Privileged review queue. All current-directory matches remain proposals. */
export async function loadFuelIdentityProposals(env, user, options = {}) {
  authorize(user);
  const limit = options.limit == null ? 100 : Number(options.limit), offset = options.offset == null ? 0 : Number(options.offset);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) fail('fuel_identity_invalid_input');
  const accountId = fuelIdentityAccount(env, 'orwii');
  const [directory, evidence] = await Promise.all([
    loadFuelIdentityCandidates(env, user),
    loadFuelIdentityAssignments(env, { source: 'orwii', accountId })
  ]);
  const binding = getArchiveDatabase(env), session = () => typeof binding.withSession === 'function' ? binding.withSession('first-primary') : binding;
  const db = session();
  const sourceRevision = await orwiiSourceRevision(db), groups = new Map(), indexes = identityIndexes(directory);
  let scannedTransactions = 0, vehiclePendingTransactions = 0, personPendingTransactions = 0, lastId = null;
  while (true) {
    const rows = await all(db.prepare(`SELECT external_id,occurred_at,fuel_type,liters,license_plate,orwii_vehicle_id,fuel_chip_id,
      json_extract(source_payload_json,'$.vehicle.name') AS vehicle_name,
      COALESCE(json_extract(source_payload_json,'$.driver.id'),json_extract(source_payload_json,'$.driverId'),json_extract(source_payload_json,'$.driver_id')) AS person_id,
      COALESCE(json_extract(source_payload_json,'$.driverIdentifierValue'),json_extract(source_payload_json,'$.driverChipId'),json_extract(source_payload_json,'$.driver_chip_id')) AS person_chip,
      COALESCE(NULLIF(json_extract(source_payload_json,'$.driver.name'),''),NULLIF(json_extract(source_payload_json,'$.driver.fullName'),''),NULLIF(trim(COALESCE(json_extract(source_payload_json,'$.driver.firstName'),'')||' '||COALESCE(json_extract(source_payload_json,'$.driver.lastName'),'')),''),json_extract(source_payload_json,'$.driverName'),json_extract(source_payload_json,'$.driver_name')) AS person_name
      FROM fleet_orwii_fuel_transactions ${lastId === null ? '' : 'WHERE external_id>?'} ORDER BY external_id LIMIT 500`).bind(...(lastId === null ? [] : [lastId])));
    if (!rows.length) break;
    scannedTransactions += rows.length;
    if (scannedTransactions > MAX_PREVIEW_ROWS) fail('fuel_identity_scan_limit', 422);
    for (const row of rows) {
      const transaction = { externalId: text(row.external_id), timestamp: text(row.occurred_at), fuelType: text(row.fuel_type), liters: row.liters == null ? null : Number(row.liters),
        licensePlate: text(row.license_plate), vehicleName: text(row.vehicle_name), vehicleExternalId: sourceIdentifier(row.orwii_vehicle_id), chipId: sourceIdentifier(row.fuel_chip_id),
        ...normalizeOrwiiPerson({ driver: { id: row.person_id, name: row.person_name }, driverIdentifierValue: row.person_chip }) };
      const resolution = resolveFuelIdentityAt(evidence.assignments, orwiiFuelIdentityInput(transaction, accountId));
      if (resolution.vehicle.status !== 'matched') vehiclePendingTransactions++;
      if (resolution.person.status !== 'matched') personPendingTransactions++;
      addProposal(groups, transaction, 'vehicle', resolution.vehicle, indexes);
      addProposal(groups, transaction, 'person', resolution.person, indexes);
    }
    lastId = text(rows.at(-1).external_id);
    if (rows.length < 500) break;
  }
  if (sourceRevision !== await orwiiSourceRevision(session())) fail('fuel_identity_source_changed', 409);
  if (evidence.available) {
    const latest = await primaryCore(env).prepare('SELECT version FROM fleet_fuel_identity_scopes WHERE source=? AND account_id=?').bind('orwii', accountId).first();
    if (Number(latest?.version || 0) !== evidence.scopeVersion) fail('fuel_identity_scope_changed', 409);
  }
  const ordered = [...groups.values()].sort((left, right) => (left.reviewStatus === 'conflict' ? -1 : 0) - (right.reviewStatus === 'conflict' ? -1 : 0) || right.transactionCount - left.transactionCount || left.key.localeCompare(right.key));
  const rows = ordered.slice(offset, offset + limit).map(group => {
    const sourceNames = [...group.sourceNames], licensePlates = [...group.licensePlates], candidates = [...group.candidates.values()].sort((a, b) => a.id.localeCompare(b.id));
    const reasons = [...group.reasons];
    if (candidates.length > 1) reasons.push('current_directory_candidates_ambiguous');
    if (!candidates.length) reasons.push('current_directory_candidate_missing');
    if (sourceNames.length > 1 || licensePlates.length > 1) reasons.push('source_labels_changed_over_time');
    return { key: group.key, source: 'orwii', accountId, targetType: group.targetType, system: group.system, externalKey: group.externalKey,
      sourceName: sourceNames[0] || '', licensePlate: licensePlates[0] || '', sourceNames: sourceNames.slice(0, 10), sourceNameCount: sourceNames.length,
      licensePlates: licensePlates.slice(0, 10), licensePlateCount: licensePlates.length, observedChipKeys: [...group.chips].slice(0, 10),
      transactionCount: group.transactionCount, observedFrom: group.observedFrom, observedTo: group.observedTo,
      quantityByProduct: [...group.products.values()].map(item => ({ ...item, quantity: Math.round(item.quantity * 1000000) / 1000000 })),
      reviewStatus: group.reviewStatus, reasons: [...new Set(reasons)], candidates: candidates.slice(0, 20), candidateCount: candidates.length,
      suggestedTargetId: candidates.length === 1 && group.reviewStatus !== 'conflict' ? candidates[0].id : null,
      sampleTransactionIds: group.sampleTransactionIds, proposalOnly: true, requiresEvidence: true,
      canCreateAssignment: Boolean(group.system && accountId && evidence.available && (group.targetType === 'vehicle' ? directory.vehiclesReady : directory.personsReady)), validityMustBeConfirmed: true };
  });
  return { rows, pagination: { offset, limit, total: ordered.length, nextOffset: offset + limit < ordered.length ? offset + limit : null },
    summary: { scannedTransactions, vehiclePendingTransactions, personPendingTransactions, groups: ordered.length },
    accountConfigured: Boolean(accountId), evidenceAvailable: evidence.available, evidenceReason: evidence.reason,
    scopeVersion: evidence.scopeVersion, sourceRevision, completeScan: true, crossDatabaseAtomicSnapshot: false,
    directory: { vehiclesReady: directory.vehiclesReady, personsReady: directory.personsReady, vehicleDirectory: directory.vehicleDirectory, reason: directory.reason },
    message: 'SPZ a jméno určují pouze současné kandidáty. Pozorované datum prvního či posledního výdeje není doklad platnosti vazby.' };
}

function intervalsOverlap(left, right) {
  return left.validFrom < (right.validTo || '9999-12-31T23:59:59.999Z') && (!left.validTo || left.validTo > right.validFrom);
}
async function sha256(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
function parseJson(value) { try { return JSON.parse(value || '{}'); } catch { fail('fuel_identity_read_failed', 503); } }
function affectedSummary(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.product, row.unit]);
    const group = groups.get(key) || { product: row.product, unit: row.unit, count: 0, quantity: 0 };
    group.count++;
    if (Number.isFinite(row.quantity)) group.quantity += row.quantity;
    groups.set(key, group);
  }
  return { count: rows.length, products: [...groups.values()].map(item => ({ ...item, quantity: Math.round(item.quantity * 1000000) / 1000000 })),
    legacyAssignedCount: rows.filter(row => row.legacyTargetId).length, sourceRowsWillBeWritten: 0 };
}
async function impactedRows(env, assignment, range) {
  const binding = getArchiveDatabase(env);
  const session = () => typeof binding.withSession === 'function' ? binding.withSession('first-primary') : binding;
  const db = session();
  if (assignment.source === 'orwii') {
    const expressions = { orwii_vehicle_id: 'orwii_vehicle_id', orwii_fuel_chip: 'fuel_chip_id',
      orwii_driver_id: "COALESCE(json_extract(source_payload_json,'$.driver.id'),json_extract(source_payload_json,'$.driverId'),json_extract(source_payload_json,'$.driver_id'))",
      orwii_driver_chip: "COALESCE(json_extract(source_payload_json,'$.driverIdentifierValue'),json_extract(source_payload_json,'$.driverChipId'),json_extract(source_payload_json,'$.driver_chip_id'))" };
    const revision = await orwiiSourceRevision(db), rows = [];
    let scanned = 0, lastId = null;
    for (;;) {
      const selected = await all(db.prepare(`SELECT external_id,occurred_at,fuel_type,liters,matched_vehicle_id,updated_at,
        orwii_vehicle_id,fuel_chip_id,${expressions.orwii_driver_id} AS person_id,${expressions.orwii_driver_chip} AS person_chip,
        ${expressions[assignment.system]} AS identity_value FROM fleet_orwii_fuel_transactions
        WHERE julianday(occurred_at)>=julianday(?) AND (? IS NULL OR julianday(occurred_at)<julianday(?))
        ${lastId === null ? '' : 'AND external_id>?'} ORDER BY external_id LIMIT 500`).bind(range.from, range.to, range.to, ...(lastId === null ? [] : [lastId])));
      scanned += selected.length;
      if (scanned > MAX_PREVIEW_ROWS) fail('fuel_identity_scan_limit', 422);
      for (const row of selected) {
        if (normalizeFuelIdentityKey(assignment.system, sourceIdentifier(row.identity_value)) !== assignment.externalKey) continue;
        const transaction = { occurredAt: row.occurred_at, orwiiVehicleId: sourceIdentifier(row.orwii_vehicle_id), fuelChipId: sourceIdentifier(row.fuel_chip_id),
          personExternalId: sourceIdentifier(row.person_id), personChipId: sourceIdentifier(row.person_chip) };
        rows.push({ id: row.external_id, occurredAt: row.occurred_at, product: text(row.fuel_type), unit: 'l', quantity: row.liters == null ? null : Number(row.liters),
          legacyTargetId: text(row.matched_vehicle_id), updatedAt: row.updated_at, identityInput: orwiiFuelIdentityInput(transaction, assignment.accountId) });
      }
      if (selected.length < 500) break;
      lastId = text(selected.at(-1).external_id);
    }
    if (revision !== await orwiiSourceRevision(session())) fail('fuel_identity_source_changed', 409);
    return rows;
  }
  // Keep the source snapshot in one read while excluding the potentially large
  // original row and diagnostic payload. Only fields used by the preview leave D1.
  const selected = await all(db.prepare(`SELECT id,day,card,product,vehicle_id,updated_at,
    json_extract(payload_json,'$.time') AS source_time_json,json_extract(payload_json,'$.unit') AS unit,
    json_extract(payload_json,'$.quantityMicros') AS quantity_micros
    FROM ccs_observations WHERE account=? AND card=? AND state<>'duplicate' ORDER BY id LIMIT ?`).bind(assignment.accountId, assignment.externalKey, MAX_PREVIEW_ROWS + 1));
  if (selected.length > MAX_PREVIEW_ROWS) fail('fuel_identity_scan_limit', 422);
  return selected.flatMap(row => {
    const sourceTime = parseJson(row.source_time_json), from = instant(sourceTime?.from), to = instant(sourceTime?.to);
    const rangeFrom = Date.parse(range.from), rangeTo = range.to ? Date.parse(range.to) : Infinity;
    // Unknown source time stays in the review count; never claim it will match.
    if (Number.isFinite(from) && Number.isFinite(to) && (from >= rangeTo || to <= rangeFrom)) return [];
    return [{ id: row.id, occurredAt: sourceTime?.utc || row.day, product: text(row.product), unit: row.unit || 'unverified', quantity: Number.isSafeInteger(row.quantity_micros) ? row.quantity_micros / 1000000 : null, legacyTargetId: text(row.vehicle_id), updatedAt: row.updated_at,
      timeVerified: sourceTime?.timezoneVerified === true, quantityVerified: Boolean(row.unit), sourceTime,
      identityInput: sourceTime?.timezoneVerified && row.unit ? { source: 'ccs', accountId: assignment.accountId,
        occurredAt: sourceTime.utc, timePrecision: sourceTime.precision, intervalFrom: sourceTime.from, intervalTo: sourceTime.to,
        signals: [{ system: 'ccs_card', value: text(row.card) }] } : null }];
  });
}

async function prepareDecision(env, user, input) {
  authorize(user);
  const action = input.action || 'create';
  if (!['create', 'close', 'revoke'].includes(action)) fail('fuel_identity_invalid_input');
  const db = primaryCore(env);
  let before = null, after, assignment, range;
  if (action === 'create') {
    assignment = normalizeFuelIdentityAssignment(input);
    after = { ...assignment, status: 'confirmed', version: 1 };
    range = { from: assignment.validFrom, to: assignment.validTo };
  } else {
    const row = await db.prepare(`SELECT ${fields} FROM fleet_fuel_identity_assignments WHERE id=?`).bind(safeText(input.id)).first();
    if (!row) fail('fuel_identity_not_found', 404);
    before = rowToAssignment(row);
    if (before.status !== 'confirmed' || !Number.isSafeInteger(input.expectedVersion) || before.version !== input.expectedVersion) fail('fuel_identity_scope_changed', 409);
    const evidenceId = safeText(input.evidenceId, 8, 2000);
    assignment = { ...before, evidenceId };
    after = { ...before, version: before.version + 1 };
    if (action === 'close') {
      const validTo = timestamp(input.validTo);
      if (validTo <= before.validFrom || (before.validTo && validTo >= before.validTo)) fail('fuel_identity_invalid_interval');
      after.validTo = validTo;
      range = { from: validTo, to: before.validTo };
    } else {
      after.status = 'revoked';
      range = { from: before.validFrom, to: before.validTo };
    }
  }
  requireScope(env, assignment.source, assignment.accountId);
  const current = await loadFuelIdentityAssignments(env, { source: assignment.source, accountId: assignment.accountId });
  if (!current.available) fail(current.reason, 503);
  if (action === 'create') {
    const candidates = await loadFuelIdentityCandidates(env, user);
    const targets = assignment.targetType === 'vehicle' ? candidates.vehicles : candidates.persons;
    const knownHistoricalTarget = current.assignments.some(row => row.targetType === assignment.targetType && row.targetId === assignment.targetId);
    if (!targets.some(row => row.id === assignment.targetId) && !knownHistoricalTarget) fail('fuel_identity_target_not_found', 422);
  }
  const overlaps = action === 'create' ? current.assignments.filter(row => row.status === 'confirmed' && row.system === assignment.system && row.externalKey === assignment.externalKey && row.targetType === assignment.targetType && intervalsOverlap(row, assignment)) : [];
  const rows = await impactedRows(env, assignment, range);
  const tentative = { ...after, id: before?.id || 'preview-assignment', confirmedByUserId: before?.confirmedByUserId || text(user.id), confirmedAt: before?.confirmedAt || new Date().toISOString() };
  const afterAssignments = action === 'create' ? [...current.assignments, tentative] : current.assignments.map(row => row.id === before.id ? tentative : row);
  const conflicts = rows.flatMap(row => {
    if (!row.identityInput) return [];
    const resolution = resolveFuelIdentityAt(afterAssignments, row.identityInput)[assignment.targetType];
    return resolution.status === 'ambiguous' ? [{ id: row.id, targetType: assignment.targetType, candidateTargetIds: resolution.candidateTargetIds, reasons: resolution.reasons }] : [];
  });
  const sourceFingerprint = await sha256(rows);
  const definition = action === 'create' ? assignment : { id: before.id, action, validTo: after.validTo, expectedVersion: before.version, evidenceId: assignment.evidenceId };
  const previewToken = await sha256({ version: 1, action, definition, scopeVersion: current.scopeVersion, sourceFingerprint });
  return { action, assignment, before, after, scopeVersion: current.scopeVersion,
    affected: { ...affectedSummary(rows), conflictedCount: conflicts.length }, conflicts: conflicts.slice(0, 100), sourceFingerprint, previewToken,
    overlaps: overlaps.map(row => ({ id: row.id, targetId: row.targetId, validFrom: row.validFrom, validTo: row.validTo })),
    canConfirm: overlaps.length === 0 && (action !== 'create' || conflicts.length === 0), crossDatabaseAtomicSnapshot: false,
    sourceRowsWillBeWritten: 0,
    message: 'Potvrzení uloží samostatnou časovou vazbu. Zdrojové transakce ani jejich množství se nemění. Náhled je snímek; nové výdeje se posuzují podle stejné platnosti.' };
}
export async function previewFuelIdentityAssignment(env, user, input = {}) {
  try { return await prepareDecision(env, user, input); }
  catch (error) { if (isMissingSchema(error)) fail('fuel_identity_schema_missing', 503); throw error; }
}

function requestIdentity(input, actor) {
  const requestId = safeText(input.requestId, 8, 160);
  if (!/^[a-z0-9][a-z0-9:_.-]+$/i.test(requestId) || !Number.isSafeInteger(input.expectedScopeVersion) || input.expectedScopeVersion < 0 || !/^[a-f0-9]{64}$/.test(input.previewToken || '')) fail('fuel_identity_confirmation_required');
  const action = input.action || 'create';
  const content = action === 'create' ? normalizeFuelIdentityAssignment(input)
    : { id: safeText(input.id), action, validTo: action === 'close' ? timestamp(input.validTo) : null, expectedVersion: input.expectedVersion, evidenceId: safeText(input.evidenceId, 8, 2000) };
  return { requestId, content: { action, actor, ...content, expectedScopeVersion: input.expectedScopeVersion, previewToken: input.previewToken } };
}
async function existingReceipt(db, requestId, requestHash) {
  const found = await db.prepare('SELECT request_hash,assignment_id,scope_version,after_json FROM fleet_fuel_identity_events WHERE request_id=?').bind(requestId).first();
  if (!found) return null;
  if (found.request_hash !== requestHash) fail('fuel_identity_request_conflict', 409);
  return { saved: true, replayed: true, assignment: parseJson(found.after_json), scopeVersion: found.scope_version, requestId };
}
async function persistDecision(env, user, input) {
  const actor = authorize(user), db = primaryCore(env);
  const request = requestIdentity(input, actor), requestHash = await sha256(request.content);
  const replay = await existingReceipt(db, request.requestId, requestHash);
  if (replay) { requireScope(env, replay.assignment.source, replay.assignment.accountId); return replay; }
  const preview = await prepareDecision(env, user, input);
  if (preview.overlaps.length) fail('fuel_identity_overlap', 409);
  if (preview.action === 'create' && preview.affected.conflictedCount) fail('fuel_identity_conflicting_signals', 409);
  if (preview.scopeVersion !== input.expectedScopeVersion) fail('fuel_identity_scope_changed', 409);
  if (preview.previewToken !== input.previewToken) fail('fuel_identity_preview_changed', 409);
  const { source, accountId } = preview.assignment, at = new Date().toISOString();
  const after = { ...preview.after, id: preview.before?.id || crypto.randomUUID(),
    confirmedByUserId: preview.before?.confirmedByUserId || actor,
    confirmedAt: preview.before?.confirmedAt || at, updatedByUserId: actor, updatedAt: at };
  const fenceId = crypto.randomUUID();
  const statements = [
    db.prepare('INSERT OR IGNORE INTO fleet_fuel_identity_scopes(source,account_id,version) VALUES(?,?,0)').bind(source, accountId),
    db.prepare('UPDATE fleet_fuel_identity_scopes SET version=version+1 WHERE source=? AND account_id=? AND version=?').bind(source, accountId, input.expectedScopeVersion),
    db.prepare('INSERT INTO fleet_fuel_identity_fence_checks(id,valid) VALUES(?,changes())').bind(fenceId)
  ];
  if (preview.action === 'create') {
    statements.push(db.prepare(`INSERT INTO fleet_fuel_identity_assignments(${fields}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(after.id, source, accountId, after.system, after.externalKey, after.targetType, after.targetId, after.validFrom, after.validTo, after.evidenceId, actor, at, actor, at, after.status, after.version));
  } else {
    statements.push(db.prepare("UPDATE fleet_fuel_identity_assignments SET valid_to=?,status=?,version=version+1,updated_by_user_id=?,updated_at=? WHERE id=? AND version=? AND status='confirmed'").bind(after.validTo, after.status, actor, at, after.id, preview.before.version));
    statements.push(db.prepare('INSERT INTO fleet_fuel_identity_fence_checks(id,valid) VALUES(?,changes())').bind(`${fenceId}:row`));
  }
  statements.push(db.prepare('INSERT INTO fleet_fuel_identity_events(request_id,request_hash,source,account_id,assignment_id,action,actor_user_id,evidence_id,created_at,scope_version,before_json,after_json,preview_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(request.requestId, requestHash, source, accountId, after.id, preview.action, actor, preview.assignment.evidenceId, at, input.expectedScopeVersion + 1, preview.before ? JSON.stringify(preview.before) : null, JSON.stringify(after), JSON.stringify({ affected: preview.affected, sourceFingerprint: preview.sourceFingerprint, previewToken: preview.previewToken, crossDatabaseAtomicSnapshot: false })));
  statements.push(db.prepare('DELETE FROM fleet_fuel_identity_fence_checks WHERE id IN (?,?)').bind(fenceId, `${fenceId}:row`));
  try {
    const results = await db.batch(statements);
    if (results.some(result => result.success === false)) fail('fuel_identity_read_failed', 503);
  } catch (error) {
    // A competing identical retry or a lost commit reply is read back by request ID.
    const recovered = await existingReceipt(db, request.requestId, requestHash);
    if (recovered) return recovered;
    if (/fuel_identity_assignment_overlap/.test(String(error?.message || ''))) fail('fuel_identity_overlap', 409);
    if (/CHECK constraint failed.*valid|fuel_identity_decision_immutable/.test(String(error?.message || ''))) fail('fuel_identity_scope_changed', 409);
    throw error;
  }
  const receipt = await existingReceipt(db, request.requestId, requestHash);
  if (!receipt) fail('fuel_identity_read_failed', 503);
  return { ...receipt, replayed: false };
}
export async function saveFuelIdentityAssignment(env, user, input = {}) {
  try { return await persistDecision(env, user, { ...input, action: input.action || 'create' }); }
  catch (error) { if (isMissingSchema(error)) fail('fuel_identity_schema_missing', 503); throw error; }
}
export async function closeFuelIdentityAssignment(env, user, input = {}) {
  return saveFuelIdentityAssignment(env, user, { ...input, action: 'close' });
}
export async function revokeFuelIdentityAssignment(env, user, input = {}) {
  return saveFuelIdentityAssignment(env, user, { ...input, action: 'revoke' });
}
