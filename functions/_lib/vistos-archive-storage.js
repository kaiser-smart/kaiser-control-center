import { getArchiveDatabase, getCoreDatabase, getModuleDatabase, databaseDomainForSql, CrossDatabaseQueryError } from './databases.js';
import { DATABASE_TABLE_DOMAINS } from './database-table-domains.js';

export const VISTOS_ARCHIVE_TABLES = Object.freeze([
  'vistos_source_records', 'vistos_sync_checkpoints', 'vistos_sync_seen',
  'vistos_sync_entity_locks', 'vistos_evidence_events', 'job_execution_evidence',
  'vistos_tcars_trip_days', 'vistos_execution_checks', 'vistos_detail_refresh_queue'
]);
const TABLE_SET = new Set(VISTOS_ARCHIVE_TABLES);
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
const MAX_PAGE_BYTES = 4000000;
const MAX_VALUE_BYTES = 2000000;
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
    for (const cursor of [table.copyCursor, table.verifyCursor]) if (cursor !== null &&
        (!Array.isArray(cursor) || cursor.length !== table.keys.length || cursor.some(value => typeof value !== 'string' && !Number.isSafeInteger(value)))) fail('vistos_archive_checkpoint_invalid');
  }
  return tables;
}
const manifestOf = tables => hash(JSON.stringify(tables.map(table => [table.name, table.columns, table.copiedRows, table.copyHash])));
async function assertVerifiedManifest(row) {
  const tables = checkedTables(row);
  if (tables.some(table => table.phase !== 'verified' || table.expectedRows !== table.copiedRows || table.copiedRows !== table.verifiedRows || table.copyHash !== table.verifyHash) ||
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
export function createVistosIntegrationDatabase(env) {
  const mode = modeOf(env), moduleOptions = { moduleName: 'vistos-jobs-payments', allowedDomains: ['core', 'archive', 'audit'], defaultDomain: 'archive' };
  let shared, isolated, sharedAuthority, isolatedReadReady, isolatedWriteReady;
  const sharedDb = () => shared ||= getModuleDatabase(env, moduleOptions);
  const isolatedDb = () => isolated ||= getModuleDatabase({ ...env, DB_ARCHIVE: targetDatabase(env) }, moduleOptions);
  function prepare(sql) {
    const tables = tablesInSql(sql), vistos = tables.some(table => TABLE_SET.has(table));
    if (mode === 'isolated' && vistos && tables.some(table => DATABASE_TABLE_DOMAINS[table] === 'archive' && !TABLE_SET.has(table))) {
      throw new CrossDatabaseQueryError('vistos-jobs-payments', ['archive', 'vistos-archive'], sql);
    }
    const domain = databaseDomainForSql(sql, moduleOptions), target = mode === 'isolated' && vistos;
    const base = target ? isolatedDb() : sharedDb();
    const mutation = changesData(sql), identity = target ? 'vistos-archive' : domain;
    const check = async () => {
      if (!vistos) return;
      if (mode === 'copying' && mutation) fail('vistos_archive_source_frozen', 503);
      if (target) {
        if (mutation) await (isolatedWriteReady ||= assertIsolatedReady(env, true));
        else await (isolatedReadReady ||= assertIsolatedReady(env));
      } else await (sharedAuthority ||= assertSharedAuthoritative(env));
    };
    const wrap = statement => ({
      _vistosStatement: true, _base: base, _statement: statement, _identity: identity, _check: check,
      _checkKey: vistos ? `${identity}:${mutation}` : '',
      bind(...values) { return wrap(statement.bind(...values)); },
      async first(column) { await check(); return statement.first(column); },
      async all() { await check(); return statement.all(); },
      async run() { await check(); return statement.run(); },
      async raw(options) { await check(); return statement.raw(options); }
    });
    return wrap(base.prepare(sql));
  }
  return { prepare,
    async batch(statements) {
      const identities = [...new Set(statements.map(statement => statement?._identity))];
      if (!statements.length || identities.length !== 1 || statements.some(statement => !statement?._vistosStatement || statement._base !== statements[0]._base)) {
        throw new CrossDatabaseQueryError('vistos-jobs-payments', identities, 'D1 batch');
      }
      for (const statement of new Map(statements.filter(statement => statement._checkKey).map(statement => [statement._checkKey, statement])).values()) await statement._check();
      return statements[0]._base.batch(statements.map(statement => statement._statement));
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
async function sourcePage(source, table, cursor, limit) {
  const where = keyWhere(table.keys, cursor), order = table.keys.map(quote).join(',');
  const bytes = table.columns.map(column => `COALESCE(LENGTH(CAST(${quote(column)} AS BLOB)),0)`).join('+');
  // Detect SQLite integers that D1 cannot represent exactly before reading them
  // as JavaScript numbers. This also covers the numeric part of a composite key.
  const unsafeInteger = column => `(TYPEOF(${quote(column)})='integer' AND (${quote(column)}>9007199254740991 OR ${quote(column)}< -9007199254740991))`;
  const keys = table.keys.map(key => `CASE WHEN ${unsafeInteger(key)} THEN NULL ELSE ${quote(key)} END AS ${quote(key)}`).join(',');
  const unsafe = table.columns.map(unsafeInteger).join(' OR ');
  // Qualify the source keys: bare names resolve to the CASE aliases above and
  // force a full remaining-table sort before LIMIT instead of a PK index walk.
  const sourceOrder = table.keys.map(key => `${quote(table.name)}.${quote(key)}`).join(',');
  const { results: candidates = [] } = await source.prepare(`SELECT ${keys},${bytes} AS _migration_bytes,(${unsafe}) AS _migration_unsafe_integer FROM ${quote(table.name)} ${where.sql} ORDER BY ${sourceOrder} LIMIT ?`)
    .bind(...where.values, limit).all();
  let count = 0, byteCount = 0;
  for (const row of candidates) {
    if (row._migration_unsafe_integer) fail('vistos_archive_integer_unsafe');
    const rowBytes = Number(row._migration_bytes);
    if (!Number.isFinite(rowBytes) || rowBytes > MAX_VALUE_BYTES) fail('vistos_archive_row_too_large');
    if (count && byteCount + rowBytes > MAX_PAGE_BYTES) break;
    byteCount += rowBytes; count++;
  }
  if (!count) return { rows: [], serializedRows: [], payloads: [], byteCount: 0 };
  const { results: rows = [] } = await source.prepare(`SELECT ${table.columns.map(quote).join(',')} FROM ${quote(table.name)} ${where.sql} ORDER BY ${order} LIMIT ?`)
    .bind(...where.values, count).all();
  if (rows.length !== count || rows.some((row, index) => table.keys.some(key => row[key] == null || row[key] !== candidates[index][key]))) fail('vistos_archive_source_changed');
  // Keep the ordered prefix in at most two independent D1 string parameters.
  // Count each payload's actual UTF-8 bytes, including its own [] and commas;
  // splitting one flat JSON array adds framing that must not be overlooked.
  const serializedRows = [], payloads = [], encoder = new TextEncoder();
  let chunk = [], chunkBytes = 2;
  byteCount = 0;
  for (const record of rows) {
    const serialized = canonicalRow(record, table.columns), rowBytes = encoder.encode(serialized).byteLength;
    if (rowBytes + 2 > MAX_VALUE_BYTES) fail('vistos_archive_row_too_large');
    if (chunkBytes + rowBytes + (chunk.length ? 1 : 0) > MAX_VALUE_BYTES) {
      payloads.push(`[${chunk.join(',')}]`); byteCount += chunkBytes;
      chunk = []; chunkBytes = 2;
      if (payloads.length === MAX_PAGE_CHUNKS) break;
    }
    const addition = rowBytes + (chunk.length ? 1 : 0);
    if (byteCount + chunkBytes + addition > MAX_PAGE_BYTES) break;
    chunk.push(serialized); serializedRows.push(serialized); chunkBytes += addition;
  }
  if (chunk.length) { payloads.push(`[${chunk.join(',')}]`); byteCount += chunkBytes; }
  return { rows: rows.slice(0, serializedRows.length), serializedRows, payloads, byteCount };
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
export async function advanceVistosArchiveMigration(env, { migrationId, phase, expectedRevision, limit = MAX_PAGE_ROWS, now: providedNow } = {}) {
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
      for (let index = 0; index < page.rows.length; index++) {
        const record = page.rows[index];
        table.copyHash = await hash(`${table.copyHash}\n${rowHashes[index]}`);
        table.copyCursor = table.keys.map(key => record[key]); table.copiedRows++;
      }
    } else {
      // Bound the mirror independently too: a changed target value must not
      // turn a small source page into an unbounded target result.
      const mirror = page.rows.length ? await sourcePage(target, table, table.verifyCursor, page.rows.length) : { rows: [], serializedRows: [] };
      if (mirror.rows.length !== page.rows.length) fail('vistos_archive_content_checksum_mismatch');
      for (let index = 0; index < page.rows.length; index++) {
        const record = page.rows[index];
        const serialized = page.serializedRows[index];
        if (mirror.serializedRows[index] !== serialized) fail('vistos_archive_content_checksum_mismatch');
        table.verifyHash = await hash(`${table.verifyHash}\n${rowHashes[index]}`);
        table.verifyCursor = table.keys.map(key => record[key]); table.verifiedRows++;
      }
    }
    if (!page.rows.length) {
      const sourceCount = await rowCount(source, table.name);
      if (sourceCount !== table.expectedRows || table.copiedRows !== table.expectedRows) fail('vistos_archive_source_count_changed');
      if (copying) table.phase = 'copied';
      else {
        if (table.verifiedRows !== table.copiedRows || table.verifyHash !== table.copyHash || await rowCount(target, table.name) !== table.expectedRows) fail('vistos_archive_verification_mismatch');
        table.phase = 'verified';
      }
    }
    const nextPhase = copying ? (tables.every(item => item.phase === 'copied') ? 'copied' : 'copying') : (tables.every(item => item.phase === 'verified') ? 'verified' : 'verifying');
    const nextRow = await persistPage(target, row, tables, nextPhase, owner, now, writes);
    committed = true;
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
