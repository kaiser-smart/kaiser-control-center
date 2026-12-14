import { fingerprint, numericId } from './vistos-values.js';

/**
 * Read-only validation of already decoded export cells. This module has no storage,
 * Vistos client, default field aliases, or data-write capability.
 *
 * The second argument MUST be a server-loaded, verified runtime schema contract,
 * never a `verified: true` object accepted from the upload request. Its shape is:
 * { verified, entity, revision, fields: [{ key, headers, type, role?, required?,
 *   currencyKey?, allowedValues?, valueMap?, decimalFormat?, encoding? }],
 *   timeZone?, timeZoneVerified? }
 * Roles are id, modified, created and amount. Types are id, reference_id,
 * reference_label, text, integer, boolean, decimal, currency, date, datetime and ignored.
 * `headers` are exact, verified export captions; '(1)' suffixes remain significant.
 * Date encodings, when explicitly supplied, are text, excel1900 and excel1904.
 * Financial decimal numbers must retain their XML/CSV source text; a fractional
 * JavaScript Number is not evidence of the original accounting precision.
 */
export const VISTOS_EXPORT_PREFLIGHT_LIMITS = Object.freeze({
  maxRows: 10000,
  maxColumns: 300,
  maxCellChars: 100000,
  maxIssues: 200,
});

const VERSION = 'vistos-export-preflight-v1';
const TYPES = new Set(['id', 'reference_id', 'reference_label', 'text', 'integer', 'boolean',
  'decimal', 'currency', 'date', 'datetime', 'ignored']);
const ROLES = new Set(['id', 'modified', 'created', 'amount']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DAY = 86400000;
const FORMATTERS = new Map();
const FOOTER = /^Vyexportováno z Vistosu dne \d{1,2}\.\s*\d{1,2}\.\s*\d{4}\s+v\s+\d{1,2}:\d{2}(?::\d{2})?\s*$/u;
const isBlank = value => value === null || value === undefined || (typeof value === 'string' && !value.trim());
const headerName = value => typeof value === 'string' ? value.normalize('NFC').trim() : '';
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function safeLimits(options) {
  return Object.fromEntries(Object.entries(VISTOS_EXPORT_PREFLIGHT_LIMITS).map(([key, fallback]) => {
    const value = options?.[key];
    return [key, Number.isSafeInteger(value) && value > 0 ? value : fallback];
  }));
}

function issueCollector(maxIssues) {
  const issues = [], counts = { error: 0, warning: 0 }, codes = Object.create(null);
  return {
    issues, counts, codes,
    add(severity, code, location = {}) {
      counts[severity] += 1;
      codes[code] = (codes[code] || 0) + 1;
      if (issues.length < maxIssues) issues.push({ severity, code, ...location });
    },
  };
}

function utcWall(parts) {
  const { year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0 } = parts;
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31
    || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59
    || millisecond < 0 || millisecond > 999) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.getTime();
}

function formatter(timeZone) {
  if (!FORMATTERS.has(timeZone)) FORMATTERS.set(timeZone, new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }));
  return FORMATTERS.get(timeZone);
}

function localParts(instant, timeZone) {
  return Object.fromEntries(formatter(timeZone).formatToParts(new Date(instant))
    .filter(part => ['year', 'month', 'day', 'hour', 'minute', 'second'].includes(part.type))
    .map(part => [part.type, Number(part.value)]));
}

function dayString(parts) {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function resolveWallClock(parts, timeZone) {
  const wall = utcWall(parts);
  if (wall === null) return { error: 'invalid_calendar_datetime' };
  const offsets = new Set();
  // Both offsets around a DST change must be considered; never silently choose
  // one of the repeated fall-back hours or roll a nonexistent spring hour forward.
  for (const hours of [-36, -12, 0, 12, 36]) {
    const probe = wall + hours * 3600000;
    const local = localParts(probe, timeZone);
    offsets.add(utcWall(local) - (probe - parts.millisecond));
  }
  const candidates = [];
  for (const offset of offsets) {
    const candidate = wall - offset;
    const local = localParts(candidate, timeZone);
    if (['year', 'month', 'day', 'hour', 'minute', 'second'].every(key => local[key] === parts[key])) candidates.push(candidate);
  }
  if (candidates.length === 0) return { error: 'nonexistent_local_datetime' };
  if (candidates.length !== 1) return { error: 'ambiguous_local_datetime_requires_offset' };
  return { instant: new Date(candidates[0]).toISOString() };
}

function excelWall(value, encoding) {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^\d+(?:\.\d{1,16})?$/.test(text)) return { error: 'invalid_excel_serial' };
  const [whole, fraction = ''] = text.split('.');
  const days = Number(whole);
  if (!Number.isSafeInteger(days) || days < 0 || days > 2958465 || (encoding === 'excel1900' && days === 60)) {
    return { error: 'invalid_excel_serial' };
  }
  const scale = 10n ** BigInt(fraction.length);
  const fractionMs = Number((BigInt(fraction || '0') * BigInt(DAY) + scale / 2n) / scale);
  const epoch = encoding === 'excel1904' ? Date.UTC(1904, 0, 1)
    : days < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  const date = new Date(epoch + days * DAY + fractionMs);
  return { parts: {
    year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
    hour: date.getUTCHours(), minute: date.getUTCMinutes(), second: date.getUTCSeconds(),
    millisecond: date.getUTCMilliseconds(),
  }, precision: fraction ? 'millisecond' : 'day', offset: null };
}

function textWall(value) {
  if (typeof value !== 'string') return { error: 'datetime_source_text_required' };
  const text = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.](\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(text);
  const czech = iso ? null : /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,3}))?)?)?$/.exec(text);
  const match = iso || czech;
  if (!match) return { error: 'invalid_datetime_format' };
  const parts = {
    year: Number(iso ? match[1] : match[3]), month: Number(match[2]), day: Number(iso ? match[3] : match[1]),
    hour: Number(match[4] || 0), minute: Number(match[5] || 0), second: Number(match[6] || 0),
    millisecond: Number((match[7] || '').padEnd(3, '0') || 0),
  };
  return { parts, precision: match[7] ? 'millisecond' : match[6] ? 'second' : match[4] ? 'minute' : 'day',
    offset: iso ? match[8] || null : null };
}

/** Strict parser exported for server adapters; it returns no source text. */
export function parseVistosExportDate(value, field = {}, contract = {}) {
  if (isBlank(value)) return { missing: true };
  const parsed = field.encoding === 'excel1900' || field.encoding === 'excel1904'
    ? excelWall(value, field.encoding) : textWall(value);
  if (parsed.error) return parsed;
  const { parts, precision, offset } = parsed;
  const wall = utcWall(parts);
  if (wall === null) return { error: 'invalid_calendar_datetime' };
  const day = dayString(parts);
  if (field.type === 'date') {
    if (parts.hour || parts.minute || parts.second || parts.millisecond) return { error: 'date_contains_time' };
    return { day, precision: 'day', instant: null };
  }
  if (precision === 'day') return { day, precision, instant: null, uncertain: 'datetime_precision_insufficient' };
  if (offset) {
    const sign = offset.startsWith('-') ? -1 : 1;
    const hours = offset === 'Z' ? 0 : Number(offset.slice(1, 3));
    const minutes = offset === 'Z' ? 0 : Number(offset.slice(4, 6));
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return { error: 'invalid_datetime_offset' };
    const instant = new Date(wall - sign * (hours * 60 + minutes) * 60000).toISOString();
    let localDay = day;
    if (contract.timeZoneVerified === true && contract.timeZone) {
      try { localDay = dayString(localParts(Date.parse(instant), contract.timeZone)); }
      catch { return { error: 'invalid_source_timezone' }; }
    }
    return { day: localDay, precision, instant,
      ...(precision === 'minute' ? { uncertain: 'datetime_precision_insufficient' } : {}) };
  }
  if (contract.timeZoneVerified !== true || !contract.timeZone) return { day, precision, instant: null, uncertain: 'source_timezone_unverified' };
  let resolved;
  try { resolved = resolveWallClock(parts, contract.timeZone); }
  catch { return { error: 'invalid_source_timezone' }; }
  if (resolved.error) return resolved;
  return { day, precision, instant: resolved.instant,
    ...(precision === 'minute' ? { uncertain: 'datetime_precision_insufficient' } : {}) };
}

/** Preserve exact source decimals; locale transformations require a contract. */
export function parseVistosExportDecimal(value, field = {}) {
  if (isBlank(value)) return { missing: true };
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return { error: 'decimal_requires_source_text' };
    value = String(value);
  }
  if (typeof value !== 'string') return { error: 'invalid_decimal' };
  let text = value.trim();
  if (field.decimalFormat === 'cs-CZ') {
    if (!/^[+-]?(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:,\d+)?$/.test(text)) return { error: 'invalid_decimal' };
    text = text.replace(/[ \u00a0\u202f]/g, '').replace(',', '.');
  } else if (field.decimalFormat && field.decimalFormat !== 'invariant') {
    return { error: 'unsupported_decimal_contract' };
  }
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(text) || text.length > 100) return { error: 'invalid_decimal' };
  const negative = text.startsWith('-');
  const [rawWhole, fraction = ''] = text.replace(/^[+-]/, '').split('.');
  const whole = rawWhole.replace(/^0+(?=\d)/, '');
  const canonical = `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
  if (Number.isSafeInteger(field.maxScale) && fraction.length > field.maxScale) return { error: 'decimal_scale_exceeds_contract' };
  return { canonical, scale: fraction.length };
}

function contractFields(contract, entity, collector) {
  if (!plainObject(contract) || contract.verified !== true || typeof contract.revision !== 'string'
    || !contract.revision.trim() || !Array.isArray(contract.fields)) {
    collector.add('error', 'verified_runtime_schema_required');
    return null;
  }
  if (contract.entity !== entity) {
    collector.add('error', 'source_entity_contract_mismatch');
    return null;
  }
  const fields = [], keys = new Set(), aliases = new Map(), canonical = new Map(), ambiguous = new Set(), roles = new Map();
  for (const field of contract.fields) {
    if (!plainObject(field) || typeof field.key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field.key)
      || FORBIDDEN_KEYS.has(field.key) || keys.has(field.key) || !TYPES.has(field.type)
      || !Array.isArray(field.headers) || !field.headers.length
      || (field.role && !ROLES.has(field.role))) {
      collector.add('error', 'invalid_runtime_schema_field');
      continue;
    }
    keys.add(field.key);
    if (['id', 'created', 'modified'].includes(field.role)) {
      if (roles.has(field.role)) collector.add('error', 'duplicate_runtime_schema_role');
      roles.set(field.role, field);
    }
    if ((field.role === 'id' && field.type !== 'id')
      || (field.role === 'modified' && field.type !== 'datetime')
      || (field.role === 'created' && !['datetime', 'date'].includes(field.type))
      || (field.role === 'amount' && field.type !== 'decimal')) collector.add('error', 'runtime_schema_role_type_mismatch');
    const names = new Set();
    for (const alias of field.headers) {
      const name = headerName(alias);
      if (!name || name.length > 200 || names.has(name)) collector.add('error', 'invalid_runtime_header_mapping');
      else {
        names.add(name);
        if (aliases.has(name)) ambiguous.add(name);
        else aliases.set(name, field);
        if (name === field.key) canonical.set(name, field);
      }
    }
    fields.push(field);
  }
  if (!roles.has('id')) collector.add('error', 'source_id_contract_missing');
  for (const field of fields) if (field.role === 'amount') {
    if (!field.currencyKey || !fields.some(candidate => candidate.key === field.currencyKey && candidate.type === 'currency')) {
      collector.add('error', 'financial_currency_contract_missing');
    }
  }
  return { fields, aliases, canonical, ambiguous, roles };
}

function rowCells(row, columns, collector, rowNumber) {
  if (Array.isArray(row)) {
    if (row.length > columns.length && row.slice(columns.length).some(value => !isBlank(value))) collector.add('error', 'row_has_extra_cells', { rowNumber });
    return columns.map((_, index) => row[index] ?? null);
  }
  if (!plainObject(row)) {
    collector.add('error', 'invalid_row_structure', { rowNumber });
    return null;
  }
  if (Object.keys(row).some(key => !columns.includes(key))) collector.add('error', 'row_has_unknown_fields', { rowNumber });
  return columns.map(column => own(row, column) ? row[column] : null);
}

function currencyValue(value, field) {
  if (isBlank(value)) return { missing: true };
  const key = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  const code = plainObject(field.valueMap) && own(field.valueMap, key) ? field.valueMap[key] : key;
  if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code) || !Array.isArray(field.allowedValues)
    || !field.allowedValues.includes(code)) return { error: 'currency_not_verified' };
  return { canonical: code };
}

function fieldValue(value, field, contract) {
  if (isBlank(value)) return { missing: true };
  if (field.type === 'id' || field.type === 'reference_id') {
    const id = numericId(value);
    return id ? { canonical: id } : { error: field.type === 'id' ? 'invalid_source_id' : 'reference_id_required' };
  }
  if (field.type === 'decimal') return parseVistosExportDecimal(value, field);
  if (field.type === 'integer') {
    const text = typeof value === 'string' ? value : String(value);
    return (typeof value === 'number' || typeof value === 'string') && /^-?\d+$/.test(text)
      && Number.isSafeInteger(Number(text)) ? { canonical: text } : { error: 'invalid_safe_integer' };
  }
  if (field.type === 'currency') return currencyValue(value, field);
  if (field.type === 'date' || field.type === 'datetime') return parseVistosExportDate(value, field, contract);
  if (field.type === 'boolean') {
    if (typeof value === 'boolean') return { canonical: value };
    if (value === 'True' || value === 'true') return { canonical: true };
    if (value === 'False' || value === 'false') return { canonical: false };
    return { error: 'invalid_boolean' };
  }
  if (field.type === 'ignored') return { ignored: true };
  if (typeof value !== 'string') return { error: 'text_value_required' };
  return { canonical: value, ...(field.type === 'reference_label' ? { unresolvedReference: true } : {}) };
}

function addRange(ranges, key, value) {
  if (!value.day) return;
  if (!ranges.has(key)) ranges.set(key, { min: value.day, max: value.day, days: new Set(), rows: 0, preciseInstants: 0 });
  const range = ranges.get(key);
  range.min = range.min < value.day ? range.min : value.day;
  range.max = range.max > value.day ? range.max : value.day;
  range.days.add(value.day);
  range.rows += 1;
  if (value.instant && !value.uncertain) range.preciseInstants += 1;
}

function publicRanges(ranges) {
  return Object.fromEntries([...ranges].map(([key, value]) => [key, {
    min: value.min, max: value.max, rows: value.rows, distinctDays: value.days.size,
    spanDays: Math.round((Date.parse(`${value.max}T00:00:00Z`) - Date.parse(`${value.min}T00:00:00Z`)) / DAY) + 1,
    preciseInstants: value.preciseInstants,
  }]));
}

function auditCell(value) {
  if (value === undefined) return { _type: 'undefined' };
  if (typeof value === 'number' && !Number.isFinite(value)) return { _type: 'nonfinite_number', value: String(value) };
  if (typeof value === 'bigint') return { _type: 'bigint', value: String(value) };
  if (value instanceof Date) return { _type: 'date_object', value: Number.isFinite(value.getTime()) ? value.toISOString() : 'invalid' };
  if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) return { _type: 'unsupported_cell' };
  return value;
}

async function exportAuditHash(payload, contract) {
  const chunks = [], current = [];
  for (const row of payload.rows) {
    current.push(Array.isArray(row) ? row.map(auditCell) : plainObject(row)
      ? Object.fromEntries(Object.entries(row).map(([key, value]) => [key, auditCell(value)])) : auditCell(row));
    if (current.length === 500) { chunks.push(await fingerprint(current)); current.length = 0; }
  }
  if (current.length) chunks.push(await fingerprint(current));
  const scope = plainObject(payload.scope)
    ? Object.fromEntries(Object.entries(payload.scope).map(([key, value]) => [key, auditCell(value)]))
    : auditCell(payload.scope ?? null);
  return fingerprint({ version: VERSION, entity: payload.entity, columns: payload.columns.map(auditCell),
    scope, exportedAt: auditCell(payload.exportedAt ?? null), chunks,
    schema: { revision: typeof contract?.revision === 'string' ? contract.revision : null,
      entity: typeof contract?.entity === 'string' ? contract.entity : null,
      timeZone: typeof contract?.timeZone === 'string' ? contract.timeZone : null,
      timeZoneVerified: contract?.timeZoneVerified === true } });
}

async function analyzeVistosExport(payload, contract, options = {}, records = null) {
  const limits = safeLimits(options), collector = issueCollector(limits.maxIssues);
  const entity = typeof payload?.entity === 'string' ? payload.entity : '';
  const result = {
    version: VERSION, entity, ok: false, canStage: false,
    summary: { inputRows: 0, dataRows: 0, emptyRowsSkipped: 0, footerRowsSkipped: 0,
      validRows: 0, invalidRows: 0, uniqueIdentities: 0, duplicateIdentityRows: 0,
      insertOnlyRows: 0, versionedUpsertRows: 0, referenceResolutionRows: 0,
      columnCount: 0, mappedColumnCount: 0, unmappedColumnCount: 0 },
    columns: [], unmappedColumns: [], dateRanges: {}, currencies: {},
    classification: { kind: 'unknown', completeSnapshotVerified: false, shortCreatedWindow: false },
    operationPolicy: { mode: 'blocked', previewOnly: true, productionWrite: false,
      allowInsertNew: false, allowUpdateExisting: false, requireStoredVersionComparison: true,
      missingSourceModified: 'insert_new_only', deleteAbsentRecords: false,
      advanceApiCheckpoint: false, markBootstrapComplete: false, unmappedColumns: 'preserve_source_only' },
    auditHash: null, identityHash: null,
  };
  const finish = () => ({ ...result, issues: collector.issues,
    issueCounts: { ...collector.counts, byCode: { ...collector.codes },
      truncated: collector.counts.error + collector.counts.warning > collector.issues.length } });

  if (!plainObject(payload) || !entity || !Array.isArray(payload.columns) || !Array.isArray(payload.rows)) {
    collector.add('error', 'invalid_export_structure');
    return finish();
  }
  result.summary.inputRows = payload.rows.length;
  result.summary.columnCount = payload.columns.length;
  if (payload.rows.length > limits.maxRows || payload.columns.length > limits.maxColumns) {
    collector.add('error', 'export_preview_limit_exceeded');
    return finish();
  }
  // A bounded structurally valid upload remains auditable even if its identity
  // column or mapping is rejected below. This is a decoded-input fingerprint,
  // not a claim that the original file bytes or unsupported cell objects match.
  result.auditHash = await exportAuditHash(payload, contract);
  if (payload.sheetName && payload.sheetName !== entity) collector.add('error', 'source_sheet_entity_mismatch');
  const schema = contractFields(contract, entity, collector);
  if (!schema || collector.counts.error) return finish();

  const headerSeen = new Set(), mappedKeys = new Set(), mapping = [];
  for (let index = 0; index < payload.columns.length; index += 1) {
    const column = headerName(payload.columns[index]);
    if (!column || column.length > 200) collector.add('error', 'invalid_column_header', { columnNumber: index + 1 });
    else if (headerSeen.has(column)) collector.add('error', 'duplicate_column_header', { column, columnNumber: index + 1 });
    headerSeen.add(column);
    const exactKey = schema.canonical.get(column);
    if (!exactKey && schema.ambiguous.has(column)) {
      collector.add('error', 'ambiguous_column_caption', { column, columnNumber: index + 1 });
      continue;
    }
    const field = exactKey || schema.aliases.get(column);
    if (!field) {
      result.unmappedColumns.push(column);
      if (column) collector.add('warning', 'unmapped_column', { column, columnNumber: index + 1 });
      continue;
    }
    if (mappedKeys.has(field.key)) collector.add('error', 'multiple_columns_for_api_field', { column, columnNumber: index + 1 });
    mappedKeys.add(field.key);
    mapping.push({ index, column, field });
    result.columns.push({ column, columnNumber: index + 1, apiField: field.key, type: field.type, role: field.role || null });
  }
  result.summary.mappedColumnCount = mapping.length;
  result.summary.unmappedColumnCount = result.unmappedColumns.length;
  for (const field of schema.fields) if (!mappedKeys.has(field.key) && (field.required || field.role === 'id')) {
    collector.add('error', field.role === 'id' ? 'source_id_column_missing' : 'required_column_missing', { apiField: field.key });
  }
  const modifiedField = schema.roles.get('modified');
  if (!modifiedField || !mappedKeys.has(modifiedField.key)) collector.add('warning', 'source_modified_column_missing');
  if (collector.counts.error) return finish();

  const identities = new Map(), duplicateRows = new Set(), rowStates = new Map(), ranges = new Map(), currencyCounts = new Map();
  let lastNonempty = -1;
  for (let index = payload.rows.length - 1; index >= 0; index -= 1) {
    const row = payload.rows[index];
    if (Array.isArray(row) ? row.some(value => !isBlank(value)) : plainObject(row) ? Object.values(row).some(value => !isBlank(value)) : true) {
      lastNonempty = index;
      break;
    }
  }
  for (let index = 0; index < payload.rows.length; index += 1) {
    const rowNumber = index + 2, beforeErrors = collector.counts.error;
    const cells = rowCells(payload.rows[index], payload.columns, collector, rowNumber);
    if (!cells) { result.summary.dataRows += 1; rowStates.set(rowNumber, { invalid: true }); continue; }
    if (cells.every(isBlank)) { result.summary.emptyRowsSkipped += 1; continue; }
    if (index === lastNonempty && typeof cells[0] === 'string' && FOOTER.test(cells[0].trim()) && cells.slice(1).every(isBlank)) {
      result.summary.footerRowsSkipped += 1;
      continue;
    }
    result.summary.dataRows += 1;
    for (let cellIndex = 0; cellIndex < cells.length; cellIndex += 1) {
      const value = cells[cellIndex];
      if (typeof value === 'string' && value.length > limits.maxCellChars) collector.add('error', 'cell_size_limit_exceeded', { rowNumber, column: payload.columns[cellIndex] });
      else if (!isBlank(value) && !['string', 'number', 'boolean'].includes(typeof value)) collector.add('error', 'unsupported_cell_type', { rowNumber, column: payload.columns[cellIndex] });
      else if (typeof value === 'number' && !Number.isFinite(value)) collector.add('error', 'nonfinite_cell_number', { rowNumber, column: payload.columns[cellIndex] });
    }
    const values = new Map(), sourceCells = records ? new Map() : null;
    let sourceId = null, preciseModified = false, unresolvedReference = false;
    for (const { index: cellIndex, column, field } of mapping) {
      const parsed = fieldValue(cells[cellIndex], field, contract);
      values.set(field.key, parsed);
      sourceCells?.set(field.key, cells[cellIndex]);
      if (parsed.missing) {
        if (field.required || field.role === 'id') collector.add('error', field.role === 'id' ? 'source_id_missing' : 'required_value_missing', { rowNumber, column });
        else if (field.role === 'modified') collector.add('warning', 'source_modified_missing', { rowNumber, column });
        continue;
      }
      if (parsed.error) { collector.add('error', parsed.error, { rowNumber, column }); continue; }
      if (parsed.uncertain) collector.add('warning', field.role === 'modified' ? `modified_${parsed.uncertain}` : parsed.uncertain, { rowNumber, column });
      if (field.role === 'id') sourceId = parsed.canonical;
      if (field.role === 'modified') preciseModified = Boolean(parsed.instant && !parsed.uncertain);
      if (field.role === 'modified' || field.role === 'created' || field.type === 'date' || field.type === 'datetime') addRange(ranges, field.key, parsed);
      if (field.type === 'currency') currencyCounts.set(parsed.canonical, (currencyCounts.get(parsed.canonical) || 0) + 1);
      if (parsed.unresolvedReference) {
        unresolvedReference = true;
        collector.add('warning', 'reference_label_requires_api_identity', { rowNumber, column });
      }
    }
    for (const { column, field } of mapping) if (field.role === 'amount') {
      const amount = values.get(field.key), currency = values.get(field.currencyKey);
      if (amount && !amount.missing && !amount.error && (!currency || currency.missing || currency.error)) {
        collector.add('error', 'amount_currency_missing_or_unverified', { rowNumber, column });
      }
    }
    if (sourceId) {
      if (identities.has(sourceId)) {
        const firstRowNumber = identities.get(sourceId);
        duplicateRows.add(firstRowNumber); duplicateRows.add(rowNumber);
        collector.add('error', 'duplicate_source_identity', { rowNumber, firstRowNumber });
      } else identities.set(sourceId, rowNumber);
    }
    rowStates.set(rowNumber, { invalid: collector.counts.error > beforeErrors, preciseModified, unresolvedReference });
    if (records && sourceId) {
      const fields = Object.fromEntries([...values].filter(([, value]) => !value.ignored).map(([key, value]) =>
        [key, value.missing ? null : own(value, 'canonical') ? value.canonical
          : { day: value.day ?? null, instant: value.instant ?? null, precision: value.precision ?? null,
            ...(!value.instant || value.uncertain ? { source: sourceCells.get(key) } : {}) }]));
      records.push({ rowNumber, sourceId, sourceModified: preciseModified ? values.get(modifiedField.key).instant : null,
        unresolvedReference, fields });
    }
  }
  if (!result.summary.dataRows) collector.add('error', 'export_has_no_data_rows');
  result.summary.uniqueIdentities = identities.size;
  result.summary.duplicateIdentityRows = duplicateRows.size;
  for (const [rowNumber, state] of rowStates) {
    if (state.invalid || duplicateRows.has(rowNumber)) { result.summary.invalidRows += 1; continue; }
    result.summary.validRows += 1;
    if (state.unresolvedReference) result.summary.referenceResolutionRows += 1;
    else if (state.preciseModified) result.summary.versionedUpsertRows += 1;
    else result.summary.insertOnlyRows += 1;
  }
  result.dateRanges = publicRanges(ranges);
  result.currencies = Object.fromEntries([...currencyCounts].sort(([a], [b]) => a.localeCompare(b)));
  const created = schema.roles.get('created'), createdRange = created ? result.dateRanges[created.key] : null;
  const declared = plainObject(payload.scope) ? payload.scope.kind : null;
  if (declared && !['sample', 'full', 'unknown', 'partial'].includes(declared)) collector.add('error', 'invalid_scope_declaration');
  const shortCreatedWindow = Boolean(createdRange && createdRange.rows === result.summary.dataRows && createdRange.spanDays <= 7);
  result.classification = {
    kind: declared === 'sample' ? 'declared_sample' : declared === 'partial' ? 'declared_partial'
      : declared === 'full' ? 'declared_full_unverified' : shortCreatedWindow ? 'sample_candidate' : 'unknown',
    completeSnapshotVerified: false, shortCreatedWindow,
    basis: createdRange ? { field: created.key, min: createdRange.min, max: createdRange.max, spanDays: createdRange.spanDays } : null,
  };
  if (shortCreatedWindow) collector.add('warning', 'short_created_window_completeness_unverified');
  if (declared === 'full') collector.add('warning', 'full_scope_requires_api_reconciliation');
  if (payload.exportedAt !== undefined) {
    const exported = parseVistosExportDate(payload.exportedAt, { type: 'datetime' }, contract);
    if (exported.error || exported.missing || exported.uncertain) collector.add('warning', 'export_timestamp_unverified');
  }
  result.identityHash = await fingerprint({ version: VERSION, entity, ids: [...identities.keys()].sort() });
  result.ok = collector.counts.error === 0 && result.summary.dataRows > 0;
  result.canStage = result.ok;
  const mode = !result.ok ? 'blocked' : result.summary.referenceResolutionRows ? 'reference_resolution_required'
    : result.summary.insertOnlyRows && result.summary.versionedUpsertRows ? 'mixed'
      : result.summary.versionedUpsertRows ? 'versioned_upsert' : 'insert_new_only';
  result.operationPolicy = { ...result.operationPolicy, mode,
    allowInsertNew: result.ok && result.summary.referenceResolutionRows === 0,
    allowUpdateExisting: result.ok && result.summary.insertOnlyRows === 0 && result.summary.referenceResolutionRows === 0,
    requiresReferenceResolution: result.summary.referenceResolutionRows > 0 };
  return finish();
}

export async function preflightVistosExport(payload, contract, options = {}) {
  return analyzeVistosExport(payload, contract, options);
}

/** Server-internal canonical cells for a bounded staging page. Never return this
 * result from import-preview: unlike its summary, it contains personal/financial
 * source values. Failed pages return no records, including earlier valid rows.
 * This is validation only, not company/FK authorization or a write approval. */
export async function normalizeVistosExportPage(payload, contract, options = {}) {
  const records = [];
  const preflight = await analyzeVistosExport(payload, contract, options, records);
  return { preflight, records: preflight.ok ? records : [] };
}
