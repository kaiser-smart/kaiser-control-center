import { hasPermission } from '../../src/permissions.js';
import { collectionRoutesSnapshotHealth, COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS } from '../../src/data/collectionRoutesSnapshotHealth.js';
import { getCollectionArchiveDatabase } from './collection-archive-storage.js';
import { assertVistosInstallation } from './vistos-integration-store.js';
import { numericId, sourceTime } from './vistos-values.js';
import { VistosModuleError, vistosModuleCell, VISTOS_MODULE_LIMITS } from './vistos-module-live.js';

export const VISTOS_EXISTING_CONTRACT_LIMITS = Object.freeze({ rows: 10000, bytes: 32 * 1024 * 1024,
  rowBytes: 64 * 1024 });
const ENTITIES = new Set(['Contract', 'ContractRow']);
const fail = (code, message, status = 503) => { throw new VistosModuleError(code, message, status); };
const unavailableMessage = 'Snímek komunálních smluv nyní nelze bezpečně načíst.';
const sourceColumns = Object.freeze({
  Contract: new Set(['Id', 'ContractNumber', 'Directory_FK', 'StartDate', 'EndDate']),
  ContractRow: new Set(['Id', 'Contract_FK', 'Product_FK', 'Name'])
});

function authorize(env, scope, contract, entity) {
  if (!ENTITIES.has(entity)) fail('vistos_module_entity_unknown', 'Neznámá entita smluv.', 404);
  if (scope?.rights?.finance !== true || !hasPermission(scope.user, 'collection-routes', 'view')
    || !hasPermission(scope.user, 'vistos', 'view')) {
    fail('vistos_module_forbidden', 'Pro tuto entitu nemáte potřebné oprávnění.', 403);
  }
  if (!scope?.installation || contract?.installation !== scope.installation
    || !Array.isArray(scope.companies) || !Array.isArray(contract.companyIds) || !contract.companyIds.length
    || contract.companyIds.length > 50 || !contract.companyIds.every(id => scope.companies.includes(String(id)))) {
    fail('vistos_company_forbidden', 'Chybí potvrzený firemní rozsah přístupu.', 403);
  }
  try { assertVistosInstallation(env, contract); }
  catch { fail('vistos_installation_unverified', 'Zdroj nemá potvrzenou instalaci.'); }
}

function metadata(entity) {
  return { mode: 'existing', label: entity === 'Contract' ? 'Komunální smlouvy v Trasách svozu' : 'Položky komunálních smluv v Trasách svozu',
    available: false, count: null, countVerified: false, countObservedAt: null, provider: 'vistos',
    nativeModule: 'collection-routes', sourceEntity: entity, sourceKind: 'collection_snapshot',
    scopeDescription: 'Omezená podmnožina komunálních smluv ze snímku Tras svozu.',
    completeness: 'partial', healthStatus: 'blocked', stale: true, sourceUpdatedAt: null, error: null };
}

function safeError(error) {
  return error instanceof VistosModuleError ? { code: error.code, message: error.message }
    : { code: 'vistos_existing_contracts_unavailable', message: unavailableMessage };
}

// Every statement starts with SELECT. The existing archive accessor treats other
// prefixes as writes and must never enter its cutover write barrier here.
const boundedRows = `SELECT row_number,source_entity,source_id,summary_json
  FROM collection_import_rows INDEXED BY idx_collection_import_rows_batch
  WHERE batch_id=? ORDER BY row_number LIMIT ?`;
const projectedIdentity = `SELECT row_number,source_entity,source_id,
  CAST(json_extract(summary_json,'$.contractId') AS TEXT) AS contract_id,
  CAST(json_extract(summary_json,'$.contractRowId') AS TEXT) AS contract_row_id,
  CAST(json_extract(summary_json,'$.sourceContractId') AS TEXT) AS parent_id,
  json_extract(summary_json,'$.sourceEntity') AS declared_entity,
  json_extract(summary_json,'$.sourceId') AS declared_id,
  json_extract(summary_json,'$.contractNumber') AS contract_number,
  json_extract(summary_json,'$.validFrom') AS valid_from,
  json_extract(summary_json,'$.validTo') AS valid_to,
  CAST(json_extract(summary_json,'$.sourceCustomerId') AS TEXT) AS customer_id
  FROM (${boundedRows})`;

async function loadSnapshot(env) {
  const db = getCollectionArchiveDatabase(env, { required: false });
  if (!db) fail('vistos_existing_contracts_unavailable', unavailableMessage);
  const batch = await db.prepare(`SELECT id,source,source_mode,api_status,row_count,created_at,finished_at,
    json_extract(metadata_json,'$.sourceVerifiedAt') AS source_verified_at,
    json_extract(metadata_json,'$.persistedRowCount') AS persisted_rows,
    json_extract(metadata_json,'$.filter.Status_FK') AS status_filter,
    json_extract(metadata_json,'$.filter.Typsmlouvy_FK') AS contract_type_filter
    FROM collection_import_batches WHERE source='vistos' AND source_mode='vistos-komunal-preview'
      AND api_status='ready' ORDER BY created_at DESC,id DESC LIMIT 1`).first();
  if (!batch) fail('vistos_existing_contracts_missing', 'Ověřený snímek komunálních smluv zatím není dostupný.');
  if (!Number.isSafeInteger(batch.row_count) || batch.row_count < 0 || batch.row_count > VISTOS_EXISTING_CONTRACT_LIMITS.rows) {
    fail('vistos_existing_contracts_bounds', 'Snímek překročil bezpečný rozsah čtení.');
  }
  // These are the existing collection source policy, not a new Vistos filter.
  if (batch.status_filter !== 74 || batch.contract_type_filter !== '[14735]'
    || batch.persisted_rows !== batch.row_count) fail('vistos_existing_contracts_provenance', unavailableMessage);
  const bounds = [batch.id, VISTOS_EXISTING_CONTRACT_LIMITS.rows + 1];
  const size = await db.prepare(`SELECT COUNT(*) AS row_count,COUNT(DISTINCT row_number) AS distinct_rows,
    COALESCE(SUM(LENGTH(CAST(summary_json AS BLOB))),0) AS total_bytes,
    COALESCE(MAX(LENGTH(CAST(summary_json AS BLOB))),0) AS largest_row,
    COALESCE(SUM(CASE WHEN json_valid(summary_json) THEN 0 ELSE 1 END),0) AS invalid_json
    FROM (${boundedRows})`).bind(...bounds).first();
  if (size.row_count !== batch.row_count || size.distinct_rows !== batch.row_count || size.invalid_json
    || size.total_bytes > VISTOS_EXISTING_CONTRACT_LIMITS.bytes || size.largest_row > VISTOS_EXISTING_CONTRACT_LIMITS.rowBytes) {
    fail('vistos_existing_contracts_bounds', 'Snímek nemá potvrzený úplný a bezpečný rozsah.');
  }
  const identity = await db.prepare(`SELECT COUNT(*) AS row_count,COUNT(DISTINCT source_id) AS unique_source_ids,
    COUNT(DISTINCT contract_id) AS contract_count,
    COUNT(DISTINCT CASE WHEN source_entity='ContractRow' THEN contract_row_id END) AS contract_row_count,
    COALESCE(SUM(CASE WHEN source_entity='ContractRow' THEN 1 ELSE 0 END),0) AS item_rows,
    COALESCE(SUM(CASE WHEN COALESCE(source_entity,'') NOT IN ('Contract','ContractRow') OR declared_entity IS NOT source_entity
      OR declared_id IS NOT source_id OR contract_id IS NULL OR contract_id NOT GLOB '[1-9]*'
      OR contract_id GLOB '*[^0-9]*' OR LENGTH(contract_id)>16 OR CAST(contract_id AS INTEGER)>9007199254740991 OR parent_id IS NOT contract_id
      OR (source_entity='ContractRow' AND (contract_row_id IS NULL OR contract_row_id NOT GLOB '[1-9]*'
        OR contract_row_id GLOB '*[^0-9]*' OR LENGTH(contract_row_id)>16 OR CAST(contract_row_id AS INTEGER)>9007199254740991))
      OR (source_entity='Contract' AND COALESCE(contract_row_id,'')<>'')
      OR source_id IS NOT ('Contract:' || contract_id || CASE WHEN source_entity='ContractRow'
        THEN ':ContractRow:' || contract_row_id ELSE '' END) THEN 1 ELSE 0 END),0) AS invalid_ids
    FROM (${projectedIdentity})`).bind(...bounds).first();
  if (identity.row_count !== batch.row_count || identity.invalid_ids || identity.unique_source_ids !== batch.row_count
    || identity.contract_row_count !== identity.item_rows) fail('vistos_existing_contracts_identity', 'Snímek nepotvrdil jednoznačná zdrojová ID.');
  const conflicts = await db.prepare(`SELECT COUNT(*) AS conflicting_contracts FROM (
    SELECT contract_id FROM (${projectedIdentity}) GROUP BY contract_id
    HAVING COUNT(DISTINCT COALESCE(contract_number,''))>1 OR COUNT(DISTINCT COALESCE(valid_from,''))>1
      OR COUNT(DISTINCT COALESCE(valid_to,''))>1 OR COUNT(DISTINCT COALESCE(customer_id,''))>1
  )`).bind(...bounds).first();
  if (conflicts.conflicting_contracts) fail('vistos_existing_contracts_identity', 'Snímek obsahuje konfliktní údaje stejné smlouvy.');
  return { db, batch, counts: { Contract: identity.contract_count, ContractRow: identity.contract_row_count } };
}

function verifiedState(entity, context, installation, observedAt = new Date().toISOString()) {
  const sourceUpdatedAt = sourceTime(context.batch.source_verified_at).instant;
  const freshness = collectionRoutesSnapshotHealth(sourceUpdatedAt, Date.parse(observedAt));
  return { metadata: { ...metadata(entity), available: true, count: context.counts[entity], countVerified: true,
    countObservedAt: observedAt, healthStatus: 'partial', sourceUpdatedAt,
    stale: freshness.status !== 'fresh', freshnessStatus: freshness.status,
    staleAfterSeconds: COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS / 1000, sourceCreatedAt: sourceTime(context.batch.created_at).instant,
    sourceBatchId: context.batch.id, sourceFilter: { Status_FK: 74, Typsmlouvy_FK: [14735] },
    sourceSnapshotRows: context.batch.row_count, parentIdentityVerified: true }, context: { ...context, installation } };
}

export async function readVistosExistingContractState(env, scope, contract, entity) {
  try {
    authorize(env, scope, contract, entity);
    return verifiedState(entity, await loadSnapshot(env), scope.installation);
  } catch (error) { return { metadata: { ...metadata(entity), error: safeError(error) }, context: null }; }
}

// Request-local sharing only: the overview can show both entities without
// repeating bounded identity checks. No global or cross-user cache is created.
export async function readVistosExistingContractStates(env, scope, contract) {
  try {
    authorize(env, scope, contract, 'Contract');
    const context = await loadSnapshot(env), observedAt = new Date().toISOString();
    return Object.fromEntries([...ENTITIES].map(entity => [entity, verifiedState(entity, context, scope.installation, observedAt)]));
  } catch (error) {
    return Object.fromEntries([...ENTITIES].map(entity => [entity, { metadata: { ...metadata(entity), error: safeError(error) }, context: null }]));
  }
}

function validateQuery(definition, query) {
  if (!query || !Number.isSafeInteger(query.pageSize) || query.pageSize < 1 || query.pageSize > VISTOS_MODULE_LIMITS.pageSize
    || !Number.isSafeInteger(query.page) || query.page < 1 || !Number.isSafeInteger(query.offset)
    || query.offset !== (query.page - 1) * query.pageSize || query.offset > VISTOS_MODULE_LIMITS.maxOffset
    || query.id && (query.id !== numericId(query.id) || query.page !== 1)
    || !Array.isArray(query.columns) || query.columns.length > 30
    || new Set(query.columns.map(column => column.key)).size !== query.columns.length
    || query.columns.some(column => !definition.columns.some(known => known.key === column.key))) {
    fail('vistos_module_query_invalid', 'Neplatný rozsah nebo sloupce seznamu.', 400);
  }
}

const PAGE_FIELDS = 'row_number,source_entity,composite_id,parent_id,child_id,declared_id,contract_number,valid_from,valid_to,customer_id,product_id,row_name';

function projectedSourceSelection(entity) {
  // Parent metadata originates in buildVistosKommunalPreview's Contract loop;
  // children repeat it. Select its representative from one bounded batch input.
  // A grouped identity self-join can make D1 restart the aggregation for every
  // outer row. Carry only the permitted scalars through the window instead.
  const projection = `SELECT row_number,source_entity,source_id AS composite_id,
    CAST(json_extract(summary_json,'$.contractId') AS TEXT) AS parent_id,
    CAST(json_extract(summary_json,'$.contractRowId') AS TEXT) AS child_id,
    json_extract(summary_json,'$.sourceId') AS declared_id,
    json_extract(summary_json,'$.contractNumber') AS contract_number,
    json_extract(summary_json,'$.validFrom') AS valid_from,json_extract(summary_json,'$.validTo') AS valid_to,
    CAST(json_extract(summary_json,'$.sourceCustomerId') AS TEXT) AS customer_id,
    CAST(json_extract(summary_json,'$.productId') AS TEXT) AS product_id,
    json_extract(summary_json,'$.rowName') AS row_name FROM (${boundedRows})`;
  return entity === 'Contract'
    ? `SELECT parent_id AS source_id,${PAGE_FIELDS} FROM (
        SELECT ${PAGE_FIELDS},ROW_NUMBER() OVER (PARTITION BY parent_id ORDER BY row_number) AS representative
        FROM (${projection})
      ) WHERE representative=1`
    : `SELECT child_id AS source_id,${PAGE_FIELDS} FROM (${projection}) WHERE source_entity='ContractRow'`;
}

export async function readVistosExistingContractPage(env, scope, contract, definition, query, state) {
  authorize(env, scope, contract, definition?.entity);
  validateQuery(definition, query);
  if (!state?.metadata?.available || !state.context || state.metadata.sourceEntity !== definition.entity
    || state.context.installation !== scope.installation) {
    const error = state?.metadata?.error;
    fail(error?.code || 'vistos_existing_contracts_unavailable', error?.message || unavailableMessage);
  }
  const { db, batch } = state.context;
  const columns = query.columns.filter(column => sourceColumns[definition.entity].has(column.key));
  const filter = query.id ? ' WHERE p.source_id=?' : '';
  const ids = query.id ? [query.id] : [];
  const selected = projectedSourceSelection(definition.entity);
  const bounds = [batch.id, VISTOS_EXISTING_CONTRACT_LIMITS.rows + 1];
  try {
    const result = await db.batch([
      db.prepare(`SELECT COUNT(*) AS count FROM (${selected}) p${filter}`).bind(...bounds, ...ids),
      db.prepare(`SELECT p.source_id,${PAGE_FIELDS} FROM (${selected}) p${filter}
        ORDER BY LENGTH(p.source_id),p.source_id LIMIT ? OFFSET ?`)
        .bind(...bounds, ...ids, query.pageSize, query.offset)
    ]);
    const total = result[0]?.results?.[0]?.count, records = result[1]?.results;
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(records)
      || !query.id && total !== state.metadata.count || query.id && total > 1
      || records.length !== Math.max(0, Math.min(query.pageSize, total - query.offset))) {
      fail('vistos_existing_contracts_changed', 'Snímek se během čtení změnil. Obnovte seznam.', 409);
    }
    if (query.page > 1 && query.offset >= total) fail('vistos_module_page_out_of_range', 'Stránka již neexistuje. Vraťte se na první.', 409);
    let previous = 0;
    const rows = records.map(record => {
      const id = numericId(record.source_id), parentId = numericId(record.parent_id);
      const compositeId = parentId ? `Contract:${parentId}${record.source_entity === 'ContractRow' ? `:ContractRow:${record.child_id}` : ''}` : null;
      if (!id || !parentId || Number(id) <= previous || query.id && id !== query.id
        || !ENTITIES.has(record.source_entity) || record.source_entity === 'ContractRow' && !numericId(record.child_id)
        || record.source_entity === 'Contract' && record.child_id
        || record.composite_id !== compositeId || record.declared_id !== compositeId
        || definition.entity === 'Contract' && id !== parentId
        || definition.entity === 'ContractRow' && (record.source_entity !== 'ContractRow' || id !== record.child_id)) {
        fail('vistos_existing_contracts_identity', 'Snímek nepotvrdil jednoznačná zdrojová ID.');
      }
      previous = Number(id);
      const fields = definition.entity === 'Contract'
        ? { Id: id, ContractNumber: record.contract_number, Directory_FK: { Id: numericId(record.customer_id) },
          StartDate: record.valid_from, EndDate: record.valid_to }
        : { Id: id, Contract_FK: { Id: parentId }, Product_FK: { Id: numericId(record.product_id) }, Name: record.row_name };
      return { id, values: Object.fromEntries(columns.map(column => [column.key, vistosModuleCell(fields, column)])) };
    });
    return { entity: definition.entity, status: total ? 'ready' : 'empty', readOnly: true, writesBusinessData: false,
      columns: columns.map(({ key, label, type }) => ({ key, label, type })), rows,
      pagination: { page: query.page, pageSize: query.pageSize, total, returned: rows.length,
        hasNext: query.offset + rows.length < total, hasPrevious: query.page > 1 },
      source: { ...state.metadata, mode: 'existing', loadedAt: new Date().toISOString(), totalRecords: total,
        orderVerified: true, filterVerified: true, snapshotIsolationVerified: true, countVerified: true,
        fields: columns.map(column => column.key),
        unavailableFields: query.columns.filter(column => !sourceColumns[definition.entity].has(column.key)).map(column => column.key) },
      capabilities: { write: false, globalSearch: false, liveRead: false } };
  } catch (error) {
    if (error instanceof VistosModuleError) throw error;
    fail('vistos_existing_contracts_unavailable', unavailableMessage);
  }
}
