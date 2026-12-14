import { getVistosSchemaEntity, loginVistosExecute } from './vistos-execute-client.js';
import { vistosSchemaColumnMetadata } from './vistos-contacts-audit.js';
import { assertVistosInstallation, loadIntegrationContract } from './vistos-integration-store.js';
import { fingerprint } from './vistos-values.js';
import { preflightVistosExport } from './vistos-export-preflight.js';

// Preview accepts a bounded, already decoded CSV/XLSX slice. It never writes
// records, stores a file, changes a checkpoint, or trusts a client schema.
export const IMPORT_PREVIEW_LIMITS = Object.freeze({ bytes: 1048576, rows: 500, columns: 250 });
const ENTITIES = new Set(['Company', 'DirectoryBranch', 'Contact', 'Contract', 'ContractRow',
  'ServiceList', 'ServiceListItem', 'InvoiceIssued', 'Payment', 'Vehicle', 'AnalysesIvo']);
const SECRET = /password|passwd|secret|token|cookie|authorization|credential/i;
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };

export async function readImportPreviewJson(request) {
  const origin = request.headers.get('Origin');
  if ((origin && origin !== new URL(request.url).origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    fail('vistos_import_invalid_origin', 403);
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) fail('vistos_import_json_required', 415);
  const declared = request.headers.get('Content-Length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > IMPORT_PREVIEW_LIMITS.bytes)) fail('vistos_import_preview_too_large', 413);
  const reader = request.body?.getReader();
  if (!reader) fail('vistos_import_body_missing');
  const chunks = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > IMPORT_PREVIEW_LIMITS.bytes) { await reader.cancel(); fail('vistos_import_preview_too_large', 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('vistos_import_json_invalid'); }
  if (!payload || Array.isArray(payload) || typeof payload !== 'object') fail('vistos_import_json_invalid');
  const allowed = new Set(['entity', 'columns', 'rows', 'exportedAt', 'scope']);
  if (Object.keys(payload).some(key => !allowed.has(key))) fail('vistos_import_client_contract_forbidden');
  if (!ENTITIES.has(payload.entity)) fail('vistos_import_entity_invalid');
  if (!Array.isArray(payload.rows) || payload.rows.length > IMPORT_PREVIEW_LIMITS.rows ||
      !Array.isArray(payload.columns) || payload.columns.length > IMPORT_PREVIEW_LIMITS.columns) fail('vistos_import_preview_limits', 413);
  return payload;
}

function schemaType(column) {
  if (column.field === 'Id') return 'id';
  if (column.field.endsWith('_FK') || column.field.endsWith('_RecordId')) return 'reference_id';
  if (column.field === 'Modified' || column.field === 'Created') return 'datetime';
  const datatype = String(column.datatype || '').toLowerCase();
  if (/^(?:int|integer|bigint|smallint|tinyint)$/.test(datatype)) return 'integer';
  if (/^(?:decimal|numeric|money|smallmoney|double|float|real)(?:\b|\()/i.test(datatype)) return 'decimal';
  if (/^(?:date)$/.test(datatype)) return 'date';
  if (/^(?:datetime|datetime2|datetimeoffset|timestamp)/.test(datatype)) return 'datetime';
  if (/^(?:bit|bool|boolean)$/.test(datatype)) return 'boolean';
  // Unknown metadata does not establish a date, money, identity or FK mapping.
  return 'text';
}

export async function schemaForImportPreview(entity, schema, rules = {}) {
  if (!ENTITIES.has(entity)) fail('vistos_import_entity_invalid');
  const declaredEntity = schema?.data?.EntityName ?? schema?.EntityName;
  if (declaredEntity && declaredEntity !== entity) fail('vistos_import_schema_entity_mismatch', 502);
  const columns = vistosSchemaColumnMetadata(schema).filter(column =>
    /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(column.field) && !SECRET.test(column.field));
  if (!columns.some(column => column.field === 'Id')) fail('vistos_import_schema_identity_unverified', 502);
  const fields = columns.map(column => ({ key: column.field,
    headers: [...new Set([column.field, column.caption].filter(value => typeof value === 'string' && value.trim()))],
    type: schemaType(column),
    ...(column.field === 'Id' ? { role: 'id' } : column.field === 'Modified' ? { role: 'modified' }
      : column.field === 'Created' ? { role: 'created' } : {}) }));
  // A local time zone is evidence from the reviewed integration contract only.
  // Client input and the host's time zone are never a source-time authority.
  return { verified: true, entity, revision: await fingerprint({ entity, fields }), fields,
    ...(rules.sourceTimeZoneVerified === true && typeof rules.sourceTimeZone === 'string'
      ? { timeZone: rules.sourceTimeZone, timeZoneVerified: true } : {}) };
}

export async function previewVistosImport(env, scope, payload, dependencies = {}) {
  if (!ENTITIES.has(payload?.entity)) fail('vistos_import_entity_invalid');
  const loadContract = dependencies.loadContract || loadIntegrationContract;
  const contract = await loadContract(scope.db, scope.installation);
  assertVistosInstallation(env, contract);
  const readEnv = { ...env, VISTOS_EXACT_DECIMALS: true, VISTOS_REQUIRE_SHARED_BUDGET: true,
    syncRequestDeadline: Date.now() + 25000 };
  const session = await (dependencies.login || loginVistosExecute)(readEnv);
  const schema = await (dependencies.schema || getVistosSchemaEntity)(readEnv, session, payload.entity);
  const schemaContract = await schemaForImportPreview(payload.entity, schema, contract.entities?.[payload.entity]);
  const result = await preflightVistosExport(payload, schemaContract,
    { maxRows: IMPORT_PREVIEW_LIMITS.rows, maxColumns: IMPORT_PREVIEW_LIMITS.columns, maxIssues: 100 });
  return { ...result, readOnly: true, writesBusinessData: false, persisted: false, importExecuted: false,
    writeReady: false, reviewRequired: ['source_relations', 'company_scope', 'export_completeness', 'delta_cutover'],
    schema: { source: 'GetSchemaEntity', revision: schemaContract.revision, entity: payload.entity },
    limits: IMPORT_PREVIEW_LIMITS };
}

export function importPreviewFailure(error) {
  const allowed = new Set(['vistos_import_invalid_origin', 'vistos_import_json_required', 'vistos_import_preview_too_large',
    'vistos_import_body_missing', 'vistos_import_json_invalid', 'vistos_import_client_contract_forbidden',
    'vistos_import_entity_invalid', 'vistos_import_preview_limits', 'vistos_import_schema_entity_mismatch',
    'vistos_import_schema_identity_unverified', 'vistos_installation_unverified', 'vistos_company_scope_required',
    'vistos_company_forbidden']);
  const known = allowed.has(error?.code);
  const rateLimited = error?.code === 'vistos_request_budget_exhausted' || Number(error?.upstreamStatus) === 429;
  return { status: known && [400, 403, 413, 415, 502].includes(error.status) ? error.status : rateLimited ? 429 : 503,
    body: { error: 'Kontrolu exportu nelze dokončit. Ověřte formát a dostupnost zdrojového schématu.',
      code: known ? error.code : rateLimited ? 'vistos_import_source_rate_limited' : 'vistos_import_preview_unavailable',
      readOnly: true, writesBusinessData: false, persisted: false, importExecuted: false } };
}
