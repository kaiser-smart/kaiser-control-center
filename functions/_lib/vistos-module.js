import { json, requireUserPermission } from './auth.js';
import { hasPermission } from '../../src/permissions.js';
import { authorizedIntegrationScope, assertVistosInstallation, loadIntegrationContract } from './vistos-integration-store.js';
import { decodeSourceFields, discloseFields, fieldValues } from './vistos-source-model.js';
import { VISTOS_MODULE_ENTITIES, vistosModuleDefinition, visibleVistosModuleColumns } from './vistos-module-registry.js';
import { VistosModuleError, vistosModuleQuery, vistosModuleCell, readVistosModuleLive } from './vistos-module-live.js';
import { shortVin } from './fleet-vistos-vehicle-preview.js';
import { readVistosExistingInvoiceState, readVistosExistingInvoicePage } from './vistos-module-existing.js';
import { readVistosExistingContractState, readVistosExistingContractStates, readVistosExistingContractPage } from './vistos-module-existing-contracts.js';

const MODES = ['initial_backfill', 'delta', 'reconciliation', 'priority_backfill', 'recent_refresh', 'current_planned'];
const placeholders = values => values.map(() => '?').join(',');
const fail = (code, message, status = 403) => { throw new VistosModuleError(code, message, status); };

function checkedScope(scope) {
  if (!scope?.installation || !Array.isArray(scope.companies) || !scope.companies.length || scope.companies.length > 50) {
    fail('vistos_company_scope_required', 'Chybí potvrzený firemní rozsah přístupu.');
  }
  return scope;
}
function permitted(scope, definition) {
  return (!definition.requiredRight || scope.rights[definition.requiredRight] === true)
    && (!definition.requiredModule || hasPermission(scope.user, definition.requiredModule, 'view'))
    && (!definition.receivables || hasPermission(scope.user, 'receivables', 'view'));
}
function fullCompanyScope(scope, contract) {
  return Array.isArray(contract.companyIds) && contract.companyIds.length > 0
    && contract.companyIds.every(id => scope.companies.includes(String(id)));
}

export function vistosModuleLiveAllowed(scope, definition, contract) {
  if (!permitted(scope, definition)) return false;
  // The existing shared directory is installation-wide reference data. Other
  // entities require a previously approved single-company source contract.
  // Merely being an admin does not manufacture a tenant mapping.
  if (definition.directory) return true;
  if (definition.entity === 'Vehicle') return fullCompanyScope(scope, contract);
  const rules = contract.entities?.[definition.entity];
  return Boolean(rules?.readVerified === true && rules?.orderVerified === true
    && rules.fixedCompanyId && contract.companyIds?.includes(String(rules.fixedCompanyId))
    && scope.companies.includes(String(rules.fixedCompanyId)));
}

const existingEntities = new Set(['InvoiceIssued', 'Contract', 'ContractRow']);
async function existingState(env, scope, contract, definition) {
  if (!permitted(scope, definition) || !existingEntities.has(definition.entity)) return null;
  return definition.entity === 'InvoiceIssued' ? readVistosExistingInvoiceState(env, scope, contract)
    : readVistosExistingContractState(env, scope, contract, definition.entity);
}
function liveSource(definition, available) {
  const fleet = definition.entity === 'Vehicle';
  return { mode: 'live', label: definition.directory ? 'Zákaznický adresář · živě' : fleet ? 'Vozový park · živě' : 'API Vistos · živě',
    available, count: null, countVerified: false, countObservedAt: null, provider: 'vistos', nativeModule: definition.nativeModule || null,
    sourceEntity: definition.entity, completeness: 'unknown', healthStatus: available ? 'connected' : 'blocked', stale: false,
    sourceUpdatedAt: null, scopeDescription: fleet ? 'Aktivní vozidla stejného zdroje Vistos jako ve Vozovém parku. T-Cars se do tohoto seznamu nezahrnuje.'
      : definition.directory ? 'Stávající online adresář. Počet se ověřuje při otevření seznamu.' : 'Jedna ověřená stránka původního zdroje Vistos.' };
}
function defaultSource(definition, storedCount, liveReadAvailable, existing) {
  if (existing?.metadata?.available) return 'existing';
  if ((definition.directory || definition.entity === 'Vehicle') && liveReadAvailable) return 'live';
  return storedCount > 0 ? 'archive' : liveReadAvailable ? 'live' : null;
}

async function countsFor(scope, definitions) {
  if (!definitions.length) return new Map();
  const result = await scope.db.prepare(`SELECT entity,COUNT(*) AS count FROM vistos_source_records
    WHERE installation=? AND entity IN (${placeholders(definitions)}) AND company_id IN (${placeholders(scope.companies)})
    GROUP BY entity LIMIT ?`).bind(scope.installation, ...definitions.map(item => item.entity), ...scope.companies, definitions.length).all();
  return new Map((result.results || []).map(row => [row.entity, Number(row.count)]));
}

async function mainStreams(scope, contract, definitions) {
  if (!fullCompanyScope(scope, contract) || !definitions.length) return [];
  // Point ranges over the unique (installation,entity,mode) index. Do not scan
  // hundreds of thousands of parent checkpoints on the auto-refresh dashboard.
  const result = await scope.db.prepare(`SELECT entity,mode,status,offset,expected_count,last_success_at,updated_at,error_code
    FROM vistos_sync_checkpoints WHERE installation=? AND entity IN (${placeholders(definitions)})
      AND mode IN (${placeholders(MODES)}) ORDER BY entity,mode LIMIT 100`)
    .bind(scope.installation, ...definitions.map(item => item.entity), ...MODES).all();
  return result.results || [];
}

export async function readVistosModuleOverview(env, incomingScope) {
  const scope = checkedScope(incomingScope), contract = await loadIntegrationContract(scope.db, scope.installation);
  const allowed = VISTOS_MODULE_ENTITIES.filter(definition => permitted(scope, definition));
  const counts = await countsFor(scope, allowed);
  const streams = await mainStreams(scope, contract, allowed);
  const [invoiceState, contractStates] = await Promise.all([
    allowed.some(definition => definition.entity === 'InvoiceIssued') ? readVistosExistingInvoiceState(env, scope, contract) : null,
    allowed.some(definition => definition.entity === 'Contract') ? readVistosExistingContractStates(env, scope, contract) : null
  ]);
  const existing = new Map([
    ...(invoiceState ? [['InvoiceIssued', invoiceState]] : []), ...Object.entries(contractStates || {})
  ]);
  const observedAt = new Date().toISOString();
  const enabled = String(env.VISTOS_READ_SYNC_ENABLED) === 'true';
  const entities = VISTOS_MODULE_ENTITIES.map(definition => {
    const granted = permitted(scope, definition), storedCount = granted ? counts.get(definition.entity) || 0 : null;
    const entityStreams = streams.filter(stream => stream.entity === definition.entity);
    const initial = entityStreams.find(stream => stream.mode === 'initial_backfill');
    const rules = contract.entities?.[definition.entity] || {};
    const liveReadAvailable = granted && vistosModuleLiveAllowed(scope, definition, contract);
    const native = existing.get(definition.entity);
    const existingReadAvailable = granted && native?.metadata?.available === true;
    const defaultMode = granted ? defaultSource(definition, storedCount, liveReadAvailable, native) : null;
    const readAvailable = defaultMode !== null;
    const sourceCount = granted && Number.isSafeInteger(initial?.expected_count) ? initial.expected_count : null;
    // Completion needs explicit reconciliation evidence, not just a successful
    // page, offset or a file containing an unknown fraction of the source.
    const complete = granted && rules.fullImportVerified === true && initial?.status === 'compared'
      && sourceCount !== null && storedCount === sourceCount;
    const completeness = complete ? 'complete' : storedCount > 0 ? 'partial' : 'unknown';
    const failed = entityStreams.some(stream => stream.error_code);
    const archiveSyncStatus = !granted ? 'blocked' : rules.readVerified !== true || rules.orderVerified !== true ? 'not_configured'
      : failed ? 'blocked' : enabled ? 'enabled' : 'not_configured';
    const syncStatus = !granted ? 'blocked' : defaultMode === 'existing' ? 'managed_by_module'
      : defaultMode === 'live' && definition.nativeModule ? 'on_demand' : archiveSyncStatus;
    const lastSyncAt = granted ? entityStreams.map(stream => stream.last_success_at).filter(Boolean).sort().at(-1) || null : null;
    const error = !granted ? { code: 'vistos_module_forbidden', message: 'Pro tuto entitu nemáte potřebné oprávnění.' }
      : !readAvailable ? native?.metadata?.error || { code: 'vistos_live_scope_unverified', message: 'Čeká na ověření identity, firemního rozsahu a API kontraktu.' } : null;
    const sources = [
      { mode: 'archive', label: 'Archiv Vistos ve Smart', available: granted && storedCount > 0, count: storedCount,
        countVerified: granted, countObservedAt: granted ? observedAt : null, provider: 'vistos', nativeModule: null, sourceEntity: definition.entity,
        completeness, healthStatus: failed ? 'blocked' : complete ? 'ready' : 'partial', stale: false, sourceUpdatedAt: lastSyncAt, syncStatus: archiveSyncStatus,
        scopeDescription: 'Uložené zdrojové záznamy v povoleném firemním rozsahu. Uložení samo nepotvrzuje úplnost historie.' },
      ...(native ? [native.metadata] : []), liveSource(definition, liveReadAvailable)
    ];
    const selected = sources.find(source => source.mode === defaultMode);
    return { entity: definition.entity, label: definition.label, count: selected?.count ?? null,
      importedCount: storedCount, storedCount, sourceCount, sourceCountVerified: false,
      sourceCountObservedAt: sourceCount === null ? null : initial.updated_at,
      lastSourceCountAt: sourceCount === null ? null : initial.updated_at,
      source: defaultMode || 'none', defaultMode, sources, connected: readAvailable, completeness, lastSyncAt,
      sourceUpdatedAt: selected?.sourceUpdatedAt || null,
      status: !granted ? 'blocked' : defaultMode === 'existing' ? 'partial' : defaultMode === 'live' ? 'ready' : complete ? 'ready' : storedCount > 0 ? 'partial' : 'not_imported', error,
      readAvailable, liveReadAvailable, existingReadAvailable, existingCount: existingReadAvailable ? native.metadata.count : null,
      storageAvailable: storedCount > 0,
      importStatus: !granted ? 'blocked' : complete ? 'complete' : storedCount > 0 ? 'partial' : 'not_imported', syncStatus, archiveSyncStatus };
  });
  return { entities, loadedAt: new Date().toISOString(), readOnly: true, writesBusinessData: false,
    sync: { enabled, streams, parentCheckpoints: { total: null, groups: [], available: false,
      reason: 'Podrobné rodičovské checkpointy jsou dostupné v diagnostice synchronizace.' },
      sourceCountConfirmed: false, contractRevision: contract.revision },
    totals: { importedRecords: entities.reduce((sum, item) => sum + (item.storedCount || 0), 0),
      entitiesWithData: entities.filter(item => item.storedCount > 0).length,
      connectedEntities: entities.filter(item => item.connected).length,
      pendingEntities: entities.filter(item => !item.readAvailable && item.status !== 'blocked').length,
      blockedEntities: entities.filter(item => item.status === 'blocked' || item.syncStatus === 'blocked').length,
      enabledSyncEntities: entities.filter(item => item.syncStatus === 'enabled').length },
    capabilities: { write: false, globalSearch: false } };
}

export async function readVistosModuleEntity(env, incomingScope, entity, params) {
  const scope = checkedScope(incomingScope), definition = vistosModuleDefinition(entity);
  if (!definition) fail('vistos_module_entity_unknown', 'Neznámá entita Vistosu.', 404);
  if (!permitted(scope, definition)) fail('vistos_module_forbidden', 'Pro tuto entitu nemáte potřebné oprávnění.');
  const query = vistosModuleQuery(params, visibleVistosModuleColumns(definition, scope.rights));
  const contract = await loadIntegrationContract(scope.db, scope.installation);
  const storedCount = (await countsFor(scope, [definition])).get(entity) || 0;
  const liveReadAvailable = vistosModuleLiveAllowed(scope, definition, contract);
  const native = ['auto','existing'].includes(query.mode) ? await existingState(env, scope, contract, definition) : null;
  const mode = query.mode === 'auto' ? defaultSource(definition, storedCount, liveReadAvailable, native) : query.mode;
  if (mode === 'existing') {
    if (!native?.metadata?.available) fail(native?.metadata?.error?.code || 'vistos_existing_source_unavailable',
      native?.metadata?.error?.message || 'Existující zdroj této entity nyní není dostupný.', 503);
    const read = entity === 'InvoiceIssued' ? readVistosExistingInvoicePage : readVistosExistingContractPage;
    return read(env, scope, contract, definition, query, native);
  }
  if (!mode) fail('vistos_module_source_unavailable', 'Žádný ověřený zdroj této entity nyní není dostupný.', 503);
  if (mode === 'live') {
    if (!vistosModuleLiveAllowed(scope, definition, contract)) fail('vistos_live_scope_unverified',
      'Živé čtení této entity čeká na ověřený firemní rozsah a API kontrakt.', 503);
    assertVistosInstallation(env, contract);
    const result = await readVistosModuleLive(env, definition, query);
    return { ...result, source: { ...liveSource(definition, true), ...result.source,
      count: result.source.sourceCount, countObservedAt: result.source.loadedAt, storedCount, importedCount: storedCount,
      importStatus: storedCount > 0 ? 'partial' : 'not_imported' } };
  }
  const where = `installation=? AND entity=? AND company_id IN (${placeholders(scope.companies)})${query.id ? ' AND source_id=?' : ''}`;
  const bindings = [scope.installation, entity, ...scope.companies, ...(query.id ? [query.id] : [])];
  // The page and its exact total share one D1 read snapshot while imports run.
  // Only this bounded page can hydrate fields; overview queries never read payloads.
  const results = await scope.db.batch([
    scope.db.prepare(`SELECT COUNT(*) AS count FROM vistos_source_records WHERE ${where}`).bind(...bindings),
    scope.db.prepare(`SELECT id,source_id,source_modified,received_at,fields_json FROM vistos_source_records
      WHERE ${where} ORDER BY source_id,id LIMIT ? OFFSET ?`).bind(...bindings, query.pageSize, query.offset)
  ]);
  const total = Number(results[0]?.results?.[0]?.count || 0), records = results[1]?.results || [];
  if (query.page > 1 && query.offset >= total) fail('vistos_module_page_out_of_range', 'Stránka již neexistuje. Vraťte se na první.', 409);
  const rows = records.map(record => {
    const disclosed = discloseFields(decodeSourceFields(record.fields_json), scope.rights);
    const values = fieldValues(disclosed);
    // Id is the independently stored source identity; unknown/unclassified
    // fields are never made public by adding a display candidate to the registry.
    values.Id = record.source_id;
    return { id: record.source_id, values: Object.fromEntries(query.columns.map(field => [field.key,
      entity === 'Vehicle' && field.key === 'VIN' ? shortVin(values.VIN) || null : vistosModuleCell(values, field)])),
      receivedAt: record.received_at, sourceModifiedAt: record.source_modified };
  });
  return { entity, status: total ? 'ready' : 'empty', readOnly: true, writesBusinessData: false,
    columns: query.columns.map(({ key, label, type }) => ({ key, label, type })), rows,
    pagination: { page: query.page, pageSize: query.pageSize, total, returned: rows.length,
      hasNext: query.offset + rows.length < total, hasPrevious: query.page > 1 },
    source: { provider: 'vistos', entity, mode: 'archive', label: 'Archiv Vistos ve Smart', nativeModule: null,
      scopeDescription: 'Uložené zdrojové záznamy v povoleném firemním rozsahu.',
      loadedAt: new Date().toISOString(), countObservedAt: new Date().toISOString(), storedCount,
      importedCount: storedCount, totalRecords: total, sourceCount: null,
      completeness: storedCount ? 'partial' : 'unknown', importStatus: storedCount ? 'partial' : 'not_imported',
      countVerified: true, sourceCountVerified: false, snapshotIsolationVerified: true,
      orderVerified: true, filterVerified: true },
    capabilities: { write: false, globalSearch: false, liveRead: vistosModuleLiveAllowed(scope, definition, contract) } };
}

export function vistosModuleFailure(error) {
  if (error instanceof VistosModuleError) return { status: error.status, body: { status: 'blocked', code: error.code,
    error: error.message, readOnly: true, writesBusinessData: false } };
  if (error?.code === 'vistos_request_budget_exhausted' || Number(error?.upstreamStatus) === 429) return {
    status: 429, body: { status: 'blocked', code: 'vistos_request_budget_exhausted', error: 'Zdroj nyní dosáhl limitu požadavků. Zkuste to později.', readOnly: true, writesBusinessData: false } };
  if (['vistos_company_scope_required', 'vistos_company_forbidden'].includes(error?.code)) return {
    status: 403, body: { status: 'blocked', code: error.code, error: 'Chybí potvrzený firemní rozsah přístupu.', readOnly: true, writesBusinessData: false } };
  if (error?.code === 'vistos_source_overflow_read_budget_exceeded') return { status: 413,
    body: { status: 'blocked', code: error.code, error: 'Záznamy jsou příliš velké. Zmenšete počet řádků na stránce.', readOnly: true, writesBusinessData: false } };
  return { status: 503, body: { status: 'blocked', code: 'vistos_module_unavailable',
    error: 'Data Vistosu nyní nelze bezpečně načíst. Nejde o prázdný seznam.', readOnly: true, writesBusinessData: false } };
}

export async function handleVistosModuleRequest(context, action) {
  const { request, env, params = {} } = context;
  const auth = await requireUserPermission(env, request, 'vistos', 'view');
  if (auth.response) return auth.response;
  try {
    const search = new URL(request.url).searchParams;
    if (action !== 'entity' && [...search.keys()].length) fail('vistos_module_query_invalid', 'Přehled nepodporuje tyto filtry.', 400);
    const scope = await authorizedIntegrationScope(env, auth.user);
    const result = action === 'entity' ? await readVistosModuleEntity(env, scope, params.entity, search)
      : await readVistosModuleOverview(env, scope);
    return json(result);
  } catch (error) {
    const failure = vistosModuleFailure(error);
    return json(failure.body, failure.status, failure.status === 429 ? { 'Retry-After': '60' } : {});
  }
}
