import { getVistosPage, getVistosSchemaEntity, loginVistosExecute } from './vistos-execute-client.js';
import { vistosSchemaColumnNames } from './vistos-contacts-audit.js';
import { numericId } from './vistos-values.js';
import { customerSourceReference } from './customer-directory.js';
import { FLEET_VISTOS_VEHICLE_ACTIVE_FILTER, shortVin } from './fleet-vistos-vehicle-preview.js';

export const VISTOS_MODULE_LIMITS = Object.freeze({ pageSize: 50, defaultPageSize: 25, maxOffset: 1000000, maxLogicalCalls: 9, deadlineMs: 25000 });
export class VistosModuleError extends Error {
  constructor(code, message, status = 502) { super(message); this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new VistosModuleError(code, message, status); };

export function vistosModuleQuery(params, availableColumns) {
  const allowed = new Set(['page', 'pageSize', 'id', 'mode', 'columns']);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) {
    fail('vistos_module_query_invalid', 'Tento filtr seznam nepodporuje.', 400);
  }
  const integer = (key, fallback, maximum) => {
    const raw = params.get(key);
    if (raw === null) return fallback;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1 || Number(raw) > maximum) {
      fail('vistos_module_query_invalid', 'Neplatné stránkování.', 400);
    }
    return Number(raw);
  };
  const pageSize = integer('pageSize', VISTOS_MODULE_LIMITS.defaultPageSize, VISTOS_MODULE_LIMITS.pageSize);
  const page = integer('page', 1, VISTOS_MODULE_LIMITS.maxOffset + 1), offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset) || offset > VISTOS_MODULE_LIMITS.maxOffset) fail('vistos_module_query_invalid', 'Stránka je mimo povolený rozsah.', 400);
  const id = params.has('id') ? numericId(params.get('id')) : null;
  if (params.has('id') && (!id || page !== 1)) fail('vistos_module_query_invalid', 'Přesné zdrojové ID použijte na první stránce.', 400);
  const mode = params.get('mode') || 'auto';
  if (!['auto', 'archive', 'live', 'existing'].includes(mode)) fail('vistos_module_query_invalid', 'Neznámý zdroj seznamu.', 400);
  let columns = availableColumns;
  if (params.has('columns')) {
    const names = params.get('columns').split(',');
    if (!names.length || names.length > 30 || new Set(names).size !== names.length || names.some(name => !availableColumns.some(item => item.key === name))) {
      fail('vistos_module_columns_invalid', 'Požadované sloupce nejsou dostupné pro tento přístup.', 400);
    }
    columns = names.map(name => availableColumns.find(item => item.key === name));
  }
  return { page, pageSize, offset, id, mode, columns };
}

function text(value) {
  if (typeof value === 'string') return value.slice(0, 1000);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

// Only scalar values and the declared reference identity/caption leave this reader.
// Expanded foreign objects and unrequested fields cannot bypass disclosure rules.
export function vistosModuleCell(row, field) {
  if (field.type === 'reference') {
    const reference = customerSourceReference(row, field.key);
    const caption = reference.name || (typeof row[field.key] === 'string' ? text(row[field.key]) : null);
    if (!reference.id && !caption) return null;
    return { id: reference.id, caption, state: 'source_reference', targetVerified: false };
  }
  const value = row[field.key];
  if (field.type === 'boolean') return typeof value === 'boolean' ? value : null;
  if (field.type === 'id') return numericId(value);
  return text(value);
}

function validatePage(result, start, length, filter) {
  if (!result.countEvidence?.totalReported || !result.countEvidence?.filteredReported
    || !Number.isSafeInteger(result.total) || !Number.isSafeInteger(result.filtered)
    || result.filtered < 0 || result.total < result.filtered || (!filter && result.total !== result.filtered)) {
    fail('vistos_module_count_unverified', 'Zdroj nepotvrdil počet záznamů.');
  }
  if (!Array.isArray(result.rows) || result.rows.length !== Math.max(0, Math.min(length, result.filtered - start))) {
    fail('vistos_module_page_unverified', 'Zdroj nepotvrdil rozsah stránky. Obnovte seznam.');
  }
  let previous = 0;
  for (const row of result.rows) {
    const id = numericId(row?.Id);
    if (!id || Number(id) <= previous) fail('vistos_module_order_unverified', 'Zdroj nepotvrdil jednoznačné pořadí ID.');
    previous = Number(id);
    if (filter && Object.hasOwn(filter, 'Id') && id !== String(filter.Id)) fail('vistos_module_filter_unverified', 'Zdroj nepotvrdil přesný filtr ID.');
    for (const [field, ids] of Object.entries(filter || {})) {
      if (field === 'Id') continue;
      const reference = customerSourceReference(row, field);
      if (!Array.isArray(ids) || !reference.id || !ids.some(value => String(value) === reference.id)) {
        fail('vistos_module_filter_unverified', 'Zdroj nepotvrdil rozsah stávajícího modulu.');
      }
    }
  }
  if (filter && Object.hasOwn(filter, 'Id') && result.filtered > 1) fail('vistos_module_identity_unverified', 'Zdrojové ID není jednoznačné.');
  return result;
}
function sameCounts(a, b) {
  if (a.total !== b.total || a.filtered !== b.filtered) fail('vistos_module_source_changed', 'Počet záznamů se během načítání změnil. Obnovte seznam.', 409);
}

export async function readVistosModuleLive(env, definition, query) {
  const readEnv = { ...env, VISTOS_EXACT_DECIMALS: true, VISTOS_REQUIRE_SHARED_BUDGET: true,
    syncRequestDeadline: Math.min(Date.now() + VISTOS_MODULE_LIMITS.deadlineMs, Number(env.syncRequestDeadline) || Infinity) };
  let calls = 0;
  const call = async operation => {
    if (++calls > VISTOS_MODULE_LIMITS.maxLogicalCalls) fail('vistos_module_read_limit', 'Čtení překročilo bezpečný rozsah.');
    return operation();
  };
  const session = await call(() => loginVistosExecute(readEnv));
  const schema = await call(() => getVistosSchemaEntity(readEnv, session, definition.entity));
  const declared = schema?.data?.EntityName || schema?.EntityName;
  const names = new Set(vistosSchemaColumnNames(schema));
  if (declared && declared !== definition.entity || !names.has('Id')) fail('vistos_module_schema_unverified', 'Zdroj nepotvrdil schéma entity se systémovým ID.');
  const nativeFilter = definition.entity === 'Vehicle' ? FLEET_VISTOS_VEHICLE_ACTIVE_FILTER : null;
  const policyFields = Object.keys(nativeFilter || {});
  if (policyFields.some(field => !names.has(field))) fail('vistos_module_schema_unverified', 'Zdroj nepotvrdil pole rozsahu stávajícího modulu.');
  const columns = query.columns.filter(item => names.has(item.key));
  const requested = [...new Set(['Id', ...columns.map(item => item.key), ...policyFields])];
  const filter = query.id ? { ...nativeFilter, Id: Number(query.id) } : nativeFilter;
  const withPolicyFields = selectedColumns => [...new Set([...selectedColumns, ...policyFields])];
  const page = async (start, length, selectedFilter = filter, selectedColumns = requested) => validatePage(
    await call(() => getVistosPage(readEnv, session, definition.entity, withPolicyFields(selectedColumns), selectedFilter, start, length, { order: 'Id asc' })),
    start, length, selectedFilter);
  const current = await page(query.offset, query.pageSize);
  if (query.page > 1 && query.offset >= current.filtered) fail('vistos_module_page_out_of_range', 'Stránka již neexistuje. Vraťte se na první.', 409);
  const repeated = await page(query.offset, Math.min(query.pageSize, 2));
  sameCounts(current, repeated);
  if (JSON.stringify(current.rows.slice(0, 2).map(row => numericId(row.Id))) !== JSON.stringify(repeated.rows.map(row => numericId(row.Id)))) {
    fail('vistos_module_order_unverified', 'Pořadí záznamů se během načítání změnilo.');
  }
  if (query.offset > 0) {
    const previous = await page(query.offset - 1, 1, filter, ['Id']);
    sameCounts(current, previous);
    if (Number(previous.rows[0]?.Id) >= Number(current.rows[0]?.Id)) fail('vistos_module_order_unverified', 'Zdroj nepotvrdil hranici stránky.');
  } else if (current.filtered > 1) {
    const reverse = validatePage(await call(() => getVistosPage(readEnv, session, definition.entity, withPolicyFields(['Id']), filter, 0, 1, { order: 'Id desc' })), 0, 1, filter);
    sameCounts(current, reverse);
    const reverseId = Number(reverse.rows[0]?.Id), last = Number(current.rows.at(-1)?.Id);
    if (reverseId <= Number(current.rows[0]?.Id) || (current.filtered === current.rows.length ? reverseId !== last : reverseId <= last)) {
      fail('vistos_module_order_unverified', 'Zdroj nepotvrdil řazení podle ID.');
    }
  }
  if (query.id) {
    const negative = await page(0, 1, { ...nativeFilter, Id: 0 }, ['Id']);
    if (negative.total !== current.total || negative.filtered !== 0 || negative.rows.length) fail('vistos_module_filter_unverified', 'Zdroj nepotvrdil přesný filtr ID.');
    if (!current.filtered) {
      const control = await page(0, 1, nativeFilter, ['Id']);
      if (control.total !== current.total) fail('vistos_module_source_changed', 'Počet záznamů se během čtení změnil.', 409);
      if (control.filtered) {
        const positive = await page(0, 1, { ...nativeFilter, Id: Number(control.rows[0].Id) }, ['Id']);
        if (positive.total !== current.total || positive.filtered !== 1 || numericId(positive.rows[0]?.Id) !== numericId(control.rows[0].Id)) {
          fail('vistos_module_filter_unverified', 'Zdroj nepotvrdil filtr existujícího ID.');
        }
      }
    }
  }
  if (nativeFilter) {
    // The existing fleet exposes active Vistos vehicles only. A source must
    // honor both that policy and exact-ID filtering, including negative controls.
    const negative = await page(0, 1, Object.fromEntries(policyFields.map(field => [field, [0]])), ['Id']);
    if (negative.total !== current.total || negative.filtered !== 0 || negative.rows.length) {
      fail('vistos_module_filter_unverified', 'Zdroj nepotvrdil rozsah stávajícího modulu.');
    }
  }
  return { entity: definition.entity, status: current.filtered ? 'ready' : 'empty', readOnly: true, writesBusinessData: false,
    columns: columns.map(({ key, label, type }) => ({ key, label, type })),
    rows: current.rows.map(row => ({ id: numericId(row.Id), values: Object.fromEntries(columns.map(field => [field.key,
      definition.entity === 'Vehicle' && field.key === 'VIN' ? shortVin(row.VIN) || null : vistosModuleCell(row, field)])) })),
    pagination: { page: query.page, pageSize: query.pageSize, total: current.filtered, returned: current.rows.length,
      hasNext: query.offset + current.rows.length < current.filtered, hasPrevious: query.page > 1 },
    source: { provider: 'vistos', entity: definition.entity, mode: 'live', loadedAt: new Date().toISOString(),
      totalRecords: nativeFilter ? current.filtered : current.total,
      sourceCount: nativeFilter ? query.id ? null : current.filtered : current.total,
      sourceCountVerified: !nativeFilter || !query.id, completeness: 'unknown', countVerified: true,
      orderVerified: true, filterVerified: true, snapshotIsolationVerified: false, logicalCalls: calls,
      unavailableFields: query.columns.filter(field => !names.has(field.key)).map(field => field.key), sourceTimeZoneVerified: false },
    capabilities: { write: false, globalSearch: false } };
}
