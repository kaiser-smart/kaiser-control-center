import { getArchiveDatabase, getCoreDatabase, getModuleDatabase, databaseDomainForSql, CrossDatabaseQueryError } from './databases.js';
import { DATABASE_TABLE_DOMAINS } from './database-table-domains.js';
import { VISTOS_SOURCE_CHUNKS_TABLE, assertVistosSourceChunkSchema, VISTOS_PHYSICAL_BYTES, VISTOS_LOGICAL_BYTES, sourceValueBytes, hasReservedSourceFields, sourceOverflowMarker, readLargeSourceFields, hydrateVistosFieldsValue, prepareVistosSourceStorage, sourceOverflowProof } from './vistos-source-overflow.js';

export const VISTOS_ARCHIVE_TABLES = Object.freeze([
  'vistos_source_records', 'vistos_sync_checkpoints', 'vistos_sync_seen',
  'vistos_sync_entity_locks', 'vistos_evidence_events', 'job_execution_evidence',
  'vistos_tcars_trip_days', 'vistos_execution_checks', 'vistos_detail_refresh_queue'
]);
const TABLE_SET = new Set([...VISTOS_ARCHIVE_TABLES, VISTOS_SOURCE_CHUNKS_TABLE]);
const KEYS = Object.freeze({
  vistos_source_records: ['id'], vistos_sync_checkpoints: ['id'],
  vistos_sync_seen: ['checkpoint_id', 'generation', 'source_id'],
  vistos_sync_entity_locks: ['resource'], vistos_evidence_events: ['id'],
  job_execution_evidence: ['id'], vistos_tcars_trip_days: ['installation', 'vehicle_id', 'local_day'],
  vistos_execution_checks: ['job_id'], vistos_detail_refresh_queue: ['installation', 'entity', 'source_id']
});
const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const QUIET_MS = 180000;
const LEASE_MS = 90000;
const MAX_PAGE_ROWS = 1000;
const MAX_PAGE_BYTES = VISTOS_LOGICAL_BYTES;
const MAX_VALUE_BYTES = VISTOS_PHYSICAL_BYTES;
const MAX_PAGE_CHUNKS = 2;
const TARGET_MAX_BYTES = 7000000000;
const CONTROL_SCHEMA = `CREATE TABLE IF NOT EXISTS vistos_archive_migration_state (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='active'), migration_id TEXT NOT NULL UNIQUE,
  phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
  freeze_started_at TEXT NOT NULL, tables_json TEXT NOT NULL,
  verified_at TEXT, activated_at TEXT, manifest_hash TEXT, writes_started_at TEXT,
  lease_owner TEXT, lease_until TEXT, updated_at TEXT NOT NULL
)`;
const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const quote = name => { if (!/^[a-z][a-z0-9_]*$/i.test(name)) fail('vistos_archive_schema_invalid'); return `"${name}"`; };
const iso = value => { const date = new Date(value ?? Date.now()); if (!Number.isFinite(date.getTime())) fail('vistos_archive_time_invalid'); return date.toISOString(); };
const modeOf = env => {
  const mode = env?.VISTOS_STORAGE_MODE || 'shared';
  if (!['shared', 'copying', 'isolated'].includes(mode)) fail('vistos_archive_mode_invalid', 503);
  return mode;
};
function targetDatabase(env) {
  if (!env?.DB_VISTOS_ARCHIVE) fail('vistos_archive_binding_missing', 503);
  if (env.DB_VISTOS_ARCHIVE === env.DB_ARCHIVE) fail('vistos_archive_target_aliases_source', 503);
  return env.DB_VISTOS_ARCHIVE;
}
export function getVistosArchiveDatabase(env) {
  return modeOf(env) === 'isolated' ? targetDatabase(env) : getArchiveDatabase(env);
}
function tablesInSql(sql) {
  return [...String(sql).matchAll(/\b(?:FROM|JOIN|INTO|UPDATE|TABLE|REFERENCES)\s+["`[]?([a-z][a-z0-9_]*)/gi)].map(match => match[1].toLowerCase());
}
function changesData(sql) {
  const normalized = String(sql).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\r\n]*/g, ' ').trim();
  return !/^(?:SELECT|EXPLAIN)\b/i.test(normalized) || /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i.test(normalized);
}
async function controlRow(target) {
  try { return await target.prepare("SELECT * FROM vistos_archive_migration_state WHERE id='active'").first(); }
  catch (error) { if (/no such table[^\n]*vistos_archive_migration_state/i.test(String(error.message))) return null; throw error; }
}
function publicState(row) {
  if (!row) return null;
  return { migrationId: row.migration_id, phase: row.phase, revision: row.revision,
    freezeStartedAt: row.freeze_started_at, verifiedAt: row.verified_at, activatedAt: row.activated_at,
    manifestHash: row.manifest_hash, writesStartedAt: row.writes_started_at,
    leaseUntil: row.lease_until, tables: checkedTables(row) };
}
function checkedTables(row) {
  let tables; try { tables = JSON.parse(row.tables_json); } catch { fail('vistos_archive_checkpoint_invalid'); }
  if (!Array.isArray(tables) || tables.length !== VISTOS_ARCHIVE_TABLES.length) fail('vistos_archive_checkpoint_invalid');
  for (let index = 0; index < tables.length; index++) {
    const table = tables[index];
    if (!table || table.name !== VISTOS_ARCHIVE_TABLES[index] || JSON.stringify(table.keys) !== JSON.stringify(KEYS[table.name]) ||
        !Array.isArray(table.columns) || !table.columns.length || new Set(table.columns).size !== table.columns.length ||
        table.columns.some(column => typeof column !== 'string' || !/^[a-z][a-z0-9_]*$/i.test(column)) ||
        table.keys.some(key => !table.columns.includes(key)) || !['pending', 'copied', 'verified'].includes(table.phase) ||
        !Number.isSafeInteger(table.copiedRows) || table.copiedRows < 0 || !Number.isSafeInteger(table.verifiedRows) || table.verifiedRows < 0 ||
        (table.expectedRows !== null && (!Number.isSafeInteger(table.expectedRows) || table.expectedRows < 0)) ||
        !/^[a-f0-9]{64}$/.test(table.copyHash || '') || !/^[a-f0-9]{64}$/.test(table.verifyHash || '')) fail('vistos_archive_checkpoint_invalid');
    const proofKeys = ['copyOverflowRows', 'copyOverflowHash', 'verifyOverflowRows', 'verifyOverflowHash'];
    if (proofKeys.some(key => Object.hasOwn(table, key)) &&
        (table.name !== 'vistos_source_records' || !Number.isSafeInteger(table.copyOverflowRows) || table.copyOverflowRows < 0 || table.copyOverflowRows > table.copiedRows ||
         !Number.isSafeInteger(table.verifyOverflowRows) || table.verifyOverflowRows < 0 || table.verifyOverflowRows > table.verifiedRows ||
         !/^[a-f0-9]{64}$/.test(table.copyOverflowHash || '') || !/^[a-f0-9]{64}$/.test(table.verifyOverflowHash || ''))) fail('vistos_archive_checkpoint_invalid');
    for (const cursor of [table.copyCursor, table.verifyCursor]) if (cursor !== null &&
        (!Array.isArray(cursor) || cursor.length !== table.keys.length || cursor.some(value => typeof value !== 'string' && !Number.isSafeInteger(value)))) fail('vistos_archive_checkpoint_invalid');
  }
  return tables;
}
const manifestOf = tables => hash(JSON.stringify(tables.map(table => [table.name, table.columns, table.copiedRows, table.copyHash])));
async function assertVerifiedManifest(row) {
  const tables = checkedTables(row);
  if (tables.some(table => table.phase !== 'verified' || table.expectedRows !== table.copiedRows || table.copiedRows !== table.verifiedRows || table.copyHash !== table.verifyHash || (table.copyOverflowRows || 0) !== (table.verifyOverflowRows || 0) ||
      (table.copyOverflowHash || EMPTY_HASH) !== (table.verifyOverflowHash || EMPTY_HASH)) ||
      await manifestOf(tables) !== row.manifest_hash) fail('vistos_archive_verified_manifest_invalid', 503);
  return tables;
}
async function assertSharedAuthoritative(env) {
  if (!env.DB_VISTOS_ARCHIVE) return;
  const row = await controlRow(env.DB_VISTOS_ARCHIVE);
  if (row?.writes_started_at) fail('vistos_archive_rollback_requires_reconciliation', 503);
}
async function assertIsolatedReady(env, mutation = false) {
  const target = targetDatabase(env), row = await controlRow(target);
  if (!env.VISTOS_ARCHIVE_MIGRATION_ID || !row || row.migration_id !== env.VISTOS_ARCHIVE_MIGRATION_ID || row.phase !== 'ready' || !row.manifest_hash) {
    fail('vistos_archive_cutover_not_verified', 503);
  }
  await assertVerifiedManifest(row);
  if (mutation && !row.writes_started_at) {
    const result = await target.prepare(`UPDATE vistos_archive_migration_state SET writes_started_at=?,updated_at=?
      WHERE id='active' AND migration_id=? AND phase='ready' AND manifest_hash=?`)
      .bind(iso(), iso(), row.migration_id, row.manifest_hash).run();
    if (!result.meta?.changes) fail('vistos_archive_cutover_changed', 503);
  }
}

// Route only the fixed Vistos tables. Other ARCHIVE data keeps its existing
// physical database, even when queried by the same module. Batch identity is
// physical, so a Vistos/GPS batch cannot accidentally cross D1 databases.
function vistosSourceProjectionError() {
  fail('vistos_source_overflow_projection_unsupported', 503);
}

function vistosSourceSqlTokens(sql) {
  const tokens = [];
  let i = 0, depth = 0;
  while (i < sql.length) {
    const start = i, char = sql[i];
    if (/\s/.test(char)) { i++; continue; }
    if (sql.startsWith('--', i)) { i = sql.indexOf('\n', i + 2); if (i < 0) break; continue; }
    if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) vistosSourceProjectionError();
      i = end + 2; continue;
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      const endChar = char === '[' ? ']' : char;
      let value = '', closed = false;
      i++;
      while (i < sql.length) {
        if (sql[i] === endChar) {
          if (char !== '[' && sql[i + 1] === endChar) { value += endChar; i += 2; continue; }
          i++; closed = true; break;
        }
        value += sql[i++];
      }
      if (!closed) vistosSourceProjectionError();
      tokens.push({ kind: char === "'" ? 'string' : 'identifier', quoted: char !== "'", value, start, end: i, depth });
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      i++;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i++;
      tokens.push({ kind: 'identifier', value: sql.slice(start, i), start, end: i, depth }); continue;
    }
    if (/[0-9]/.test(char)) {
      i++;
      while (i < sql.length && /[0-9.eE]/.test(sql[i])) i++;
      tokens.push({ kind: 'number', value: sql.slice(start, i), start, end: i, depth }); continue;
    }
    if (/[?:@$]/.test(char)) {
      i++;
      while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) i++;
      tokens.push({ kind: 'parameter', value: sql.slice(start, i), start, end: i, depth }); continue;
    }
    if (char === ')') { depth--; if (depth < 0) vistosSourceProjectionError(); }
    tokens.push({ kind: 'symbol', value: char, start, end: ++i, depth });
    if (char === '(') depth++;
  }
  if (depth !== 0) vistosSourceProjectionError();
  return tokens;
}

function vistosSourceReadProjection(sql) {
  const tokens = vistosSourceSqlTokens(sql);
  const is = (token, value) => token?.kind === 'identifier' && token.value.toLowerCase() === value && (value === 'fields_json' || !token.quoted);
  const sourceName = 'vistos_source_records';
  const tableAt = start => {
    let end = start;
    if (tokens[end]?.kind !== 'identifier') return null;
    const names = [tokens[end++].value];
    while (tokens[end]?.value === '.' && tokens[end + 1]?.kind === 'identifier') {
      names.push(tokens[end + 1].value); end += 2;
    }
    return { name: names.at(-1), end };
  };
  const references = tokens.flatMap((token, index) => {
    if (!is(token, 'from') && !is(token, 'join')) return [];
    const table = tableAt(index + 1);
    return table?.name.toLowerCase() === sourceName ? [{ index, ...table }] : [];
  });
  const mutationReferences = tokens.some((token, index) => {
    if (!is(token, 'into') && !is(token, 'update')) return false;
    return tableAt(index + 1)?.name.toLowerCase() === sourceName;
  });
  if ((!references.length && !mutationReferences) || is(tokens[0], 'explain')) return null;
  if (!is(tokens[0], 'select')) {
    if (is(tokens[0], 'with')) vistosSourceProjectionError();
    const returning = tokens.findIndex(token => token.depth === 0 && is(token, 'returning'));
    if (returning >= 0 && tokens.slice(returning + 1).some(token => is(token, 'fields_json') || token.value === '*')) vistosSourceProjectionError();
    return null;
  }
  const from = tokens.findIndex(token => token.depth === 0 && is(token, 'from'));
  if (from < 0) {
    if (tokens.some(token => is(token, 'fields_json'))) vistosSourceProjectionError();
    return null;
  }
  if (tokens.slice(from + 1).some(token => is(token, 'fields_json'))) vistosSourceProjectionError();
  let projections = tokens.slice(1, from);
  const distinct = is(projections[0], 'distinct');
  if (distinct || is(projections[0], 'all')) projections = projections.slice(1);
  const parts = [[]];
  for (const token of projections) {
    if (token.value === ',' && token.depth === 0) parts.push([]);
    else parts.at(-1).push(token);
  }
  const parsed = parts.map(part => {
    let end = part.length, alias = null;
    if (end >= 3 && is(part[end - 2], 'as') && part[end - 1].kind === 'identifier') {
      alias = part[end - 1].value; end -= 2;
    } else if (end >= 2 && part[end - 1].kind === 'identifier' && part[end - 2].value !== '.') {
      alias = part[end - 1].value; end--;
    }
    const value = part.slice(0, end);
    if (!alias && value.length === 1 && value[0].value === '*') return { star: true, qualifier: null };
    if (!alias && value.length === 3 && value[0].kind === 'identifier' && value[1].value === '.' && value[2].value === '*') return { star: true, qualifier: value[0].value };
    if (value.length === 1 && value[0].kind === 'identifier') return { column: value[0].value, name: alias || value[0].value, qualifier: null };
    if (value.length === 3 && value[0].kind === 'identifier' && value[1].value === '.' && value[2].kind === 'identifier') return { column: value[2].value, name: alias || value[2].value, qualifier: value[0].value };
    return { unsupported: true, fieldReference: part.some(token => is(token, 'fields_json')) };
  });
  if (parsed.some(item => item.fieldReference)) vistosSourceProjectionError();
  const fieldOutputs = parsed.filter(item => item.star || item.column?.toLowerCase() === 'fields_json');
  if (!fieldOutputs.length) return null;
  const baseTable = tableAt(from + 1);
  if (baseTable?.name.toLowerCase() !== sourceName || references.length !== 1) vistosSourceProjectionError();
  let afterTable = baseTable.end, qualifier = baseTable.name;
  const reserved = new Set(['where','join','left','right','inner','outer','cross','full','natural','on','using','group','having','order','limit','offset','window','union','intersect','except','indexed','not']);
  if (is(tokens[afterTable], 'as')) {
    if (tokens[afterTable + 1]?.kind !== 'identifier') vistosSourceProjectionError();
    qualifier = tokens[afterTable + 1].value; afterTable += 2;
  } else if (tokens[afterTable]?.kind === 'identifier' && !reserved.has(tokens[afterTable].value.toLowerCase())) {
    qualifier = tokens[afterTable++].value;
  }
  if (distinct || parsed.some(item => item.unsupported) || tokens.some(token => token.depth === 0 && ['group','having','window','union','intersect','except'].some(word => is(token, word)))) vistosSourceProjectionError();
  const terminators = tokens.filter(token => token.value === ';');
  if (terminators.length && (terminators.length !== 1 || tokens.at(-1) !== terminators[0])) vistosSourceProjectionError();
  if (parsed.some(item => item.star) && parsed.length !== 1) vistosSourceProjectionError();
  const fromEnd = tokens.findIndex((token, index) => index >= afterTable && token.depth === 0 &&
    ['where','group','having','order','limit','offset','window','union','intersect','except'].some(word => is(token, word)));
  const fromTail = tokens.slice(afterTable, fromEnd < 0 ? tokens.length : fromEnd);
  const hasJoin = fromTail.some(token => token.depth === 0 && (is(token, 'join') || token.value === ','));
  for (const output of fieldOutputs) {
    if (output.qualifier && output.qualifier.toLowerCase() !== qualifier.toLowerCase()) vistosSourceProjectionError();
    if (!output.qualifier && hasJoin) vistosSourceProjectionError();
  }
  const names = parsed.filter(item => !item.star).map(item => item.name.toLowerCase());
  if (new Set(names).size !== names.length) vistosSourceProjectionError();
  const fields = fieldOutputs.map(item => item.star ? 'fields_json' : item.name);
  const fieldNames = new Set(fields.map(name => name.toLowerCase()));
  // JSON predicates and sorting would otherwise inspect the physical reference.
  for (let index = afterTable; index < tokens.length; index++) {
    const token = tokens[index];
    if (is(token, 'fields_json')) vistosSourceProjectionError();
    if (token.kind === 'identifier' && fieldNames.has(token.value.toLowerCase()) && tokens[index - 1]?.value !== '.' && tokens[index + 1]?.value !== '.') vistosSourceProjectionError();
  }
  const order = tokens.findIndex((token, index) => token.depth === 0 && is(token, 'order') && is(tokens[index + 1], 'by'));
  if (order >= 0) {
    let first = true;
    for (let index = order + 2; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.depth !== 0) continue;
      if (['limit','offset'].some(word => is(token, word))) break;
      if (token.value === ',') { first = true; continue; }
      if (first && (token.kind === 'number' || ((token.value === '+' || token.value === '-') && tokens[index + 1]?.kind === 'number'))) vistosSourceProjectionError();
      first = false;
    }
  }
  const used = new Set(tokens.filter(token => token.kind === 'identifier').map(token => token.value.toLowerCase()));
  const hidden = label => {
    let index = 0, name;
    do { name = `__vistos_overflow_${label}_${index++}`; } while (used.has(name));
    used.add(name); return name;
  };
  const id = hidden('id'), installation = hidden('installation');
  const identifier = value => `"${value.replaceAll('"', '""')}"`;
  const injection = `, ${identifier(qualifier)}."id" AS "${id}", ${identifier(qualifier)}."installation" AS "${installation}" `;
  return { sql: sql.slice(0, tokens[from].start) + injection + sql.slice(tokens[from].start), fields, id, installation };
}

function vistosSourceUtf8Bytes(value, maximum) {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
    else bytes += 3;
    if (bytes > maximum) return maximum + 1;
  }
  return bytes;
}

function vistosSourceOrdinaryReadBytes(value, maximum, depth = 0) {
  if (maximum < 0 || depth > 16) return Math.max(0, maximum) + 1;
  if (value === null) return 4;
  if (value === undefined) return 0;
  if (typeof value === 'string') return 2 + vistosSourceUtf8Bytes(value, Math.max(0, maximum - 2));
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value).length;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return Math.min(value.byteLength, maximum + 1);
  let bytes = 2;
  if (Array.isArray(value)) {
    for (const item of value) {
      bytes += 1 + vistosSourceOrdinaryReadBytes(item, Math.max(0, maximum - bytes - 1), depth + 1);
      if (bytes > maximum) return maximum + 1;
    }
    return bytes;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      bytes += 4 + vistosSourceUtf8Bytes(key, Math.max(0, maximum - bytes - 4));
      bytes += vistosSourceOrdinaryReadBytes(value[key], Math.max(0, maximum - bytes), depth + 1);
      if (bytes > maximum) return maximum + 1;
    }
    return bytes;
  }
  return maximum + 1;
}

function vistosSourceReadFields(row, {projection, columns}) {
  if (!projection || row === null || row === undefined) return null;
  if (columns) {
    if (!Array.isArray(row) || row.length !== columns.length) vistosSourceProjectionError();
    const id = columns.indexOf(projection.id), installation = columns.indexOf(projection.installation);
    if (id < 0 || installation < 0) vistosSourceProjectionError();
    const fields = projection.fields.map(field => {
      const indexes = columns.flatMap((column, index) => column.toLowerCase() === field.toLowerCase() ? [index] : []);
      if (indexes.length !== 1) vistosSourceProjectionError();
      return indexes[0];
    });
    return {identity:{id:row[id], installation:row[installation]}, fields, hidden:new Set([id, installation])};
  }
  if (!row || typeof row !== 'object' || Array.isArray(row) ||
    !Object.hasOwn(row, projection.id) || !Object.hasOwn(row, projection.installation)) vistosSourceProjectionError();
  const keys = Object.keys(row);
  const fields = projection.fields.map(field => {
    const matches = keys.filter(key => key.toLowerCase() === field.toLowerCase());
    if (matches.length !== 1) vistosSourceProjectionError();
    return matches[0];
  });
  return {identity:{id:row[projection.id], installation:row[projection.installation]}, fields, hidden:new Set([projection.id, projection.installation])};
}

function preflightVistosSourceReads(reads) {
  // Normal-only operations retain their existing behavior. Discover a marker
  // before spending time counting ordinary results; no chunk is read here.
  let hasOverflow = false;
  findOverflow: for (const read of reads) {
    if (!read.projection) continue;
    for (const row of read.rows) {
      const info = vistosSourceReadFields(row, read);
      for (const field of info?.fields || []) {
        if (sourceOverflowMarker(row[field])) { hasOverflow = true; break findOverflow; }
      }
    }
  }
  if (!hasOverflow) return;
  let remaining = VISTOS_LOGICAL_BYTES;
  const charge = bytes => {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > remaining) fail('vistos_source_overflow_read_budget_exceeded', 503);
    remaining -= bytes;
  };
  // This pass covers every result before hydration begins, including ordinary
  // SELECT results in the same batch and repeated projections of one marker.
  for (const read of reads) {
    charge(2);
    if (read.columns && read.columnNames) {
      const hidden = new Set([read.projection?.id, read.projection?.installation]);
      for (const column of read.columns) if (!hidden.has(column)) charge(1 + vistosSourceOrdinaryReadBytes(column, remaining));
    }
    for (const row of read.rows) {
      charge(3);
      const info = vistosSourceReadFields(row, read), replacements = new Map();
      for (const field of info?.fields || []) {
        const marker = sourceOverflowMarker(row[field]);
        if (!marker) continue;
        if (marker.recordId !== info.identity.id || marker.installation !== info.identity.installation) fail('vistos_source_overflow_invalid', 409);
        replacements.set(field, marker.byteLength + 2);
      }
      if (row === null || row === undefined || typeof row !== 'object') {
        charge(vistosSourceOrdinaryReadBytes(row, remaining)); continue;
      }
      const fields = read.columns ? row.keys() : Object.keys(row);
      for (const field of fields) {
        if (info?.hidden.has(field)) continue;
        charge(1);
        if (!read.columns) charge(3 + vistosSourceUtf8Bytes(field, remaining));
        charge(replacements.has(field) ? replacements.get(field) : vistosSourceOrdinaryReadBytes(row[field], remaining));
      }
    }
  }
}

async function hydrateVistosSourceResultRow(database, row, projection) {
  if (row === null || row === undefined) return row;
  if (!row || typeof row !== 'object' || Array.isArray(row)) vistosSourceProjectionError();
  const result = { ...row };
  if (!Object.hasOwn(result, projection.id) || !Object.hasOwn(result, projection.installation)) vistosSourceProjectionError();
  const identity = { id: result[projection.id], installation: result[projection.installation] };
  const keys = Object.keys(result);
  for (const field of projection.fields) {
    const matches = keys.filter(key => key.toLowerCase() === field.toLowerCase());
    if (matches.length !== 1) vistosSourceProjectionError();
    const key = matches[0];
    result[key] = await hydrateVistosFieldsValue(database, result[key], identity);
  }
  delete result[projection.id]; delete result[projection.installation];
  return result;
}

async function hydrateVistosSourceResult(database, result, projection, preflighted = false) {
  if (!projection || !Array.isArray(result?.results)) return result;
  if (!preflighted) preflightVistosSourceReads([{rows:result.results, projection}]);
  const results = [];
  for (const row of result.results) results.push(await hydrateVistosSourceResultRow(database, row, projection));
  return { ...result, results };
}

async function hydrateVistosSourceRaw(database, result, projection, options) {
  if (!Array.isArray(result)) vistosSourceProjectionError();
  if (!result.length) return result;
  const [columns, ...rows] = result;
  if (!Array.isArray(columns) || columns.some(column => typeof column !== 'string')) vistosSourceProjectionError();
  const id = columns.indexOf(projection.id), installation = columns.indexOf(projection.installation);
  if (id < 0 || installation < 0) vistosSourceProjectionError();
  const fields = projection.fields.map(field => {
    const indexes = columns.flatMap((column, index) => column.toLowerCase() === field.toLowerCase() ? [index] : []);
    if (indexes.length !== 1) vistosSourceProjectionError();
    return indexes[0];
  });
  preflightVistosSourceReads([{rows, columns, projection, columnNames:Boolean(options?.columnNames)}]);
  const clean = row => row.filter((_, index) => index !== id && index !== installation);
  const hydrated = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== columns.length) vistosSourceProjectionError();
    const copy = [...row], identity = { id: row[id], installation: row[installation] };
    for (const field of fields) copy[field] = await hydrateVistosFieldsValue(database, copy[field], identity);
    hydrated.push(clean(copy));
  }
  return options?.columnNames ? [clean(columns), ...hydrated] : hydrated;
}

export function createVistosIntegrationDatabase(env) {
  const mode = modeOf(env), moduleOptions = { moduleName: 'vistos-jobs-payments', allowedDomains: ['core', 'archive', 'audit'], defaultDomain: 'archive' };
  let shared, isolated, sharedAuthority, isolatedReadReady, isolatedWriteReady;
  const sharedDb = () => shared ||= getModuleDatabase(env, moduleOptions);
  const isolatedDb = () => isolated ||= getModuleDatabase({ ...env, DB_ARCHIVE: targetDatabase(env) }, moduleOptions);
  function prepare(sql) {
    const tables = tablesInSql(sql), vistos = tables.some(table => TABLE_SET.has(table));
    const auxiliary = tables.includes(VISTOS_SOURCE_CHUNKS_TABLE);
    if (mode === 'isolated' && vistos && tables.some(table => DATABASE_TABLE_DOMAINS[table] === 'archive' && !TABLE_SET.has(table))) {
      throw new CrossDatabaseQueryError('vistos-jobs-payments', ['archive', 'vistos-archive'], sql);
    }
    const domain = databaseDomainForSql(sql, moduleOptions), target = mode === 'isolated' && vistos;
    const base = target ? isolatedDb() : sharedDb();
    const mutation = changesData(sql), identity = target ? 'vistos-archive' : domain;
    const projection = target && tables.includes('vistos_source_records') ? vistosSourceReadProjection(sql) : null;
    const check = async () => {
      if (!vistos) return;
      if (mode === 'copying' && mutation) fail('vistos_archive_source_frozen', 503);
      if (auxiliary && mode !== 'isolated') fail('vistos_source_overflow_requires_isolated', 503);
      if (target) {
        if (mutation) await (isolatedWriteReady ||= assertIsolatedReady(env, true));
        else await (isolatedReadReady ||= assertIsolatedReady(env));
      } else await (sharedAuthority ||= assertSharedAuthoritative(env));
    };
    const hydrate = (result, preflighted = false) => projection ? hydrateVistosSourceResult(targetDatabase(env), result, projection, preflighted) : result;
    const wrap = statement => ({
      _vistosStatement: true, _base: base, _statement: statement, _identity: identity, _check: check, _hydrate: hydrate, _projection: projection,
      _checkKey: vistos ? `${identity}:${mutation}:${auxiliary ? 'chunks' : 'rows'}` : '',
      bind(...values) { return wrap(statement.bind(...values)); },
      async first(column) {
        await check();
        if (!projection) return statement.first(column);
        const physical = await statement.first();
        preflightVistosSourceReads([{rows:physical == null ? [] : [physical], projection}]);
        const row = await hydrateVistosSourceResultRow(targetDatabase(env), physical, projection);
        if (column === undefined || row === null) return row;
        if (!Object.hasOwn(row, column)) throw new Error('D1_COLUMN_NOTFOUND: Column not found');
        return row[column];
      },
      async all() { await check(); return hydrate(await statement.all()); },
      async run() { await check(); return hydrate(await statement.run()); },
      async raw(options) {
        await check();
        if (!projection) return statement.raw(options);
        return hydrateVistosSourceRaw(targetDatabase(env), await statement.raw({ ...options, columnNames: true }), projection, options);
      }
    });
    return wrap(base.prepare(projection?.sql || sql));
  }
  return { prepare, supportsVistosSourceOverflow: mode === 'isolated',
    ...(mode === 'isolated' ? { async assertVistosSourceChunkSchema() {
      await (isolatedReadReady ||= assertIsolatedReady(env));
      return assertVistosSourceChunkSchema(targetDatabase(env));
    } } : {}),
    async batch(statements) {
      const identities = [...new Set(statements.map(statement => statement?._identity))];
      if (!statements.length || identities.length !== 1 || statements.some(statement => !statement?._vistosStatement || statement._base !== statements[0]._base)) {
        throw new CrossDatabaseQueryError('vistos-jobs-payments', identities, 'D1 batch');
      }
      for (const statement of new Map(statements.filter(statement => statement._checkKey).map(statement => [statement._checkKey, statement])).values()) await statement._check();
      const results = await statements[0]._base.batch(statements.map(statement => statement._statement));
      preflightVistosSourceReads(results.map((result, index) => ({rows:Array.isArray(result?.results) ? result.results : [], projection:statements[index]._projection})));
      const hydrated = [];
      for (let index = 0; index < results.length; index++) hydrated.push(await statements[index]._hydrate(results[index], true));
      return hydrated;
    },
    async exec(sql) { const statement = prepare(sql); await statement._check(); return statement._base.exec(sql); }
  };
}


async function assertFrozen(env, now) {
  if (modeOf(env) !== 'copying') fail('vistos_archive_copy_mode_required');
  for (const flag of ['VISTOS_JOBS_RUNNER_ENABLED', 'VISTOS_PAYMENT_WRITE_ENABLED', 'VISTOS_JOB_EXECUTION_ENABLED']) {
    if (String(env[flag]) !== 'false') fail('vistos_archive_writers_not_paused');
  }
  const target = targetDatabase(env);
  const [rule, active, row] = await Promise.all([
    getCoreDatabase(env).prepare("SELECT status FROM module_rules WHERE id='jobs-vistos-read'").first(),
    getArchiveDatabase(env).prepare('SELECT resource FROM vistos_sync_entity_locks WHERE expires_at>? LIMIT 1').bind(now).first(),
    controlRow(target)
  ]);
  if (rule?.status !== 'inactive') fail('vistos_archive_jobs_rule_not_paused');
  if (active) fail('vistos_archive_source_lease_active');
  if (row?.writes_started_at) fail('vistos_archive_rollback_requires_reconciliation', 503);
  return row;
}
async function schemaColumns(database, table) {
  const { results = [] } = await database.prepare(`PRAGMA table_info(${quote(table)})`).all();
  if (!results.length) fail('vistos_archive_schema_missing', 503);
  return results.map(row => ({ name: row.name, type: row.type, notnull: row.notnull, pk: row.pk }));
}
async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
const canonicalRow = (row, columns) => JSON.stringify(columns.map(column => {
  const value = row[column];
  if (value !== null && typeof value !== 'string' && typeof value !== 'number') fail('vistos_archive_value_unsupported');
  if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    fail('vistos_archive_integer_unsafe');
  }
  return value;
}));
async function rowCount(database, table) {
  return Number((await database.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)}`).first()).count);
}
async function capacityPreflight(target, reserve) {
  const probe = await target.prepare('SELECT 1 AS capacity_probe').all(), size = Number(probe.meta?.size_after);
  if (!Number.isSafeInteger(size) || size <= 0) fail('vistos_archive_capacity_measurement_unavailable', 503);
  if (size + Math.max(1000000, reserve) >= TARGET_MAX_BYTES) fail('vistos_archive_target_capacity_exceeded', 503);
}
export async function getVistosArchiveMigrationStatus(env) {
  return publicState(await controlRow(targetDatabase(env)));
}
export async function beginVistosArchiveMigration(env, { migrationId, now: providedNow } = {}) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{7,127}$/.test(migrationId || '')) fail('vistos_archive_migration_id_invalid', 400);
  const now = iso(providedNow);
  const target = targetDatabase(env);
  const existing = await assertFrozen(env, now);
  const source = getArchiveDatabase(env);
  if (existing) {
    if (existing.migration_id !== migrationId) fail('vistos_archive_migration_exists');
    return publicState(existing);
  }
  const tables = [];
  for (const name of VISTOS_ARCHIVE_TABLES) {
    const [sourceColumns, targetColumns] = await Promise.all([schemaColumns(source, name), schemaColumns(target, name)]);
    if (JSON.stringify(sourceColumns) !== JSON.stringify(targetColumns)) fail('vistos_archive_schema_mismatch');
    if (await rowCount(target, name)) fail('vistos_archive_target_not_empty');
    tables.push({ name, columns: sourceColumns.map(column => column.name), keys: KEYS[name], phase: 'pending',
      expectedRows: null, copiedRows: 0, verifiedRows: 0, copyCursor: null, verifyCursor: null,
      copyHash: EMPTY_HASH, verifyHash: EMPTY_HASH });
  }
  const chunkTable = await target.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(VISTOS_SOURCE_CHUNKS_TABLE).first();
  if (chunkTable && await rowCount(target, VISTOS_SOURCE_CHUNKS_TABLE)) fail('vistos_archive_target_not_empty');
  await capacityPreflight(target, 1000000);
  await target.prepare(CONTROL_SCHEMA).run();
  await target.prepare(`INSERT INTO vistos_archive_migration_state
    (id,migration_id,phase,revision,freeze_started_at,tables_json,updated_at)
    VALUES('active',?,'copying',0,?,?,?) ON CONFLICT(id) DO NOTHING`).bind(migrationId, now, JSON.stringify(tables), now).run();
  const created = await controlRow(target);
  if (created.migration_id !== migrationId) fail('vistos_archive_migration_exists');
  return publicState(created);
}
function keyWhere(keys, cursor) {
  return cursor ? { sql: `WHERE (${keys.map(quote).join(',')})>(${keys.map(() => '?').join(',')})`, values: cursor } : { sql: '', values: [] };
}
async function sourcePage(source, table, cursor, limit, {target = false} = {}) {
  const where = keyWhere(table.keys, cursor), order = table.keys.map(quote).join(',');
  const bytes = table.columns.map(column => 'COALESCE(LENGTH(CAST(' + quote(column) + ' AS BLOB)),0)').join('+');
  const unsafeInteger = column => "(TYPEOF(" + quote(column) + ")='integer' AND (" + quote(column) + ">9007199254740991 OR " + quote(column) + "< -9007199254740991))";
  const keys = table.keys.map(key => 'CASE WHEN ' + unsafeInteger(key) + ' THEN NULL ELSE ' + quote(key) + ' END AS ' + quote(key)).join(',');
  const unsafe = table.columns.map(unsafeInteger).join(' OR ');
  const sourceOrder = table.keys.map(key => quote(table.name) + '.' + quote(key)).join(',');
  const sourceRecords = table.name === 'vistos_source_records';
  const fieldsBytes = sourceRecords ? 'LENGTH(CAST(fields_json AS BLOB))' : '0';
  const fieldsType = sourceRecords ? 'TYPEOF(fields_json)' : "'null'";
  // This flag is only interpreted on the trusted target. Original marker-looking
  // source JSON remains ordinary bytes and is escaped by the storage writer.
  const markerFlag = target && sourceRecords ? "CASE WHEN substr(fields_json,1,19)='{\"$vistosFields\":2,' THEN 1 ELSE 0 END" : '0';
  const {results:candidates = []} = await source.prepare(
    'SELECT ' + keys + ',' + bytes + ' AS _migration_bytes,(' + unsafe + ') AS _migration_unsafe_integer,' +
    fieldsBytes + ' AS _migration_fields_bytes,' + fieldsType + ' AS _migration_fields_type,' + markerFlag + ' AS _migration_overflow FROM ' + quote(table.name) +
    ' ' + where.sql + ' ORDER BY ' + sourceOrder + ' LIMIT ?'
  ).bind(...where.values, limit).all();
  let count = 0, byteCount = 0, largeFields = false;
  for (const row of candidates) {
    if (row._migration_unsafe_integer) fail('vistos_archive_integer_unsafe');
    const rowBytes = Number(row._migration_bytes), fieldBytes = Number(row._migration_fields_bytes);
    if (!Number.isSafeInteger(rowBytes) || rowBytes < 0) fail('vistos_archive_row_too_large');
    if (rowBytes > MAX_VALUE_BYTES) {
      // Only fields_json has a supported lossless physical representation.
      if (sourceRecords && row._migration_fields_type !== 'text') fail('vistos_archive_value_unsupported');
      if (target || !sourceRecords || !Number.isSafeInteger(fieldBytes) || fieldBytes < 1 ||
          rowBytes > MAX_PAGE_BYTES || rowBytes-fieldBytes > MAX_VALUE_BYTES) fail('vistos_archive_row_too_large');
      if (count) break;
      count = 1; largeFields = true; break;
    }
    if (row._migration_overflow) { if (!count) count = 1; break; }
    if (count && byteCount+rowBytes > MAX_PAGE_BYTES) break;
    byteCount += rowBytes; count++;
  }
  if (!count) return {rows:[], serializedRows:[], payloads:[], byteCount:0, direct:false, overflowMarkers:[]};
  const columns = table.columns.map(column => largeFields && column === 'fields_json' ? 'NULL AS fields_json' : quote(column)).join(',');
  const {results:rows = []} = await source.prepare(
    'SELECT ' + columns + ' FROM ' + quote(table.name) + ' ' + where.sql + ' ORDER BY ' + order + ' LIMIT ?'
  ).bind(...where.values, count).all();
  if (rows.length !== count || rows.some((row, index) => table.keys.some(key => row[key] == null || row[key] !== candidates[index][key]))) fail('vistos_archive_source_changed');
  if (largeFields) rows[0].fields_json = await readLargeSourceFields(source, {
    id:rows[0].id, installation:rows[0].installation, byteLength:Number(candidates[0]._migration_fields_bytes)
  });
  const serializedRows = [], payloads = [], overflowMarkers = [], encoder = new TextEncoder();
  let chunk = [], chunkBytes = 2;
  byteCount = 0;
  for (const record of rows) {
    const marker = target && sourceRecords ? sourceOverflowMarker(record.fields_json) : null;
    if (marker) record.fields_json = await hydrateVistosFieldsValue(source, record.fields_json, {id:record.id, installation:record.installation});
    const serialized = canonicalRow(record, table.columns), rowBytes = encoder.encode(serialized).byteLength;
    if (rowBytes+2 > MAX_PAGE_BYTES) fail('vistos_archive_row_too_large');
    const direct = largeFields || Boolean(marker) || rowBytes+2 > MAX_VALUE_BYTES || (sourceRecords && hasReservedSourceFields(record.fields_json));
    if (direct) {
      if (serializedRows.length) break;
      return {rows:[record], serializedRows:[serialized], payloads:[], byteCount:rowBytes+2, direct:true, overflowMarkers:[marker]};
    }
    if (chunkBytes+rowBytes+(chunk.length?1:0) > MAX_VALUE_BYTES) {
      payloads.push('[' + chunk.join(',') + ']'); byteCount += chunkBytes;
      chunk = []; chunkBytes = 2;
      if (payloads.length === MAX_PAGE_CHUNKS) break;
    }
    const addition = rowBytes+(chunk.length?1:0);
    if (byteCount+chunkBytes+addition > MAX_PAGE_BYTES) break;
    chunk.push(serialized); serializedRows.push(serialized); overflowMarkers.push(null); chunkBytes += addition;
  }
  if (chunk.length) { payloads.push('[' + chunk.join(',') + ']'); byteCount += chunkBytes; }
  return {rows:rows.slice(0,serializedRows.length), serializedRows, payloads, byteCount, direct:false, overflowMarkers};
}

async function addOverflowProof(table, kind, marker) {
  if (!marker) return;
  table.copyOverflowRows ??= 0; table.copyOverflowHash ??= EMPTY_HASH;
  table.verifyOverflowRows ??= 0; table.verifyOverflowHash ??= EMPTY_HASH;
  table[kind + 'OverflowRows']++;
  table[kind + 'OverflowHash'] = await hash(table[kind + 'OverflowHash'] + '\n' + sourceOverflowProof(marker));
}
async function assertOverflowCutoverProof(target, table) {
  const expectedRows = table.copyOverflowRows || 0, expectedHash = table.copyOverflowHash || EMPTY_HASH;
  const exists = await target.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(VISTOS_SOURCE_CHUNKS_TABLE).first();
  if (!exists) { if (expectedRows) fail('vistos_source_overflow_invalid'); return; }
  let cursor = null, rows = 0, totalBytes = 0, proof = EMPTY_HASH;
  const started = Date.now();
  // Full content is rechecked, including an entirely removed reference. Separate
  // count/hash pins remain outside the unchanged nine-table logical manifest.
  for (;;) {
    const where = cursor ? 'WHERE (record_id,fields_sha256)>(?,?)' : '';
    const {results = []} = await target.prepare(
      'SELECT record_id,fields_sha256,SUM(length(payload)) AS byte_count FROM ' + VISTOS_SOURCE_CHUNKS_TABLE +
      ' ' + where + ' GROUP BY record_id,fields_sha256 ORDER BY record_id,fields_sha256 LIMIT 25'
    ).bind(...(cursor || [])).all();
    if (!results.length) break;
    for (const reference of results) {
      rows++; totalBytes += Number(reference.byte_count);
      if (rows > 100 || totalBytes > 100000000 || Date.now()-started > 15000) fail('vistos_archive_overflow_proof_budget_exceeded');
      const record = await target.prepare('SELECT id,installation,fields_json FROM vistos_source_records WHERE id=?').bind(reference.record_id).first();
      const marker = record && sourceOverflowMarker(record.fields_json);
      if (!marker || marker.sha256 !== reference.fields_sha256 || marker.byteLength !== reference.byte_count) fail('vistos_source_overflow_invalid');
      await hydrateVistosFieldsValue(target, record.fields_json, {id:record.id, installation:record.installation});
      if (Date.now()-started > 15000) fail('vistos_archive_overflow_proof_budget_exceeded');
      proof = await hash(proof + '\n' + sourceOverflowProof(marker));
      cursor = [reference.record_id,reference.fields_sha256];
    }
  }
  if (rows !== expectedRows || proof !== expectedHash) fail('vistos_archive_overflow_proof_mismatch');
}

function validateRevision(row, migrationId, expectedRevision) {
  if (!row || row.migration_id !== migrationId) fail('vistos_archive_migration_not_found', 404);
  if (!Number.isSafeInteger(expectedRevision) || row.revision !== expectedRevision) fail('vistos_archive_revision_conflict');
}
async function claim(target, row, owner, now) {
  const lease = new Date(Date.parse(now) + LEASE_MS).toISOString();
  const result = await target.prepare(`UPDATE vistos_archive_migration_state SET lease_owner=?,lease_until=?
    WHERE id='active' AND migration_id=? AND revision=? AND (lease_owner IS NULL OR lease_until<?)`)
    .bind(owner, lease, row.migration_id, row.revision, now).run();
  if (!result.meta?.changes) fail('vistos_archive_migration_busy');
}
const leaseGuard = `EXISTS(SELECT 1 FROM vistos_archive_migration_state WHERE id='active' AND migration_id=? AND revision=? AND lease_owner=?)`;
async function persistPage(target, row, tables, phase, owner, now, writes = []) {
  const verifiedAt = phase === 'verified' ? now : row.verified_at;
  const manifest = phase === 'verified' ? await manifestOf(tables) : row.manifest_hash;
  const nextRow = { ...row, tables_json: JSON.stringify(tables), phase, revision: row.revision + 1,
    verified_at: verifiedAt || null, manifest_hash: manifest || null, updated_at: now,
    lease_owner: null, lease_until: null };
  writes.push(target.prepare(`UPDATE vistos_archive_migration_state SET tables_json=?,phase=?,revision=revision+1,verified_at=?,manifest_hash=?,updated_at=?,lease_owner=NULL,lease_until=NULL
    WHERE id='active' AND migration_id=? AND revision=? AND lease_owner=?`)
    .bind(nextRow.tables_json, phase, nextRow.verified_at, nextRow.manifest_hash, now, row.migration_id, row.revision, owner));
  const results = await target.batch(writes);
  if (Number(results.at(-1)?.meta?.changes) !== 1) fail('vistos_archive_lease_lost');
  // Return only our acknowledged atomic commit. An ambiguous batch still
  // throws, so the caller must read back the durable checkpoint before retrying.
  return nextRow;
}
export async function advanceVistosArchiveMigration(env, { migrationId, phase, expectedRevision, limit = MAX_PAGE_ROWS, now: providedNow, statementBudget } = {}) {
  if (!['copy', 'verify'].includes(phase)) fail('vistos_archive_phase_invalid', 400);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_ROWS) fail('vistos_archive_page_size_invalid', 400);
  const now = iso(providedNow);
  const row = await assertFrozen(env, now);
  const source = getArchiveDatabase(env), target = targetDatabase(env);
  validateRevision(row, migrationId, expectedRevision);
  if (Date.parse(now) - Date.parse(row.freeze_started_at) < QUIET_MS) fail('vistos_archive_source_quiescence_required');
  if (phase === 'copy' ? row.phase !== 'copying' : !['copied', 'verifying'].includes(row.phase)) fail('vistos_archive_phase_conflict');
  const owner = crypto.randomUUID();
  await claim(target, row, owner, now);
  let committed = false;
  try {
    const tables = checkedTables(row), copying = phase === 'copy';
    const table = tables.find(item => copying ? item.phase !== 'copied' : item.phase !== 'verified');
    if (!table) fail('vistos_archive_checkpoint_invalid');
    const schemas = await Promise.all([schemaColumns(source, table.name), schemaColumns(target, table.name)]);
    for (const columns of schemas) {
      const actual = columns.map(column => column.name);
      if (JSON.stringify(actual) !== JSON.stringify(table.columns)) fail('vistos_archive_schema_changed');
    }
    if (copying && table.expectedRows === null) table.expectedRows = await rowCount(source, table.name);
    const cursor = copying ? table.copyCursor : table.verifyCursor;
    const page = await sourcePage(source, table, cursor, limit), writes = [];
    const rowHashes = await Promise.all(page.serializedRows.map(serialized => hash(serialized)));
    if (copying) {
      await capacityPreflight(target, page.byteCount * 3 + page.rows.length * 8192);
      for (const payload of page.payloads) {
        writes.push(target.prepare(`INSERT INTO ${quote(table.name)}(${table.columns.map(quote).join(',')})
          SELECT ${table.columns.map((_, index) => `json_extract(page.value,'$[${index}]')`).join(',')}
          FROM json_each(?) AS page WHERE ${leaseGuard}
          ON CONFLICT(${table.keys.map(quote).join(',')}) DO NOTHING`).bind(payload, migrationId, row.revision, owner));
      }
      if (page.direct) {
        const original = page.rows[0];
        let stored = {record:original, statements:[], marker:null, byteCount:page.byteCount};
        if (table.name === 'vistos_source_records') stored = await prepareVistosSourceStorage(target, original, {
          columns:table.columns, guardSql:leaseGuard, guardValues:[migrationId,row.revision,owner], allowOverflow:true
        });
        if (table.columns.reduce((sum, column) => sum+sourceValueBytes(stored.record[column]), 0) > MAX_VALUE_BYTES) fail('vistos_archive_row_too_large');
        writes.push(...stored.statements);
        writes.push(target.prepare('INSERT INTO ' + quote(table.name) + '(' + table.columns.map(quote).join(',') + ')' +
          ' SELECT ' + table.columns.map(() => '?').join(',') + ' WHERE ' + leaseGuard +
          ' ON CONFLICT(' + table.keys.map(quote).join(',') + ') DO NOTHING')
          .bind(...table.columns.map(column => stored.record[column]), migrationId, row.revision, owner));
        await addOverflowProof(table, 'copy', stored.marker);
      }
      for (let index = 0; index < page.rows.length; index++) {
        const record = page.rows[index];
        table.copyHash = await hash(`${table.copyHash}\n${rowHashes[index]}`);
        table.copyCursor = table.keys.map(key => record[key]); table.copiedRows++;
      }
    } else {
      // Bound the mirror independently too: a changed target value must not
      // turn a small source page into an unbounded target result.
      const mirror = page.rows.length ? await sourcePage(target, table, table.verifyCursor, page.rows.length, {target:true}) : { rows: [], serializedRows: [] };
      if (mirror.rows.length !== page.rows.length) fail('vistos_archive_content_checksum_mismatch');
      for (let index = 0; index < page.rows.length; index++) {
        const record = page.rows[index];
        const serialized = page.serializedRows[index];
        if (mirror.serializedRows[index] !== serialized) fail('vistos_archive_content_checksum_mismatch');
        await addOverflowProof(table, 'verify', mirror.overflowMarkers[index]);
        table.verifyHash = await hash(`${table.verifyHash}\n${rowHashes[index]}`);
        table.verifyCursor = table.keys.map(key => record[key]); table.verifiedRows++;
      }
    }
    if (!page.rows.length) {
      const sourceCount = await rowCount(source, table.name);
      if (sourceCount !== table.expectedRows || table.copiedRows !== table.expectedRows) fail('vistos_archive_source_count_changed');
      if (copying) table.phase = 'copied';
      else {
        if (table.verifiedRows !== table.copiedRows || table.verifyHash !== table.copyHash ||
            (table.copyOverflowRows || 0) !== (table.verifyOverflowRows || 0) || (table.copyOverflowHash || EMPTY_HASH) !== (table.verifyOverflowHash || EMPTY_HASH) ||
            await rowCount(target, table.name) !== table.expectedRows) fail('vistos_archive_verification_mismatch');
        table.phase = 'verified';
      }
    }
    const nextPhase = copying ? (tables.every(item => item.phase === 'copied') ? 'copied' : 'copying') : (tables.every(item => item.phase === 'verified') ? 'verified' : 'verifying');
    const nextRow = await persistPage(target, row, tables, nextPhase, owner, now, writes);
    committed = true;
    if (statementBudget) statementBudget.used = (statementBudget.used || 0)+(page.direct?36:13);
    return publicState(nextRow);
  } finally {
    if (!committed) await target.prepare("UPDATE vistos_archive_migration_state SET lease_owner=NULL,lease_until=NULL WHERE id='active' AND migration_id=? AND lease_owner=?")
      .bind(migrationId, owner).run().catch(() => {});
  }
}
export async function approveVistosArchiveCutover(env, { migrationId, expectedRevision, now: providedNow } = {}) {
  const now = iso(providedNow);
  const row = await assertFrozen(env, now);
  const source = getArchiveDatabase(env), target = targetDatabase(env);
  validateRevision(row, migrationId, expectedRevision);
  if (row.phase !== 'verified' || !row.manifest_hash || !row.verified_at) fail('vistos_archive_cutover_not_verified');
  const owner = crypto.randomUUID(); await claim(target, row, owner, now);
  try {
    const tables = await assertVerifiedManifest(row);
    await assertOverflowCutoverProof(target, tables.find(table => table.name === 'vistos_source_records'));
    for (const table of tables) {
      if (table.phase !== 'verified' || table.copyHash !== table.verifyHash || table.copiedRows !== table.verifiedRows ||
          await rowCount(source, table.name) !== table.copiedRows || await rowCount(target, table.name) !== table.copiedRows) fail('vistos_archive_cutover_count_changed');
    }
    const result = await target.prepare(`UPDATE vistos_archive_migration_state SET phase='ready',activated_at=?,updated_at=?,revision=revision+1
      WHERE id='active' AND migration_id=? AND revision=? AND lease_owner=? AND phase='verified'`)
      .bind(now, now, migrationId, expectedRevision, owner).run();
    if (!result.meta?.changes) fail('vistos_archive_revision_conflict');
    return publicState(await controlRow(target));
  } finally {
    await target.prepare("UPDATE vistos_archive_migration_state SET lease_owner=NULL,lease_until=NULL WHERE id='active' AND migration_id=? AND lease_owner=?")
      .bind(migrationId, owner).run().catch(() => {});
  }
}
