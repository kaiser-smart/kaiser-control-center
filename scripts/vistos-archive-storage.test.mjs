import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { getModuleDatabase, CrossDatabaseQueryError } from '../functions/_lib/databases.js';
import { bindSmartConnectorActor } from '../functions/_lib/smart-connector-actor.js';
import {
  VISTOS_ARCHIVE_TABLES, getVistosArchiveDatabase, createVistosIntegrationDatabase,
  beginVistosArchiveMigration, advanceVistosArchiveMigration,
  getVistosArchiveMigrationStatus, approveVistosArchiveCutover
} from '../functions/_lib/vistos-archive-storage.js';
import { hydrateVistosFieldsValue, sourceOverflowMarker, prepareVistosSourceStorage, VISTOS_CHUNK_BYTES } from '../functions/_lib/vistos-source-overflow.js';
import { persistVerifiedSourceReadback } from '../functions/_lib/vistos-integration-store.js';
import { decodeSourceFields } from '../functions/_lib/vistos-source-model.js';
import { onRequestGet, onRequestPost } from '../functions/api/integrations/vistos/archive-migration.js';

const EXPECTED_TABLES = [
  'job_execution_evidence', 'vistos_detail_refresh_queue', 'vistos_evidence_events',
  'vistos_execution_checks', 'vistos_source_records', 'vistos_sync_checkpoints',
  'vistos_sync_entity_locks', 'vistos_sync_seen', 'vistos_tcars_trip_days'
].sort();
const sourceSchema = readFileSync(new URL('../migrations/modular/archive/0003_vistos_jobs_payments.sql', import.meta.url), 'utf8');
const targetSchema = readFileSync(new URL('../migrations/vistos-archive/0001_isolated_vistos_archive.sql', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../migrations/vistos-archive/0002_source_field_chunks.sql', import.meta.url), 'utf8');
const START = '2026-12-05T19:00:00.000Z';
const QUIET = '2026-12-05T19:03:01.000Z';
const MIGRATION_ID = 'vistos-archive-test-20261205';

class TestD1 {
  constructor(name) {
    this.name = name;
    this.sqlite = new DatabaseSync(':memory:');
    this.calls = [];
    this.readOnly = false;
    this.failRead = null;
    this.failWrite = null;
    this.beforeBatch = null;
    this.afterCommit = null;
    this.injectedFailures = 0;
    this.sizeBytes = 2_000_000;
  }
  check(sql, values, method) {
    this.calls.push({ sql, values, method });
    const read = /^\s*(?:SELECT|EXPLAIN|PRAGMA\s+(?:table_info|table_xinfo|index_list|index_info|page_count|page_size|freelist_count))\b/i.test(sql);
    if (this.readOnly && !read) throw new Error(`Unexpected source mutation in ${this.name}: ${sql}`);
    if (read && this.failRead?.(sql, values, method)) throw new Error('injected_read_failure');
    if (!read && this.failWrite?.(sql, values)) { this.injectedFailures++; throw new Error('injected_target_failure'); }
  }
  prepare(sql) {
    const owner = this;
    const statement = (values = []) => ({
      bind(...args) { return statement(args.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value)); },
      async first(column) { owner.check(sql, values, 'first'); const row = owner.sqlite.prepare(sql).get(...values) || null; return column === undefined ? row : row?.[column] ?? null; },
      async all() { owner.check(sql, values, 'all'); return { success: true, results: owner.sqlite.prepare(sql).all(...values), meta: { size_after: owner.sizeBytes } }; },
      async raw(options = {}) { owner.check(sql, values, 'raw'); const prepared = owner.sqlite.prepare(sql); prepared.setReturnArrays(true); const rows = prepared.all(...values); return options.columnNames ? [prepared.columns().map(column => column.name), ...rows] : rows; },
      async run() { return this._run(); },
      _run() { owner.check(sql, values, 'run'); const prepared = owner.sqlite.prepare(sql); if (/^\s*SELECT\b/i.test(sql)) return { success:true, results:prepared.all(...values), meta:{size_after:owner.sizeBytes} }; return { success: true, results: [], meta: { ...prepared.run(...values), size_after: owner.sizeBytes } }; }
    });
    return statement();
  }
  async batch(statements) {
    await this.beforeBatch?.(statements);
    this.sqlite.exec('BEGIN');
    let results;
    try { results = statements.map(statement => statement._run()); this.sqlite.exec('COMMIT'); }
    catch (error) { this.sqlite.exec('ROLLBACK'); throw error; }
    await this.afterCommit?.(statements, results);
    return results;
  }
  async exec(sql) { this.check(sql, [], 'exec'); this.sqlite.exec(sql); return { count: 1, duration: 0 }; }
}

function fixture() {
  const source = new TestD1('source'), target = new TestD1('target'), core = new TestD1('core'), audit = new TestD1('audit');
  source.sqlite.exec('CREATE TABLE vehicle_tracking_gps_points (id TEXT PRIMARY KEY, payload TEXT); CREATE TABLE ccs_observations (id TEXT PRIMARY KEY, payload TEXT);');
  source.sqlite.exec(sourceSchema);
  target.sqlite.exec(targetSchema);
  for (const migration of ['0001_create_users.sql', '0002_add_user_manager.sql']) core.sqlite.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
  core.sqlite.prepare('INSERT INTO users (id,name,role,status,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('storage-admin', 'Storage test', 'admin', 'active', 1, '2026-01-01', '2026-01-01');
  core.sqlite.exec("CREATE TABLE module_rules (id TEXT PRIMARY KEY, status TEXT NOT NULL); INSERT INTO module_rules VALUES ('jobs-vistos-read','inactive');");
  audit.sqlite.exec('CREATE TABLE vistos_sync_runs (id TEXT PRIMARY KEY);');
  source.sqlite.exec("INSERT INTO vehicle_tracking_gps_points VALUES ('gps','unchanged',NULL,NULL,NULL,NULL,NULL); INSERT INTO ccs_observations VALUES ('ccs','unchanged');");
  const insert = source.sqlite.prepare(`INSERT INTO vistos_source_records (id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version)
    VALUES (?,'test','ServiceList',?,'1',?,?,?,'fixture-v1')`);
  for (let index = 1; index <= 5; index++) insert.run(`record-${index}`, String(index), JSON.stringify({ label: `Žluťoučký ${index}`, amount: '123456789012345.678901', nullable: null }), `fingerprint-${index}`, `2026-12-01T00:00:0${index}Z`);
  source.sqlite.exec(`
    INSERT INTO vistos_sync_checkpoints (id,installation,entity,mode,generation,offset,status,comparison_json,updated_at)
      VALUES ('checkpoint','test','ServiceList','initial_backfill',2,5,'partial','{"observed":5}','2026-12-01T00:00:00Z');
    INSERT INTO vistos_sync_seen VALUES ('checkpoint',2,'1','fingerprint-1');
    INSERT INTO vistos_evidence_events (id,record_id,company_id,kind,actor,created_at) VALUES ('event','record-1','1','fixture','test','2026-12-01T00:00:00Z');
    INSERT INTO job_execution_evidence VALUES ('execution','record-1','1',1,'execution-fingerprint','{"exact":"001.00"}','unavailable','unavailable','2026-12-01T00:00:00Z',0);
    INSERT INTO vistos_tcars_trip_days VALUES ('test','vehicle-1','2026-12-01','read','[{"id":"trip-1"}]','2026-12-01T00:00:00Z',NULL);
    INSERT INTO vistos_execution_checks VALUES ('record-1','2026-12-01T00:00:00Z',NULL);
    INSERT INTO vistos_detail_refresh_queue VALUES ('test','ServiceList','1','2026-12-01T00:00:00Z');
  `);
  source.readOnly = true;
  return {
    source, target, core, audit,
    env: { APP_ENV: 'production', DB_CORE: core, DB_ARCHIVE: source, DB_AUDIT: audit, DB_VISTOS_ARCHIVE: target,
      VISTOS_STORAGE_MODE: 'copying', VISTOS_JOBS_RUNNER_ENABLED: 'false', VISTOS_PAYMENT_WRITE_ENABLED: 'false', VISTOS_JOB_EXECUTION_ENABLED: 'false' },
    close() { for (const db of [source, target, core, audit]) db.sqlite.close(); }
  };
}

function snapshot(database, tables = EXPECTED_TABLES) {
  return Object.fromEntries(tables.map(table => [table, database.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row }))]));
}

const advance = (f, state, phase, extra = {}) => advanceVistosArchiveMigration(f.env, {
  migrationId: state.migrationId, expectedRevision: state.revision, phase, limit: 2, now: QUIET, ...extra
});
const begin = f => beginVistosArchiveMigration(f.env, { migrationId: MIGRATION_ID, now: START });
async function copied(f, state) {
  for (let pages = 0; state.phase === 'copying'; pages++) {
    assert.ok(pages < 100, 'bounded fixture copy must finish');
    state = await advance(f, state, 'copy');
  }
  assert.equal(state.phase, 'copied');
  return state;
}
async function verified(f, state) {
  state = state.phase === 'copying' ? await copied(f, state) : state;
  for (let pages = 0; ['copied', 'verifying'].includes(state.phase); pages++) {
    assert.ok(pages < 100, 'bounded fixture verification must finish');
    state = await advance(f, state, 'verify');
  }
  assert.equal(state.phase, 'verified');
  return state;
}
const codeMatches = expression => error => expression.test(String(error.code || error.message));

test('isolated storage has the exact nine-table scope and never falls back to the source', async t => {
  const f = fixture(); t.after(() => f.close());
  assert.deepEqual([...VISTOS_ARCHIVE_TABLES].sort(), EXPECTED_TABLES);
  assert.equal(getVistosArchiveDatabase({ ...f.env, VISTOS_STORAGE_MODE: undefined }), f.source);
  assert.equal(getVistosArchiveDatabase({ ...f.env, VISTOS_STORAGE_MODE: 'shared' }), f.source);
  assert.equal(getVistosArchiveDatabase(f.env), f.source);
  assert.throws(() => getVistosArchiveDatabase({ ...f.env, VISTOS_STORAGE_MODE: 'isolated', DB_VISTOS_ARCHIVE: undefined }));
  assert.throws(() => getVistosArchiveDatabase({ ...f.env, VISTOS_STORAGE_MODE: 'not-a-mode' }));
  const isolated = createVistosIntegrationDatabase({ ...f.env, VISTOS_STORAGE_MODE: 'isolated', VISTOS_ARCHIVE_MIGRATION_ID: MIGRATION_ID });
  await assert.rejects(() => isolated.prepare('SELECT * FROM vistos_source_records').all());
  assert.equal(f.source.calls.length, 0, 'unverified target must never query the old archive as fallback');
});

test('copying retains source reads, blocks Vistos writes and keeps ordinary archive/core/audit routing intact', async t => {
  const f = fixture(); t.after(() => f.close());
  const integration = createVistosIntegrationDatabase(f.env);
  assert.equal((await integration.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').first()).n, 5);
  const before = f.source.calls.length;
  await assert.rejects(() => integration.prepare("UPDATE vistos_source_records SET fingerprint='changed'").run(), codeMatches(/frozen|copy|migration|pause/));
  assert.equal(f.source.calls.length, before, 'freeze rejects a mutation before it reaches source SQL');
  assert.equal((await integration.prepare('SELECT id FROM users').first()).id, 'storage-admin');
  assert.equal((await integration.prepare('SELECT COUNT(*) AS n FROM vistos_sync_runs').first()).n, 0);
  const ordinary = getModuleDatabase({ ...f.env, VISTOS_STORAGE_MODE: 'isolated', DB_VISTOS_ARCHIVE: undefined }, { moduleName: 'unrelated-archive', allowedDomains: ['archive'] });
  assert.equal((await ordinary.prepare('SELECT payload FROM ccs_observations').first()).payload, 'unchanged');
  assert.equal((await ordinary.prepare('SELECT payload FROM vehicle_tracking_gps_points').first()).payload, 'unchanged');
});

test('migration requires a paused system, an inactive jobs rule and no live source lease', async t => {
  for (const flag of ['VISTOS_JOBS_RUNNER_ENABLED', 'VISTOS_PAYMENT_WRITE_ENABLED', 'VISTOS_JOB_EXECUTION_ENABLED']) {
    const f = fixture(); t.after(() => f.close());
    f.env[flag] = 'true';
    await assert.rejects(() => begin(f));
    assert.equal(f.target.calls.filter(call => !/^\s*(?:SELECT|PRAGMA)/i.test(call.sql)).length, 0, flag);
  }
  const running = fixture(); t.after(() => running.close());
  running.core.sqlite.exec("UPDATE module_rules SET status='active'");
  await assert.rejects(() => begin(running));
  const leased = fixture(); t.after(() => leased.close());
  leased.source.sqlite.prepare('INSERT INTO vistos_sync_entity_locks VALUES (?,?,?)').run('test:ServiceList', 'old-writer', '2026-12-05T20:00:00Z');
  await assert.rejects(() => begin(leased));
  const quiet = fixture(); t.after(() => quiet.close());
  const state = await begin(quiet);
  await assert.rejects(() => advance(quiet, state, 'copy', { now: START }));
  assert.equal(snapshot(quiet.target).vistos_source_records.length, 0);
  quiet.source.sqlite.prepare('INSERT INTO vistos_sync_entity_locks VALUES (?,?,?)').run('test:ServiceList', 'late-old-writer', '2026-12-05T20:00:00Z');
  await assert.rejects(() => advance(quiet, state, 'copy'));
  assert.equal(snapshot(quiet.target).vistos_source_records.length, 0, 'a lease appearing after begin must stop copy too');
});

test('migration rejects a missing or aliased target and an incompatible or nonempty target schema', async t => {
  const missing = fixture(); t.after(() => missing.close());
  delete missing.env.DB_VISTOS_ARCHIVE;
  await assert.rejects(() => begin(missing));
  assert.equal(missing.source.calls.filter(call => !/^\s*(?:SELECT|PRAGMA)/i.test(call.sql)).length, 0);
  const aliased = fixture(); t.after(() => aliased.close());
  aliased.env.DB_VISTOS_ARCHIVE = aliased.source;
  await assert.rejects(() => begin(aliased));
  assert.equal(aliased.source.calls.length, 0, 'same binding must be rejected before attempting to initialize it');
  const incomplete = fixture(); t.after(() => incomplete.close());
  incomplete.target.sqlite.exec('DROP TABLE vistos_sync_seen');
  await assert.rejects(() => begin(incomplete));
  const drift = fixture(); t.after(() => drift.close());
  drift.source.sqlite.exec('ALTER TABLE vistos_source_records ADD COLUMN unreviewed_column TEXT');
  await assert.rejects(() => begin(drift), codeMatches(/schema|column|contract/));
  const occupied = fixture(); t.after(() => occupied.close());
  occupied.target.sqlite.exec("INSERT INTO vistos_execution_checks VALUES ('existing','2026-01-01',NULL)");
  await assert.rejects(() => begin(occupied));
  assert.equal(occupied.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_execution_checks').get().n, 1);
});

test('resumable copy is idempotent and preserves every source byte without touching unrelated data', async t => {
  const f = fixture(); t.after(() => f.close());
  const original = snapshot(f.source), state = await begin(f);
  const resumed = await begin(f);
  assert.equal(resumed.migrationId, state.migrationId);
  assert.equal(resumed.revision, state.revision);
  let current = await advance(f, state, 'copy');
  const firstPage = snapshot(f.target);
  await assert.rejects(() => advance(f, state, 'copy'), codeMatches(/revision|conflict|stale/));
  assert.deepEqual(snapshot(f.target), firstPage, 'stale retries must not copy a second page');
  current = await copied(f, await getVistosArchiveMigrationStatus(f.env));
  assert.deepEqual(snapshot(f.target), original);
  assert.deepEqual(snapshot(f.source), original);
  const tables = f.target.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name).sort();
  assert.deepEqual(tables, [...EXPECTED_TABLES, 'vistos_archive_migration_state', 'vistos_source_field_chunks'].sort());
  assert.equal(f.source.sqlite.prepare('SELECT payload FROM ccs_observations').get().payload, 'unchanged');
  assert.equal(f.source.sqlite.prepare('SELECT payload FROM vehicle_tracking_gps_points').get().payload, 'unchanged');
  assert.equal(current.tables.reduce((sum, table) => sum + table.copiedRows, 0), Object.values(original).reduce((sum, rows) => sum + rows.length, 0));
});

test('a failed target page rolls back its rows and checkpoint and can safely resume', async t => {
  const f = fixture(); t.after(() => f.close());
  let state = await begin(f), failed = false;
  f.target.failWrite = sql => /UPDATE\s+vistos_archive_migration_state\s+SET\s+tables_json/i.test(sql);
  for (let pages = 0; !failed && state.phase === 'copying'; pages++) {
    assert.ok(pages < 100);
    const before = snapshot(f.target);
    const checkpoints = state.tables.map(({ name, copiedRows, copyCursor }) => ({ name, copiedRows, copyCursor }));
    try { state = await advance(f, state, 'copy'); }
    catch (error) {
      assert.equal(f.target.injectedFailures, 1, 'this rejection must originate from the injected target failure');
      assert.ok(f.target.calls.some(call => /INSERT\s+INTO\s+"?vistos_source_records\b/i.test(call.sql)), 'the failure must occur after the page insert reaches the transaction');
      failed = true;
      assert.deepEqual(snapshot(f.target), before);
      state = await getVistosArchiveMigrationStatus(f.env);
      assert.deepEqual(state.tables.map(({ name, copiedRows, copyCursor }) => ({ name, copiedRows, copyCursor })), checkpoints);
    }
  }
  assert.equal(failed, true, 'failure injection must actually run');
  f.target.failWrite = null;
  await copied(f, state);
  assert.deepEqual(snapshot(f.target), snapshot(f.source));
});

test('an acknowledged page clears its lease atomically and returns committed state without later database work', async t => {
  const f = fixture(); t.after(() => f.close());
  const state = await begin(f);
  f.target.calls.length = 0;
  let callsAtCommit;
  f.target.afterCommit = () => {
    callsAtCommit = f.target.calls.length;
    f.target.failRead = () => true;
    f.target.failWrite = () => true;
  };
  const next = await advance(f, state, 'copy');
  assert.equal(next.revision, state.revision + 1);
  assert.equal(next.tables[0].copiedRows, 2);
  assert.equal(next.leaseUntil, null);
  assert.equal(f.target.calls.length, callsAtCommit, 'success must require no post-commit SELECT or cleanup UPDATE');
  assert.equal(f.target.calls.filter(call => /^SELECT \* FROM vistos_archive_migration_state/.test(call.sql)).length, 1,
    'the freeze guard control row is also the revision/phase snapshot');
  const stored = f.target.sqlite.prepare('SELECT revision,lease_owner,lease_until FROM vistos_archive_migration_state').get();
  assert.equal(stored.revision, next.revision);
  assert.equal(stored.lease_owner, null);
  assert.equal(stored.lease_until, null);
  f.target.failRead = null; f.target.failWrite = null; f.target.afterCommit = null;
  assert.deepEqual(await getVistosArchiveMigrationStatus(f.env), next);
});

test('a lost commit acknowledgement requires readback and cannot clear a successor lease or replay a page', async t => {
  for (const successor of [false, true]) {
    const f = fixture(); t.after(() => f.close());
    const state = await begin(f), original = snapshot(f.source);
    f.target.afterCommit = () => {
      f.target.afterCommit = null;
      if (successor) f.target.sqlite.exec("UPDATE vistos_archive_migration_state SET lease_owner='successor',lease_until='2999-01-01T00:00:00.000Z'");
      throw new Error('lost_commit_ack');
    };
    await assert.rejects(() => advance(f, state, 'copy'), /lost_commit_ack/);
    const confirmed = await getVistosArchiveMigrationStatus(f.env);
    assert.equal(confirmed.revision, state.revision + 1);
    assert.equal(confirmed.tables[0].copiedRows, 2);
    const owner = f.target.sqlite.prepare('SELECT lease_owner FROM vistos_archive_migration_state').get().lease_owner;
    assert.equal(owner, successor ? 'successor' : null, 'failure cleanup can only release its own lease');
    if (!successor) assert.equal(confirmed.leaseUntil, null);
    const beforeRetry = snapshot(f.target);
    await assert.rejects(() => advance(f, state, 'copy'), codeMatches(/revision_conflict/));
    assert.deepEqual(snapshot(f.target), beforeRetry);
    assert.deepEqual(snapshot(f.source), original);
    if (!successor) {
      const resumed = await advance(f, confirmed, 'copy');
      assert.equal(resumed.revision, confirmed.revision + 1);
      assert.equal(resumed.tables[0].copiedRows, 4);
    }
  }
});

test('a reused freeze snapshot cannot claim a revision that changed before lease acquisition', async t => {
  const f = fixture(); t.after(() => f.close());
  const state = await begin(f);
  f.target.failRead = sql => {
    if (/^SELECT \* FROM vistos_archive_migration_state/.test(sql)) {
      f.target.failRead = null;
      queueMicrotask(() => f.target.sqlite.exec('UPDATE vistos_archive_migration_state SET revision=revision+1'));
    }
    return false;
  };
  await assert.rejects(() => advance(f, state, 'copy'), codeMatches(/migration_busy|revision_conflict/));
  assert.equal(snapshot(f.target).vistos_source_records.length, 0);
  const current = await getVistosArchiveMigrationStatus(f.env);
  assert.equal(current.revision, state.revision + 1);
  assert.equal(current.tables[0].copiedRows, 0);
});

test('actual migration metadata queries walk each table primary key without sorting CASE aliases', async t => {
  const f = fixture(); t.after(() => f.close());
  // Every table needs a nonempty page and a resumed keyset query. This expired
  // source lease is data to preserve and cannot permit an active source writer.
  f.source.sqlite.prepare('INSERT INTO vistos_sync_entity_locks VALUES (?,?,?)')
    .run('finished-plan-fixture', 'finished-writer', '2026-12-01T00:00:00.000Z');
  const original = snapshot(f.source);
  const state = await copied(f, await begin(f));
  const queries = f.source.calls.filter(call => call.sql.includes('AS _migration_bytes'));
  for (const table of state.tables) {
    const tableQueries = queries.filter(call => call.sql.includes(`FROM "${table.name}" `));
    assert.ok(tableQueries.some(call => !call.sql.includes(' WHERE (')), `${table.name}: initial page is exercised`);
    assert.ok(tableQueries.some(call => call.sql.includes(' WHERE (')), `${table.name}: resumed keyset page is exercised`);
    for (const call of tableQueries) {
      assert.match(call.sql, /CASE WHEN .*THEN NULL ELSE/s, 'unsafe integer protection must remain in the actual query');
      const plan = f.source.sqlite.prepare(`EXPLAIN QUERY PLAN ${call.sql}`).all(...call.values).map(row => row.detail).join('\n');
      assert.doesNotMatch(plan, /TEMP B-TREE/i, `${table.name}: LIMIT must not require sorting all remaining source rows`);
      assert.match(plan, /USING (?:COVERING )?INDEX sqlite_autoindex_/i, `${table.name}: metadata must follow its primary-key index`);
      // Reproduce the production regression using this exact emitted query:
      // unqualified ORDER BY resolves to the safety CASE aliases, losing order.
      const oldSql = call.sql.replaceAll(`"${table.name}".`, '');
      const oldPlan = f.source.sqlite.prepare(`EXPLAIN QUERY PLAN ${oldSql}`).all(...call.values).map(row => row.detail).join('\n');
      assert.match(oldPlan, /TEMP B-TREE/i, `${table.name}: the fixture must detect the original full-sort regression`);
      assert.deepEqual(f.source.sqlite.prepare(call.sql).all(...call.values), f.source.sqlite.prepare(oldSql).all(...call.values),
        `${table.name}: qualifying the order must preserve candidates and existing cursor/hash order`);
    }
  }
  assert.equal(new Set(state.tables.map(table => table.name)).size, 9);
  assert.deepEqual(snapshot(f.target), original);
  const checked = await verified(f, state);
  assert.equal(checked.phase, 'verified');
  assert.deepEqual(snapshot(f.source), original);
});

test('a bulk page copies 1000 rows with one data insert and preserves exact JSON text and SQL types', async t => {
  const f = fixture(); t.after(() => f.close());
  const exactJson = '{ "integer":9007199254740993123456789, "decimal":1.2300000000000000000000001, "negative":-0, "escaped":"\\\\u0041", "null":null }';
  f.source.sqlite.exec('DELETE FROM vistos_source_records');
  const insert = f.source.sqlite.prepare(`INSERT INTO vistos_source_records
    (id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version,customer,place,unassigned,needs_review)
    VALUES (?,'test','ServiceList',?,'1',?,?,?,'fixture-v1',?,?,?,?)`);
  for (let index = 0; index < 1000; index++) {
    const id = `bulk-${String(index).padStart(4, '0')}`;
    insert.run(id, String(index), exactJson, `fingerprint-${index}`, '2026-12-01T00:00:00Z', index % 2 ? null : '', 'Žluťoučký 🚛 \\ " \n\t\u0000', index % 2, 1 - index % 2);
  }
  f.source.sqlite.exec('UPDATE vistos_sync_checkpoints SET expected_count=9007199254740991');
  const original = snapshot(f.source), state = await begin(f);
  f.source.calls.length = 0; f.target.calls.length = 0;
  const page = await advance(f, state, 'copy', { limit: 1000 });
  assert.equal(page.tables.find(table => table.name === 'vistos_source_records').copiedRows, 1000);
  const dataInserts = f.target.calls.filter(call => /INSERT\s+INTO\s+"?vistos_source_records\b/i.test(call.sql));
  assert.equal(dataInserts.length, 1, 'a page must use one bulk data insert, independent of row count');
  assert.match(dataInserts[0].sql, /json_each\s*\(/i);
  assert.ok(f.source.calls.length + f.target.calls.length <= 20, 'a 1000-row copy page must stay within a fixed SQL query budget');
  assert.deepEqual(snapshot(f.target).vistos_source_records, original.vistos_source_records);
  const types = f.target.sqlite.prepare('SELECT typeof(fields_json) AS json, typeof(customer) AS customer, typeof(unassigned) AS flag FROM vistos_source_records ORDER BY id LIMIT 2').all();
  assert.deepEqual(types.map(row => ({ ...row })), [{ json: 'text', customer: 'text', flag: 'integer' }, { json: 'text', customer: 'null', flag: 'integer' }]);
  let copiedState = page;
  while (copiedState.phase === 'copying') copiedState = await advance(f, copiedState, 'copy', { limit: 1000 });
  let verifiedState = copiedState;
  while (['copied', 'verifying'].includes(verifiedState.phase)) verifiedState = await advance(f, verifiedState, 'verify', { limit: 317 });
  assert.equal(verifiedState.phase, 'verified', 'rolling hashes must be independent of copy/verify page boundaries');
  assert.deepEqual(snapshot(f.target), original);
  assert.deepEqual(snapshot(f.source), original);
});

test('a two-parameter page rolls back both inserts on second-insert failure and resumes with the same row hashes', async t => {
  const f = fixture(); t.after(() => f.close());
  const escapedJson = JSON.stringify({ text: ('"\\\u0000\n🚛').repeat(23000) });
  f.source.sqlite.prepare('UPDATE vistos_source_records SET fields_json=?').run(escapedJson);
  const original = snapshot(f.source), initial = await begin(f);
  let inserted = 0;
  f.target.failWrite = sql => /INSERT\s+INTO\s+"vistos_source_records"/i.test(sql) && ++inserted === 2;
  await assert.rejects(() => advance(f, initial, 'copy', { limit: 1000 }), /injected_target_failure/);
  assert.equal(inserted, 2, 'the injected failure must follow the first successful data INSERT in the same transaction');
  assert.equal(snapshot(f.target).vistos_source_records.length, 0);
  const rolledBack = await getVistosArchiveMigrationStatus(f.env);
  assert.equal(rolledBack.revision, initial.revision);
  assert.deepEqual(rolledBack.tables, initial.tables);
  assert.deepEqual(snapshot(f.source), original);

  f.target.failWrite = null;
  for (const database of [f.core, f.source, f.target, f.audit]) database.calls.length = 0;
  let state = await advance(f, rolledBack, 'copy', { limit: 1000 });
  const inserts = f.target.calls.filter(call => /INSERT\s+INTO\s+"vistos_source_records"/i.test(call.sql));
  assert.equal(inserts.length, 2);
  const payloadBytes = inserts.map(call => new TextEncoder().encode(call.values[0]).byteLength);
  assert.ok(payloadBytes.every(bytes => bytes <= 2_000_000));
  assert.ok(payloadBytes.reduce((sum, bytes) => sum + bytes, 0) > 2_000_000);
  assert.ok(payloadBytes.reduce((sum, bytes) => sum + bytes, 0) <= 4_000_000);
  const sqlCount = [f.core, f.source, f.target, f.audit].reduce((count, database) => count + database.calls.length, 0);
  assert.equal(sqlCount, 13, 'the first nonempty two-parameter page exercises the worst-case SQL count');
  assert.ok(sqlCount * 50 + 200 <= 900);
  assert.equal(state.tables[0].copiedRows, 5);
  await assert.rejects(() => advance(f, initial, 'copy'), codeMatches(/revision_conflict/));
  state = await copied(f, state);
  // Two source rows fit into one parameter here: verify crosses different page
  // and chunk boundaries than the original two-parameter five-row copy.
  state = await verified(f, state);
  assert.ok(state.tables.every(table => table.copyHash === table.verifyHash));
  assert.deepEqual(snapshot(f.target), original);
  assert.deepEqual(snapshot(f.source), original);
});

test('bulk page payloads obey per-parameter and combined UTF-8 byte limits after JSON escaping', async t => {
  const f = fixture(); t.after(() => f.close());
  const escapedJson = JSON.stringify({ text: ('"\\\u0000\n🚛').repeat(46000) });
  f.source.sqlite.prepare('UPDATE vistos_source_records SET fields_json=?').run(escapedJson);
  assert.ok(f.source.sqlite.prepare('SELECT SUM(LENGTH(CAST(fields_json AS BLOB))) AS bytes FROM vistos_source_records').get().bytes < 3_900_000);
  assert.ok(new TextEncoder().encode(JSON.stringify(snapshot(f.source).vistos_source_records.map(Object.values))).byteLength > 4_000_000);
  let state = await begin(f);
  f.target.calls.length = 0;
  const pages = []; let batchStart;
  f.target.beforeBatch = () => { batchStart = f.target.calls.length; };
  f.target.afterCommit = () => {
    const inserts = f.target.calls.slice(batchStart).filter(call => /INSERT\s+INTO\s+"?vistos_source_records\b/i.test(call.sql));
    if (inserts.length) pages.push(inserts);
  };
  state = await advance(f, state, 'copy', { limit: 1000 });
  const firstRows = state.tables.find(table => table.name === 'vistos_source_records').copiedRows;
  assert.ok(firstRows > 0 && firstRows < 5, 'serialization expansion must split a page whose raw database bytes fit');
  while (state.phase === 'copying') state = await advance(f, state, 'copy', { limit: 1000 });
  const inserts = f.target.calls.filter(call => /INSERT\s+INTO\s+"?vistos_source_records\b/i.test(call.sql));
  assert.ok(inserts.length > 1);
  for (const page of pages) {
    assert.ok(page.length <= 2, 'a page has at most two payload parameters');
    assert.ok(page.reduce((bytes, call) => bytes + new TextEncoder().encode(call.values[0]).byteLength, 0) <= 4_000_000,
      'combined bytes include both payload frames and all separators');
  }
  for (const call of inserts) {
    const payload = call.values.find(value => typeof value === 'string' && value.startsWith('[['));
    assert.ok(payload, 'bulk data is bound as a JSON array, never SQL-interpolated');
    assert.ok(new TextEncoder().encode(payload).byteLength <= 2_000_000);
    assert.ok(new TextEncoder().encode(payload).byteLength > payload.length, 'the fixture must distinguish UTF-8 bytes from JS string length');
    for (const row of JSON.parse(payload)) assert.ok(new TextEncoder().encode(JSON.stringify(row)).byteLength <= 2_000_000);
  }
  assert.deepEqual(snapshot(f.target), snapshot(f.source));
  while (['copied', 'verifying'].includes(state.phase)) state = await advance(f, state, 'verify', { limit: 1 });
  assert.equal(state.phase, 'verified');
  assert.ok(state.tables.every(table => table.copyHash === table.verifyHash), 'single-row verification preserves hashes from resumed two-parameter pages');
});

test('verification bounds target mirror reads even when target values have grown after copy', async t => {
  const f = fixture(); t.after(() => f.close());
  const state = await copied(f, await begin(f));
  f.target.sqlite.prepare('UPDATE vistos_source_records SET fields_json=?').run('x'.repeat(1_500_000));
  f.target.calls.length = 0;
  await assert.rejects(() => advance(f, state, 'verify', { limit: 1000 }), codeMatches(/content_checksum_mismatch/));
  const reads = f.target.calls.filter(call => /FROM "vistos_source_records"/.test(call.sql) && !call.sql.includes('AS _migration_bytes'));
  assert.equal(reads.length, 1);
  assert.equal(reads[0].values.at(-1), 2, 'the mirror must fetch a bounded raw prefix instead of all five enlarged rows');
  assert.equal((await getVistosArchiveMigrationStatus(f.env)).revision, state.revision);
});

test('escaped transport rows use bounded native values while unsafe SQLite integers fail closed', async t => {
  const oversized = fixture(); t.after(() => oversized.close());
  oversized.source.sqlite.prepare("UPDATE vistos_source_records SET fields_json=? WHERE id='record-1'")
    .run(JSON.stringify({ text: ('"\\\u0000\n🚛').repeat(110000) }));
  const before = await begin(oversized);
  const direct = await advance(oversized, before, 'copy', {limit:1000});
  assert.equal(direct.tables[0].copiedRows, 1, 'a transport-escaped row uses a one-row native-parameter page');
  await verified(oversized, await copied(oversized, direct));
  assert.deepEqual(snapshot(oversized.target), snapshot(oversized.source));
  assert.equal(oversized.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_field_chunks').get().n, 0, 'a legal physical row remains inline');

  const unsafe = fixture(); t.after(() => unsafe.close());
  unsafe.source.sqlite.exec('UPDATE vistos_sync_checkpoints SET expected_count=9007199254740993');
  let state = await begin(unsafe);
  while (state.tables.find(table => table.name === 'vistos_source_records').phase !== 'copied') state = await advance(unsafe, state, 'copy', { limit: 1000 });
  await assert.rejects(() => advance(unsafe, state, 'copy', { limit: 1000 }), codeMatches(/unsafe|integer|precision|number/));
  assert.equal(snapshot(unsafe.target).vistos_sync_checkpoints.length, 0);
  assert.equal(unsafe.source.sqlite.prepare('SELECT CAST(expected_count AS TEXT) AS exact FROM vistos_sync_checkpoints').get().exact, '9007199254740993');
  assert.equal((await getVistosArchiveMigrationStatus(unsafe.env)).revision, state.revision);

  const unsafeKey = fixture(); t.after(() => unsafeKey.close());
  unsafeKey.source.sqlite.exec('UPDATE vistos_sync_seen SET generation=-9007199254740993');
  let keyState = await begin(unsafeKey);
  while (keyState.tables.find(table => table.name === 'vistos_sync_checkpoints').phase !== 'copied') keyState = await advance(unsafeKey, keyState, 'copy', { limit: 1000 });
  await assert.rejects(() => advance(unsafeKey, keyState, 'copy', { limit: 1000 }), codeMatches(/unsafe|integer|precision|number/));
  assert.equal(snapshot(unsafeKey.target).vistos_sync_seen.length, 0);
  assert.equal(unsafeKey.source.sqlite.prepare('SELECT CAST(generation AS TEXT) AS exact FROM vistos_sync_seen').get().exact, '-9007199254740993');
  assert.equal((await getVistosArchiveMigrationStatus(unsafeKey.env)).revision, keyState.revision);
});

test('a lost migration lease cannot insert a bulk page or advance its checkpoint', async t => {
  const f = fixture(); t.after(() => f.close());
  const state = await begin(f);
  f.target.beforeBatch = () => {
    f.target.sqlite.prepare("UPDATE vistos_archive_migration_state SET lease_owner='new-owner',lease_until='2999-01-01T00:00:00.000Z'").run();
  };
  await assert.rejects(() => advance(f, state, 'copy', { limit: 1000 }), codeMatches(/lease|busy|conflict/));
  assert.equal(snapshot(f.target).vistos_source_records.length, 0);
  const checkpoint = f.target.sqlite.prepare('SELECT revision,tables_json,lease_owner FROM vistos_archive_migration_state').get();
  assert.equal(checkpoint.revision, state.revision);
  assert.deepEqual(JSON.parse(checkpoint.tables_json), state.tables);
  assert.equal(checkpoint.lease_owner, 'new-owner', 'a stale request must not release the new owner lease');
  f.target.beforeBatch = null;
  f.target.sqlite.exec('UPDATE vistos_archive_migration_state SET lease_owner=NULL,lease_until=NULL');
  await copied(f, await getVistosArchiveMigrationStatus(f.env));
  assert.deepEqual(snapshot(f.target), snapshot(f.source));
});

test('verification rejects lost rows, extra rows and content edits even when fingerprints are unchanged', async t => {
  for (const mutation of [
    database => database.exec("DELETE FROM vistos_source_records WHERE id='record-2'"),
    database => database.exec("UPDATE vistos_source_records SET fields_json='{\"tampered\":true}' WHERE id='record-2'"),
    database => database.exec("INSERT INTO vistos_sync_seen VALUES ('checkpoint',2,'unexpected','same-fingerprint')")
  ]) {
    const f = fixture(); t.after(() => f.close());
    const state = await copied(f, await begin(f));
    mutation(f.target.sqlite);
    await assert.rejects(() => verified(f, state), codeMatches(/hash|integrity|mismatch|verification|count|changed/));
    const rejected = await getVistosArchiveMigrationStatus(f.env);
    assert.notEqual(rejected.phase, 'ready');
  }
});

test('source changes after copy invalidate verification and approval requires a verified current checkpoint', async t => {
  const f = fixture(); t.after(() => f.close());
  const started = await begin(f);
  await assert.rejects(() => approveVistosArchiveCutover(f.env, { migrationId: MIGRATION_ID, expectedRevision: started.revision, now: QUIET }));
  const state = await copied(f, started);
  f.source.sqlite.exec("UPDATE vistos_source_records SET fields_json='{\"lateWrite\":true}' WHERE id='record-3'");
  await assert.rejects(() => verified(f, state), codeMatches(/hash|integrity|mismatch|verification|changed/));
  const clean = fixture(); t.after(() => clean.close());
  const checked = await verified(clean, await begin(clean));
  await assert.rejects(() => approveVistosArchiveCutover(clean.env, { migrationId: MIGRATION_ID, expectedRevision: checked.revision - 1, now: QUIET }));
  clean.env.VISTOS_PAYMENT_WRITE_ENABLED = 'true';
  await assert.rejects(() => approveVistosArchiveCutover(clean.env, { migrationId: MIGRATION_ID, expectedRevision: checked.revision, now: QUIET }));
  clean.env.VISTOS_PAYMENT_WRITE_ENABLED = 'false';
  const ready = await approveVistosArchiveCutover(clean.env, { migrationId: MIGRATION_ID, expectedRevision: checked.revision, now: QUIET });
  assert.equal(ready.phase, 'ready');
});

test('isolated reads require the exact ready marker and mixed archive batches cannot cross bindings', async t => {
  const f = fixture(); t.after(() => f.close());
  const checked = await verified(f, await begin(f));
  await approveVistosArchiveCutover(f.env, { migrationId: MIGRATION_ID, expectedRevision: checked.revision, now: QUIET });
  const env = { ...f.env, VISTOS_STORAGE_MODE: 'isolated', VISTOS_ARCHIVE_MIGRATION_ID: MIGRATION_ID };
  const integration = createVistosIntegrationDatabase(env);
  f.source.calls.length = 0;
  assert.equal((await integration.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').first()).n, 5);
  assert.equal(f.source.calls.length, 0);
  const wrong = createVistosIntegrationDatabase({ ...env, VISTOS_ARCHIVE_MIGRATION_ID: 'wrong-migration-id' });
  await assert.rejects(() => wrong.prepare('SELECT * FROM vistos_source_records').all());
  await assert.rejects(() => integration.batch([
    integration.prepare('SELECT * FROM vistos_source_records'),
    integration.prepare('SELECT * FROM vehicle_tracking_gps_points')
  ]), error => error instanceof CrossDatabaseQueryError || /cross|database|domain|binding/.test(error.code || ''));
  assert.equal(f.source.calls.length, 0, 'mixed batch must be rejected before either database executes it');
});

test('corrupt migration checkpoints cannot widen table scope or authorize an incomplete manifest', async t => {
  const outside = fixture(); t.after(() => outside.close());
  const started = await begin(outside);
  const corruptTables = structuredClone(started.tables);
  corruptTables[0] = { ...corruptTables[0], name: 'ccs_observations', columns: ['id', 'payload'], keys: ['id'] };
  outside.target.sqlite.prepare('UPDATE vistos_archive_migration_state SET tables_json=?').run(JSON.stringify(corruptTables));
  outside.source.calls.length = 0;
  await assert.rejects(() => advance(outside, started, 'copy'), codeMatches(/checkpoint|manifest|scope|schema/));
  assert.ok(outside.source.calls.every(call => !/ccs_observations/i.test(call.sql)), 'unexpected checkpoint table must never be read');

  const incomplete = fixture(); t.after(() => incomplete.close());
  const checked = await verified(incomplete, await begin(incomplete));
  incomplete.target.sqlite.prepare('UPDATE vistos_archive_migration_state SET tables_json=?').run(JSON.stringify(checked.tables.slice(1)));
  await assert.rejects(() => approveVistosArchiveCutover(incomplete.env, { migrationId: MIGRATION_ID, expectedRevision: checked.revision, now: QUIET }));
  assert.notEqual(incomplete.target.sqlite.prepare('SELECT phase FROM vistos_archive_migration_state').get().phase, 'ready');
  await assert.rejects(() => getVistosArchiveMigrationStatus(incomplete.env), codeMatches(/checkpoint|manifest/));

  const forged = fixture(); t.after(() => forged.close());
  const verifiedState = await verified(forged, await begin(forged));
  await approveVistosArchiveCutover(forged.env, { migrationId: MIGRATION_ID, expectedRevision: verifiedState.revision, now: QUIET });
  forged.target.sqlite.prepare('UPDATE vistos_archive_migration_state SET manifest_hash=?').run('0'.repeat(64));
  const isolated = createVistosIntegrationDatabase({ ...forged.env, VISTOS_STORAGE_MODE: 'isolated', VISTOS_ARCHIVE_MIGRATION_ID: MIGRATION_ID });
  await assert.rejects(() => isolated.prepare('SELECT * FROM vistos_source_records').all());
});

test('first isolated write marks the new archive authoritative and blocks a stale-source rollback', async t => {
  const f = fixture(); t.after(() => f.close());
  const original = snapshot(f.source), checked = await verified(f, await begin(f));
  await approveVistosArchiveCutover(f.env, { migrationId: MIGRATION_ID, expectedRevision: checked.revision, now: QUIET });
  const isolatedEnv = { ...f.env, VISTOS_STORAGE_MODE: 'isolated', VISTOS_ARCHIVE_MIGRATION_ID: MIGRATION_ID };
  const integration = createVistosIntegrationDatabase(isolatedEnv);
  await integration.prepare("UPDATE vistos_source_records SET fingerprint='isolated-update' WHERE id='record-1'").run();
  assert.equal(f.target.sqlite.prepare("SELECT fingerprint FROM vistos_source_records WHERE id='record-1'").get().fingerprint, 'isolated-update');
  assert.deepEqual(snapshot(f.source), original);
  assert.ok((await getVistosArchiveMigrationStatus(f.env)).writesStartedAt);
  const old = createVistosIntegrationDatabase({ ...isolatedEnv, VISTOS_STORAGE_MODE: 'shared' });
  await assert.rejects(() => old.prepare('SELECT * FROM vistos_source_records').all(), codeMatches(/rollback|reconciliation|authoritative/));
});

test('abandoning an incomplete copy preserves its evidence and safely restores the unchanged source authority', async t => {
  const f = fixture(); t.after(() => f.close());
  const original = snapshot(f.source);
  const partial = await advance(f, await begin(f), 'copy');
  assert.equal(partial.tables[0].copiedRows, 2);
  assert.notEqual(partial.tables[0].copyHash, partial.tables[0].verifyHash);
  const copiedData = snapshot(f.target);
  const before = { ...f.target.sqlite.prepare("SELECT * FROM vistos_archive_migration_state WHERE id='active'").get() };
  assert.equal(before.writes_started_at, null);
  const abandon = f.target.sqlite.prepare(`UPDATE vistos_archive_migration_state
    SET phase='abandoned',revision=revision+1,updated_at=?
    WHERE id='active' AND migration_id=? AND phase='copying' AND revision=?
      AND writes_started_at IS NULL AND lease_owner IS NULL AND lease_until IS NULL`);
  const abandonedAt = '2026-12-05T19:04:00.000Z';
  assert.equal(abandon.run(abandonedAt, MIGRATION_ID, before.revision - 1).changes, 0, 'a stale operator read cannot abandon a newer page');
  f.target.sqlite.prepare("UPDATE vistos_archive_migration_state SET lease_owner='running-copy',lease_until=?").run('2026-12-05T19:05:00.000Z');
  assert.equal(abandon.run(abandonedAt, MIGRATION_ID, before.revision).changes, 0, 'an active copy page must finish before abandonment');
  f.target.sqlite.exec('UPDATE vistos_archive_migration_state SET lease_owner=NULL,lease_until=NULL');
  assert.equal(abandon.run(abandonedAt, MIGRATION_ID, before.revision).changes, 1);
  const abandoned = await getVistosArchiveMigrationStatus(f.env);
  assert.equal(abandoned.phase, 'abandoned');
  assert.equal(abandoned.revision, partial.revision + 1);
  assert.deepEqual(abandoned.tables, partial.tables, 'all copied counts, cursors and content hashes remain intact');
  assert.deepEqual({ ...f.target.sqlite.prepare("SELECT * FROM vistos_archive_migration_state WHERE id='active'").get() }, {
    ...before, phase: 'abandoned', revision: before.revision + 1, updated_at: abandonedAt
  });
  assert.deepEqual(snapshot(f.source), original);
  assert.deepEqual(snapshot(f.target), copiedData);

  // Even an accidental later return to copying mode cannot resume this stale
  // snapshot. An idempotent start only reports the terminal state.
  assert.deepEqual(await begin(f), abandoned);
  await assert.rejects(() => beginVistosArchiveMigration(f.env, { migrationId: `${MIGRATION_ID}-new`, now: QUIET }), codeMatches(/migration_exists/));
  for (const phase of ['copy', 'verify']) await assert.rejects(() => advance(f, abandoned, phase), codeMatches(/phase_conflict/));
  await assert.rejects(() => approveVistosArchiveCutover(f.env, {
    migrationId: MIGRATION_ID, expectedRevision: abandoned.revision, now: QUIET
  }), codeMatches(/cutover_not_verified/));
  const isolated = createVistosIntegrationDatabase({ ...f.env, VISTOS_STORAGE_MODE: 'isolated', VISTOS_ARCHIVE_MIGRATION_ID: MIGRATION_ID });
  await assert.rejects(() => isolated.prepare('SELECT * FROM vistos_source_records').all(), codeMatches(/cutover_not_verified/));
  await assert.rejects(() => isolated.prepare("UPDATE vistos_source_records SET fingerprint='forbidden-target-write'").run(), codeMatches(/cutover_not_verified/));

  const shared = createVistosIntegrationDatabase({ ...f.env, VISTOS_STORAGE_MODE: 'shared', VISTOS_JOBS_RUNNER_ENABLED: 'true' });
  assert.equal((await shared.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').first()).n, 5);
  f.source.readOnly = false;
  await shared.prepare("UPDATE vistos_source_records SET fields_json=? WHERE id='record-1'").bind('{"resumed":"source"}').run();
  assert.equal((await shared.prepare("SELECT fields_json FROM vistos_source_records WHERE id='record-1'").first()).fields_json, '{"resumed":"source"}');
  assert.deepEqual(snapshot(f.target), copiedData, 'resumed source writes never alter the non-authoritative partial target');
  assert.deepEqual(await getVistosArchiveMigrationStatus(f.env), abandoned, 'source resumption cannot rewrite or reset the abandoned checkpoint');
});

test('a 100-statement isolated write batch validates its marker only once', async t => {
  const f = fixture(); t.after(() => f.close());
  const state = await verified(f, await begin(f));
  await approveVistosArchiveCutover(f.env, { migrationId: MIGRATION_ID, expectedRevision: state.revision, now: QUIET });
  const db = createVistosIntegrationDatabase({ ...f.env, VISTOS_STORAGE_MODE: 'isolated', VISTOS_ARCHIVE_MIGRATION_ID: MIGRATION_ID });
  f.target.calls.length = 0; f.source.calls.length = 0;
  await db.batch(Array.from({ length: 100 }, (_, index) => db.prepare('UPDATE vistos_source_records SET fingerprint=? WHERE id=?').bind(`batch-${index}`, 'record-1')));
  const markerReads = f.target.calls.filter(call => /^SELECT\b.*\bFROM\s+vistos_archive_migration_state\b/is.test(call.sql));
  assert.equal(markerReads.length, 1, 'readiness validation must not add one D1 query per business statement');
  assert.equal(f.target.calls.filter(call => /UPDATE\s+vistos_archive_migration_state\s+SET\s+writes_started_at/i.test(call.sql)).length, 1);
  assert.equal(f.target.sqlite.prepare("SELECT fingerprint FROM vistos_source_records WHERE id='record-1'").get().fingerprint, 'batch-99');
  assert.equal(f.source.calls.length, 0);
});

test('migration API bounds page count and stops multi-page work after its server time budget', async t => {
  const f = fixture(); t.after(() => f.close());
  const insert = f.source.sqlite.prepare(`INSERT INTO vistos_source_records
    (id,installation,entity,source_id,fields_json,fingerprint,received_at,mapping_version)
    VALUES (?,'test','ServiceList',?,'{}','small','2026-01-01','fixture-v1')`);
  for (let index = 0; index < 30; index++) insert.run(`api-${String(index).padStart(3, '0')}`, `api-${index}`);
  let state = await beginVistosArchiveMigration(f.env, { migrationId: MIGRATION_ID, now: '2000-01-01T00:00:00.000Z' });
  const request = body => {
    const request = new Request('https://smart-odpady.ai/api/integrations/vistos/archive-migration', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://smart-odpady.ai' }, body: JSON.stringify(body)
    });
    bindSmartConnectorActor(request, { userId: 'storage-admin', scopes: ['smart:read', 'smart:write'] });
    return request;
  };
  const post = input => onRequestPost({ env: f.env, request: request({ action: 'copy-page', migrationId: MIGRATION_ID, expectedRevision: state.revision, limit: 1, ...input }) });
  for (const database of [f.core, f.source, f.target, f.audit]) database.calls.length = 0;
  const response = await post({ maxPages: 50 });
  assert.equal(response.status, 200);
  state = await response.json();
  assert.equal(state.revision, 50);
  assert.equal(state.tables.find(table => table.name === 'vistos_source_records').copiedRows, 35);
  assert.ok(state.tables.every(table => table.expectedRows !== null), 'the request must traverse all nine tables, including empty-table transitions');
  const sqlCount = [f.core, f.source, f.target, f.audit].reduce((count, database) => count + database.calls.length, 0);
  assert.ok(sqlCount <= 650, `all endpoint SQL, including authorization and guards, must fit the conservative page budget: ${sqlCount}`);
  assert.ok(sqlCount + 200 <= 850, 'the request must also leave the full authentication/connector/error reserve below 900');
  assert.equal((await post({ maxPages: 51 })).status, 400);
  assert.equal((await post({ limit: 1001 })).status, 400);
  assert.equal((await getVistosArchiveMigrationStatus(f.env)).revision, state.revision);
  state = await advance(f, state, 'copy');
  assert.equal(state.phase, 'copied');
  let ticks = 0;
  t.mock.method(Date, 'now', () => Date.parse('2026-12-05T20:00:00.000Z') + ticks++ * 8000);
  const bounded = await post({ action: 'verify-page', maxPages: 50 });
  assert.equal(bounded.status, 200);
  const next = await bounded.json();
  assert.equal(next.phase, 'verifying', 'the phase must still have work when the time budget stops this request');
  assert.equal(next.revision, state.revision + 1, 'elapsed server time must stop the loop after its current atomic page');
});

test('migration API authorizes before database work and cannot bypass quiescence through client-supplied time', async t => {
  const f = fixture(); t.after(() => f.close());
  const request = (method, body, authenticated = true) => {
    const request = new Request('https://smart-odpady.ai/api/integrations/vistos/archive-migration', {
      method, headers: { 'Content-Type': 'application/json', Origin: 'https://smart-odpady.ai' },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {})
    });
    if (authenticated) bindSmartConnectorActor(request, { userId: 'storage-admin', scopes: ['smart:read', 'smart:write'] });
    return request;
  };
  assert.equal((await onRequestGet({ env: f.env, request: request('GET', null, false) })).status, 401);
  f.core.sqlite.exec("UPDATE users SET role='readonly'");
  assert.equal((await onRequestPost({ env: f.env, request: request('POST', { action: 'start', migrationId: MIGRATION_ID }) })).status, 403);
  assert.equal(f.target.calls.length, 0);
  assert.equal(f.source.calls.length, 0);
  f.core.sqlite.exec("UPDATE users SET role='admin'");
  const startedResponse = await onRequestPost({ env: f.env, request: request('POST', { action: 'start', migrationId: MIGRATION_ID }) });
  assert.equal(startedResponse.ok, true);
  const state = await getVistosArchiveMigrationStatus(f.env);
  const tooEarly = await onRequestPost({ env: f.env, request: request('POST', { action: 'copy-page', migrationId: MIGRATION_ID, expectedRevision: state.revision, limit: 2, now: '2999-01-01T00:00:00Z' }) });
  assert.equal(tooEarly.ok, false);
  assert.equal(snapshot(f.target).vistos_source_records.length, 0);
});

test('a fresh migration after abandonment uses a new empty target and preserves the old manifest and partial copy', async t => {
  const f=fixture();t.after(()=>f.close());
  const partial=await advance(f,await begin(f),'copy');
  const abandon=f.target.sqlite.prepare(`UPDATE vistos_archive_migration_state
    SET phase='abandoned',revision=revision+1,updated_at=?
    WHERE id='active' AND migration_id=? AND phase='copying' AND revision=?
      AND writes_started_at IS NULL AND lease_owner IS NULL AND lease_until IS NULL`);
  assert.equal(abandon.run('2026-12-05T19:04:00.000Z',MIGRATION_ID,partial.revision).changes,1);
  const oldState=await getVistosArchiveMigrationStatus(f.env),oldCopy=snapshot(f.target);
  const oldControl={...f.target.sqlite.prepare("SELECT * FROM vistos_archive_migration_state WHERE id='active'").get()};
  // Shared source legitimately changed after the old snapshot was abandoned.
  f.source.sqlite.prepare("UPDATE vistos_source_records SET fields_json=? WHERE id='record-1'").run('{"fresh":"current source"}');
  f.source.sqlite.prepare(`INSERT INTO vistos_source_records
    (id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version)
    VALUES('record-6','test','ServiceList','6','1','{}','new-record','2026-12-05T19:05:00Z','fixture-v1')`).run();
  const freshSource=snapshot(f.source),newId=MIGRATION_ID+'-fresh';
  await assert.rejects(()=>beginVistosArchiveMigration(f.env,{migrationId:newId,now:START}),codeMatches(/migration_exists/));
  for(const phase of ['copy','verify'])await assert.rejects(()=>advance(f,oldState,phase),codeMatches(/phase_conflict/));
  const nonempty=new TestD1('nonempty-new-target'),fresh=new TestD1('fresh-new-target');
  t.after(()=>{nonempty.sqlite.close();fresh.sqlite.close();});
  for(const target of [nonempty,fresh])target.sqlite.exec(targetSchema);
  nonempty.sqlite.prepare(`INSERT INTO vistos_source_records
    (id,installation,entity,source_id,fields_json,fingerprint,received_at,mapping_version)
    VALUES('unexpected','test','ServiceList','99','{}','x','2026-12-05','fixture-v1')`).run();
  await assert.rejects(()=>beginVistosArchiveMigration({...f.env,DB_VISTOS_ARCHIVE:nonempty},{migrationId:newId,now:START}),codeMatches(/target_not_empty/));
  assert.equal(nonempty.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').get().n,1);
  const env={...f.env,DB_VISTOS_ARCHIVE:fresh},start='2026-12-05T19:10:00.000Z',quiet='2026-12-05T19:13:01.000Z';
  let state=await beginVistosArchiveMigration(env,{migrationId:newId,now:start});
  assert.equal(state.migrationId,newId);assert.notEqual(state.migrationId,oldState.migrationId);
  assert.equal(state.revision,0);assert.ok(state.tables.every(table=>table.copiedRows===0&&table.verifiedRows===0));
  for(let pages=0;state.phase==='copying';pages++){
    assert.ok(pages<100);state=await advanceVistosArchiveMigration(env,{migrationId:newId,expectedRevision:state.revision,phase:'copy',limit:2,now:quiet});
  }
  for(let pages=0;['copied','verifying'].includes(state.phase);pages++){
    assert.ok(pages<100);state=await advanceVistosArchiveMigration(env,{migrationId:newId,expectedRevision:state.revision,phase:'verify',limit:2,now:quiet});
  }
  assert.equal(state.phase,'verified');
  assert.equal(state.tables.find(table=>table.name==='vistos_source_records').expectedRows,6);
  assert.ok(state.tables.every(table=>table.copyHash===table.verifyHash&&table.copiedRows===table.verifiedRows));
  await assert.rejects(()=>approveVistosArchiveCutover(env,{migrationId:MIGRATION_ID,expectedRevision:state.revision,now:quiet}),codeMatches(/migration_not_found/));
  state=await approveVistosArchiveCutover(env,{migrationId:newId,expectedRevision:state.revision,now:quiet});
  assert.equal(state.phase,'ready');
  assert.deepEqual(snapshot(fresh),freshSource,'new generation uses current source rows, never the stale partial target');
  assert.deepEqual(snapshot(f.source),freshSource,'copy and verify never mutate the authoritative source');
  assert.deepEqual(snapshot(f.target),oldCopy,'abandoned data remains available for review');
  assert.deepEqual(await getVistosArchiveMigrationStatus(f.env),oldState,'abandoned hashes, cursor, revision and marker stay unchanged');
  assert.deepEqual({...f.target.sqlite.prepare("SELECT * FROM vistos_archive_migration_state WHERE id='active'").get()},oldControl,'all abandoned control columns, including lease owner and updated_at, stay unchanged');
  const isolated=createVistosIntegrationDatabase({...env,VISTOS_STORAGE_MODE:'isolated',VISTOS_ARCHIVE_MIGRATION_ID:newId});
  assert.equal((await isolated.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').first()).n,6);
});

function overflowFixtureValue() {
  // The astral character straddles the first BLOB slice. All content is synthetic.
  return JSON.stringify({text:'a'.repeat(VISTOS_CHUNK_BYTES-10)+'🚛'+'ž'.repeat(900000)+'x'.repeat(100000)+'"\0\\\n'});
}
function seedOverflow(f, id = 'record-3') {
  const value = overflowFixtureValue();
  f.source.sqlite.prepare('UPDATE vistos_source_records SET fields_json=? WHERE id=?').run(value,id);
  assert.ok(new TextEncoder().encode(value).byteLength > 2_000_000);
  return value;
}
async function logicalHash(rows, columns, initial = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855') {
  const digest = async value => [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  let result = initial;
  for (const row of rows) result = await digest(result+'\n'+await digest(JSON.stringify(columns.map(column=>row[column]))));
  return result;
}

test('oversized source fields resume the existing logical hash with bounded physical chunks and exact Unicode bytes', async t => {
  const f=fixture();t.after(()=>f.close());
  const original=seedOverflow(f), before=snapshot(f.source), columns=f.source.sqlite.prepare('PRAGMA table_info(vistos_source_records)').all().map(row=>row.name);
  let state=await advance(f,await begin(f),'copy');
  const prefix=state.tables[0].copyHash;
  assert.equal(state.tables[0].copiedRows,2);
  assert.equal(prefix,await logicalHash(before.vistos_source_records.slice(0,2),columns));
  for(const db of [f.core,f.source,f.target,f.audit])db.calls.length=0;
  state=await advance(f,state,'copy',{limit:1000});
  assert.equal(state.tables[0].copiedRows,3);
  assert.equal(state.tables[0].copyHash,await logicalHash(before.vistos_source_records.slice(2,3),columns,prefix));
  assert.equal(state.tables[0].copyOverflowRows,1);
  const physical=f.target.sqlite.prepare("SELECT * FROM vistos_source_records WHERE id='record-3'").get();
  const marker=sourceOverflowMarker(physical.fields_json);
  assert.equal(marker.recordId,'record-3');
  assert.equal(await hydrateVistosFieldsValue(f.target,physical.fields_json,{id:physical.id,installation:physical.installation}),original);
  const chunks=f.target.sqlite.prepare('SELECT *,length(payload) AS bytes FROM vistos_source_field_chunks ORDER BY chunk_index').all();
  assert.equal(chunks.length,marker.chunkCount);
  assert.ok(chunks.every(row=>row.bytes<=VISTOS_CHUNK_BYTES));
  assert.ok(f.source.calls.some(call=>call.sql.includes('NULL AS fields_json')));
  const sourceSlices=f.source.calls.filter(call=>call.sql.includes('substr(CAST(records.fields_json AS BLOB)'));
  assert.ok(sourceSlices.length>1&&sourceSlices.length<=4);
  assert.ok(sourceSlices.every(call=>JSON.parse(call.values[2]).length<=4));
  const pageSql=[f.core,f.source,f.target,f.audit].reduce((count,db)=>count+db.calls.length,0);
  assert.ok(pageSql<=36,'the overflow page stays inside its conservative SQL reserve');
  for(const call of f.target.calls)for(const value of call.values){
    if(typeof value==='string')assert.ok(new TextEncoder().encode(value).byteLength<=2_000_000);
    if(value instanceof Uint8Array)assert.ok(value.byteLength<=VISTOS_CHUNK_BYTES);
  }
  state=await verified(f,await copied(f,state));
  assert.equal(state.tables[0].verifyOverflowRows,1);
  assert.equal(state.tables[0].copyOverflowHash,state.tables[0].verifyOverflowHash);
  assert.equal(state.tables[0].copyHash,await logicalHash(before.vistos_source_records,columns));
  const ready=await approveVistosArchiveCutover(f.env,{migrationId:MIGRATION_ID,expectedRevision:state.revision,now:QUIET});
  assert.equal(ready.phase,'ready');
  assert.deepEqual(snapshot(f.source),before,'neither large source bytes nor prior source rows are rewritten');
  assert.equal(f.target.sqlite.prepare("SELECT fields_json FROM vistos_source_records WHERE id='record-1'").get().fields_json,before.vistos_source_records[0].fields_json);
});

test('missing, corrupt and wholly removed chunks fail verification and cutover without advancing state', async t => {
  for(const mutation of [
    "DELETE FROM vistos_source_field_chunks WHERE chunk_index=0",
    "UPDATE vistos_source_field_chunks SET payload=zeroblob(length(payload)) WHERE chunk_index=0",
    "UPDATE vistos_source_field_chunks SET installation='foreign' WHERE chunk_index=0"
  ]){
    const f=fixture();t.after(()=>f.close());seedOverflow(f);
    let state=await copied(f,await begin(f));
    f.target.sqlite.exec(mutation);
    state=await advance(f,state,'verify',{limit:2});
    const before=state.revision;
    await assert.rejects(()=>advance(f,state,'verify',{limit:1000}),codeMatches(/overflow|checksum/));
    assert.equal((await getVistosArchiveMigrationStatus(f.env)).revision,before);
  }
  const f=fixture();t.after(()=>f.close());seedOverflow(f);
  const state=await verified(f,await begin(f));
  f.target.sqlite.exec('DELETE FROM vistos_source_field_chunks');
  await assert.rejects(()=>approveVistosArchiveCutover(f.env,{migrationId:MIGRATION_ID,expectedRevision:state.revision,now:QUIET}),codeMatches(/overflow_proof/));
  const after=await getVistosArchiveMigrationStatus(f.env);
  assert.equal(after.phase,'verified');assert.equal(after.revision,state.revision);
});

test('chunk batch failure and stale lease publish neither a pointer nor a checkpoint', async t => {
  const f=fixture();t.after(()=>f.close());seedOverflow(f);
  let state=await advance(f,await begin(f),'copy',{limit:2});
  const before=state;
  f.target.failWrite=(sql,values)=>/INSERT INTO vistos_source_field_chunks/.test(sql)&&values[3]===1;
  await assert.rejects(()=>advance(f,state,'copy',{limit:1000}),/injected_target_failure/);
  assert.equal(f.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_field_chunks').get().n,0);
  assert.equal(f.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').get().n,2);
  assert.deepEqual((await getVistosArchiveMigrationStatus(f.env)).tables,before.tables);
  f.target.failWrite=null;
  f.target.beforeBatch=()=>{f.target.beforeBatch=null;f.target.sqlite.prepare("UPDATE vistos_archive_migration_state SET lease_owner='other-owner' WHERE id='active'").run();};
  await assert.rejects(()=>advance(f,state,'copy',{limit:1000}),codeMatches(/lease_lost/));
  assert.equal(f.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_field_chunks').get().n,0);
  assert.equal((await getVistosArchiveMigrationStatus(f.env)).revision,before.revision);
  f.target.sqlite.exec("UPDATE vistos_archive_migration_state SET lease_owner=NULL,lease_until=NULL WHERE id='active'");
  state=await advance(f,state,'copy',{limit:1000});
  assert.equal(state.tables[0].copiedRows,3);
  assert.equal(state.tables[0].copyOverflowRows,1);
});

test('marker-looking source data is escaped once and never loads another record payload', async t => {
  const f=fixture();t.after(()=>f.close());
  const original=JSON.stringify({$vistosFields:2,storage:'d1-chunks-v1',recordId:'record-2',installation:'test',sha256:'a'.repeat(64),byteLength:1,chunkCount:1});
  f.source.sqlite.prepare("UPDATE vistos_source_records SET fields_json=? WHERE id='record-1'").run(original);
  const copying=createVistosIntegrationDatabase(f.env);
  assert.equal((await copying.prepare("SELECT fields_json FROM vistos_source_records WHERE id='record-1'").first()).fields_json,original);
  const state=await verified(f,await begin(f));
  await approveVistosArchiveCutover(f.env,{migrationId:MIGRATION_ID,expectedRevision:state.revision,now:QUIET});
  const physical=f.target.sqlite.prepare("SELECT fields_json FROM vistos_source_records WHERE id='record-1'").get().fields_json;
  assert.equal(sourceOverflowMarker(physical).recordId,'record-1');
  f.target.calls.length=0;
  const db=createVistosIntegrationDatabase({...f.env,VISTOS_STORAGE_MODE:'isolated',VISTOS_ARCHIVE_MIGRATION_ID:MIGRATION_ID});
  assert.equal(await db.prepare("SELECT fields_json FROM vistos_source_records WHERE id='record-1'").first('fields_json'),original);
  assert.equal(f.target.calls.filter(call=>call.sql.includes('FROM vistos_source_field_chunks')).some(call=>call.values[0]==='record-2'),false);
  assert.throws(()=>decodeSourceFields(physical),/vistos_field_storage_invalid/,'an unhydrated marker cannot look like empty legacy evidence');
});

test('unsupported large non-field columns and altered chunk schema are rejected before writes', async t => {
  const f=fixture();t.after(()=>f.close());
  f.source.sqlite.prepare("UPDATE vistos_source_records SET customer=? WHERE id='record-1'").run('x'.repeat(2_100_000));
  const state=await begin(f);
  await assert.rejects(()=>advance(f,state,'copy',{limit:1000}),codeMatches(/row_too_large/));
  assert.equal((await getVistosArchiveMigrationStatus(f.env)).revision,state.revision);
  assert.equal(f.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_field_chunks').get().n,0);

  const changed=fixture();t.after(()=>changed.close());seedOverflow(changed,'record-1');
  const initial=await begin(changed);
  changed.target.sqlite.exec('ALTER TABLE vistos_source_field_chunks ADD COLUMN unexpected TEXT');
  await assert.rejects(()=>advance(changed,initial,'copy',{limit:1000}),codeMatches(/overflow_schema_invalid/));
  assert.equal((await getVistosArchiveMigrationStatus(changed.env)).revision,initial.revision);
  assert.equal(changed.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').get().n,0);
});

test('verified readback stores new large fields atomically and a losing CAS leaves no chunks', async t => {
  const f=fixture();t.after(()=>f.close());
  f.source.sqlite.exec("UPDATE vistos_source_records SET fields_json='{}'");
  const checked=await verified(f,await begin(f));
  await approveVistosArchiveCutover(f.env,{migrationId:MIGRATION_ID,expectedRevision:checked.revision,now:QUIET});
  const db=createVistosIntegrationDatabase({...f.env,VISTOS_STORAGE_MODE:'isolated',VISTOS_ARCHIVE_MIGRATION_ID:MIGRATION_ID});
  const contract={revision:'overflow-test-v1',companyIds:['1'],entities:{ServiceList:{fixedCompanyId:'1',verifiedFields:['Number'],numberField:'Number'}}};
  const text='🚛'.repeat(525000),row={Id:'1',Number:'synthetic',Description:text,Modified:'2026-12-10T00:00:00'};
  const result=await persistVerifiedSourceReadback(db,'test','ServiceList',row,contract);
  assert.equal(result.status,'stored');
  const current=await db.prepare("SELECT * FROM vistos_source_records WHERE id='record-1'").first();
  assert.equal(decodeSourceFields(current.fields_json).Description.value,text);
  const physical=f.target.sqlite.prepare("SELECT fields_json FROM vistos_source_records WHERE id='record-1'").get().fields_json;
  assert.ok(sourceOverflowMarker(physical));
  const before=f.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_field_chunks').get().n;
  f.target.beforeBatch=()=>{f.target.beforeBatch=null;f.target.sqlite.exec("UPDATE vistos_source_records SET fingerprint='concurrent-revision' WHERE id='record-1'");};
  const lost=await persistVerifiedSourceReadback(db,'test','ServiceList',{...row,Description:text+'changed',Modified:'2026-12-11T00:00:00'},contract);
  assert.equal(lost.status,'revision_changed');
  assert.equal(f.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_field_chunks').get().n,before);
  assert.equal(f.target.sqlite.prepare("SELECT fields_json FROM vistos_source_records WHERE id='record-1'").get().fields_json,physical);
  assert.equal(f.source.sqlite.prepare("SELECT fields_json FROM vistos_source_records WHERE id='record-1'").get().fields_json,'{}');
});

test('a chunk storage request in shared mode fails before touching auxiliary storage', async t => {
  const f=fixture();t.after(()=>f.close());
  const row=f.source.sqlite.prepare("SELECT * FROM vistos_source_records WHERE id='record-1'").get();
  row.fields_json=overflowFixtureValue();
  const columns=f.source.sqlite.prepare('PRAGMA table_info(vistos_source_records)').all().map(column=>column.name);
  const db=createVistosIntegrationDatabase({...f.env,VISTOS_STORAGE_MODE:'shared'});
  await assert.rejects(()=>prepareVistosSourceStorage(db,row,{columns,guardSql:'1',allowOverflow:db.supportsVistosSourceOverflow}),codeMatches(/storage_required/));
  assert.equal(f.source.calls.some(call=>/vistos_source_field_chunks/.test(call.sql)),false);
});

test('multi-page overflow work stops before its SQL reserve while retaining an acknowledged cursor', async t => {
  const f=fixture();t.after(()=>f.close());
  const collision='{"$vistosFields":2,"note":"synthetic original, not a storage pointer"}';
  f.source.sqlite.prepare('UPDATE vistos_source_records SET fields_json=?').run(collision);
  const insert=f.source.sqlite.prepare("INSERT INTO vistos_source_records(id,installation,entity,source_id,fields_json,fingerprint,received_at,mapping_version) VALUES (?,'test','ServiceList',?,?,'fixture','2026-01-01','fixture-v1')");
  for(let index=0;index<30;index++)insert.run('budget-'+String(index).padStart(3,'0'),'budget-'+index,collision);
  const state=await beginVistosArchiveMigration(f.env,{migrationId:MIGRATION_ID,now:'2000-01-01T00:00:00Z'});
  const request=new Request('https://smart-odpady.ai/api/integrations/vistos/archive-migration',{method:'POST',
    headers:{'Content-Type':'application/json',Origin:'https://smart-odpady.ai'},
    body:JSON.stringify({action:'copy-page',migrationId:MIGRATION_ID,expectedRevision:state.revision,limit:1,maxPages:50})});
  bindSmartConnectorActor(request,{userId:'storage-admin',scopes:['smart:read','smart:write']});
  for(const db of [f.core,f.source,f.target,f.audit])db.calls.length=0;
  const response=await onRequestPost({env:f.env,request});
  assert.equal(response.status,200);
  const next=await response.json();
  assert.equal(next.phase,'copying');
  assert.equal(next.revision,19);
  assert.equal(next.tables[0].copiedRows,19);
  assert.equal(next.tables[0].copyOverflowRows,19);
  const sqlCount=[f.core,f.source,f.target,f.audit].reduce((count,db)=>count+db.calls.length,0);
  assert.ok(sqlCount+200<900);
  assert.equal((await getVistosArchiveMigrationStatus(f.env)).revision,next.revision);
});


async function overflowAdapterFixture(t) {
  const f = fixture(); t.after(() => f.close());
  const state = await verified(f, await begin(f));
  await approveVistosArchiveCutover(f.env, { migrationId: MIGRATION_ID, expectedRevision: state.revision, now: QUIET });
  const env = { ...f.env, VISTOS_STORAGE_MODE: 'isolated', VISTOS_ARCHIVE_MIGRATION_ID: MIGRATION_ID };
  const db = createVistosIntegrationDatabase(env);
  const original = { ...f.target.sqlite.prepare('SELECT * FROM vistos_source_records WHERE id=?').get('record-1') };
  const exact = JSON.stringify({ payload: 'ě😀"\\'.repeat(230000), absent: null, number: '0001.2300' });
  assert.ok(new TextEncoder().encode(exact).byteLength > 2_000_000);
  const record = { ...original, fields_json: exact };
  const stored = await prepareVistosSourceStorage(db, record, { columns: Object.keys(record), guardSql: '1', guardValues: [], allowOverflow: true });
  assert.ok(stored.marker);
  await db.batch([...stored.statements, db.prepare('UPDATE vistos_source_records SET fields_json=? WHERE id=?').bind(stored.record.fields_json, record.id)]);
  return { f, db, exact, record, stored, sourceCalls: f.source.calls.length };
}

test("isolated overflow reads hydrate first, all, run, raw and batch without changing public columns or metadata", async t=>{
   const {f,db,exact,record,sourceCalls}=await overflowAdapterFixture(t);
   assert.equal(db.supportsVistosSourceOverflow,true);
   assert.equal(typeof db.assertVistosSourceChunkSchema,'function');
   await db.assertVistosSourceChunkSchema();
   const query='SELECT * FROM vistos_source_records WHERE id=? ORDER BY source_id,id';
   assert.deepEqual(await db.prepare(query).bind(record.id).first(),record);
   assert.equal(await db.prepare(query).bind(record.id).first('fields_json'),exact);
   const all=await db.prepare(query).bind(record.id).all();
   assert.deepEqual(all.results,[record]);
   assert.equal(all.meta.size_after,f.target.sizeBytes);
   const run=await db.prepare(query).bind(record.id).run();
   assert.deepEqual(run.results,[record]);
   assert.equal(run.meta.size_after,f.target.sizeBytes);
   const aliased='SELECT number,fields_json AS evidence FROM vistos_source_records WHERE id=?';
   assert.deepEqual(await db.prepare(aliased).bind(record.id).raw(),[[record.number,exact]]);
   assert.deepEqual(await db.prepare(aliased).bind(record.id).raw({columnNames:true}),[['number','evidence'],[record.number,exact]]);
   assert.equal(await db.prepare('SELECT fields_json AS evidence FROM vistos_source_records WHERE id=?').bind(record.id).first('evidence'),exact);
   assert.equal((await db.prepare('SELECT fields_json AS "from" FROM vistos_source_records WHERE id=?').bind(record.id).first()).from,exact);
   const collision=await db.prepare('SELECT fields_json AS "__vistos_overflow_id_0" FROM vistos_source_records WHERE id=?').bind(record.id).first();
   assert.deepEqual(collision,{__vistos_overflow_id_0:exact});
   const joined=await db.prepare('SELECT r.* FROM vistos_source_records r LEFT JOIN vistos_execution_checks c ON c.job_id=r.id WHERE r.id=? ORDER BY c.checked_at,r.id').bind(record.id).first();
   assert.deepEqual(joined,record);
   const batch=await db.batch([
     db.prepare(aliased).bind(record.id),
     db.prepare('UPDATE vistos_source_records SET mapping_version=mapping_version WHERE id=?').bind(record.id)
   ]);
   assert.deepEqual(batch[0].results,[{number:record.number,evidence:exact}]);
   assert.equal(batch.at(-1).meta.changes,1);
   assert.equal(f.source.calls.length,sourceCalls,'isolated hydration never queries the source');
 });

test("shared and copying preserve source marker-looking text and reject auxiliary reads and writes before source SQL", async t=>{
   const f=fixture();t.after(()=>f.close());
   const marker=JSON.stringify({$vistosFields:2,storage:'d1-chunks-v1',recordId:'another-record',installation:'test',sha256:'0'.repeat(64),byteLength:1,chunkCount:1});
   f.source.sqlite.prepare('UPDATE vistos_source_records SET fields_json=? WHERE id=?').run(marker,'record-1');
   for(const mode of ['shared','copying']){
     const db=createVistosIntegrationDatabase({...f.env,VISTOS_STORAGE_MODE:mode});
     assert.equal(db.supportsVistosSourceOverflow,false);
     assert.equal(db.assertVistosSourceChunkSchema,undefined);
     assert.equal((await db.prepare('SELECT fields_json FROM vistos_source_records WHERE id=?').bind('record-1').first()).fields_json,marker);
     const before=f.source.calls.length;
     await assert.rejects(()=>db.prepare('SELECT record_id FROM vistos_source_field_chunks LIMIT 1').all(),codeMatches(/vistos_source_overflow_requires_isolated/));
     await assert.rejects(()=>db.batch([
       db.prepare('INSERT INTO vistos_source_field_chunks(record_id,installation,fields_sha256,chunk_index,payload) VALUES(?,?,?,?,?)').bind('record-1','test','0'.repeat(64),0,new Uint8Array([1])),
       db.prepare('UPDATE vistos_source_records SET fields_json=? WHERE id=?').bind(marker,'record-1')
     ]),codeMatches(/vistos_source_overflow_requires_isolated|vistos_archive_source_frozen/));
     assert.equal(f.source.calls.length,before,'auxiliary guard cannot be skipped by mixed-batch check deduplication');
   }
 });

test("unsupported overflow projections and physical JSON predicates fail closed before any database read", async t=>{
   const f=fixture();t.after(()=>f.close());
   const db=createVistosIntegrationDatabase({...f.env,VISTOS_STORAGE_MODE:'isolated',VISTOS_ARCHIVE_MIGRATION_ID:MIGRATION_ID});
   for(const sql of [
     'SELECT DISTINCT fields_json FROM vistos_source_records',
     "SELECT json_extract(fields_json,'$.payload') FROM vistos_source_records",
     "SELECT COUNT(*) FROM vistos_source_records WHERE json_extract(fields_json,'$.payload')=?",
     'SELECT id FROM vistos_source_records ORDER BY fields_json',
     'SELECT fields_json AS payload FROM vistos_source_records WHERE payload=?',
     'SELECT fields_json FROM vistos_source_records ORDER BY 1',
     'SELECT fields_json FROM vistos_source_records UNION SELECT fields_json FROM vistos_source_records',
     'SELECT fields_json FROM (SELECT * FROM vistos_source_records)',
     'SELECT (SELECT fields_json FROM vistos_source_records WHERE id=?) AS payload',
     'SELECT * FROM vistos_source_records r JOIN vistos_execution_checks c ON c.job_id=r.id',
     'SELECT fields_json AS payload,fields_json AS payload FROM vistos_source_records',
     'WITH r AS (SELECT * FROM vistos_source_records) SELECT fields_json FROM r',
     'UPDATE vistos_source_records SET fields_json=? WHERE id=? RETURNING fields_json'
   ]){
     assert.throws(()=>db.prepare(sql),codeMatches(/vistos_source_overflow_projection_unsupported/),sql);
   }
   assert.equal(f.source.calls.length,0);
   assert.equal(f.target.calls.length,0);
 });

test("projected fields cannot hydrate a marker that points at another source record", async t=>{
   const {f,db,stored}=await overflowAdapterFixture(t);
   const marker={...JSON.parse(stored.record.fields_json),recordId:'record-2'};
   f.target.sqlite.prepare('UPDATE vistos_source_records SET fields_json=? WHERE id=?').run(JSON.stringify(marker),'record-1');
   await assert.rejects(()=>db.prepare('SELECT fields_json AS evidence FROM vistos_source_records WHERE id=?').bind('record-1').first('evidence'),codeMatches(/overflow|identity|marker/));
   await assert.rejects(()=>db.prepare('SELECT fields_json AS evidence FROM vistos_source_records WHERE id=?').bind('record-1').raw({columnNames:true}),codeMatches(/overflow|identity|marker/));
 });

test('oversized non-text source fields cannot be coerced into a logical text value', async t => {
  const f=fixture();t.after(()=>f.close());
  f.source.sqlite.prepare("UPDATE vistos_source_records SET fields_json=? WHERE id='record-1'").run(new Uint8Array(2_100_000));
  const state=await begin(f);
  await assert.rejects(()=>advance(f,state,'copy',{limit:1000}),codeMatches(/value_unsupported/));
  assert.equal((await getVistosArchiveMigrationStatus(f.env)).revision,state.revision);
  assert.equal(f.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_records').get().n,0);
  assert.equal(f.target.sqlite.prepare('SELECT COUNT(*) AS n FROM vistos_source_field_chunks').get().n,0);
});

test('auxiliary chunks cannot cross CORE or AUDIT in a query or batch', async t => {
  const f=fixture();t.after(()=>f.close());
  const db=createVistosIntegrationDatabase({...f.env,VISTOS_STORAGE_MODE:'isolated',VISTOS_ARCHIVE_MIGRATION_ID:MIGRATION_ID});
  for(const sql of [
    'SELECT c.record_id FROM vistos_source_field_chunks c JOIN users u ON u.id=c.record_id',
    'SELECT c.record_id FROM vistos_source_field_chunks c JOIN vistos_sync_runs r ON r.id=c.record_id'
  ])assert.throws(()=>db.prepare(sql),CrossDatabaseQueryError);
  for(const sql of ['SELECT id FROM users','SELECT id FROM vistos_sync_runs']){
    await assert.rejects(()=>db.batch([
      db.prepare('SELECT record_id FROM vistos_source_field_chunks LIMIT 1'),
      db.prepare(sql)
    ]),CrossDatabaseQueryError);
  }
  assert.equal([f.source,f.target,f.core,f.audit].reduce((count,database)=>count+database.calls.length,0),0);
});


async function storeAnotherAdapterOverflow(f, db, exact) {
  const record = { ...f.target.sqlite.prepare('SELECT * FROM vistos_source_records WHERE id=?').get('record-2'), fields_json: exact };
  const stored = await prepareVistosSourceStorage(db, record, {columns:Object.keys(record), guardSql:'1', guardValues:[], allowOverflow:true});
  await db.batch([...stored.statements, db.prepare('UPDATE vistos_source_records SET fields_json=? WHERE id=?').bind(stored.record.fields_json,record.id)]);
}

function adapterChunkReads(f) {
  return f.target.calls.filter(call => /^\s*SELECT\b/i.test(call.sql) && /\bFROM\s+vistos_source_field_chunks\b/i.test(call.sql));
}

test("overflow adapter rejects aggregate all, run, raw, projected first and batch budgets before reading any chunk", async t=>{
    const {f,db,exact}=await overflowAdapterFixture(t);
    await storeAnotherAdapterOverflow(f,db,exact);
    const select=()=>db.prepare('SELECT * FROM vistos_source_records WHERE id IN (?,?) ORDER BY id').bind('record-1','record-2');
    const operations=[
      ()=>select().all(),
      ()=>select().run(),
      ()=>select().raw(),
      ()=>select().raw({columnNames:true}),
      ()=>db.prepare('SELECT fields_json AS first_fields,fields_json AS second_fields FROM vistos_source_records WHERE id=?').bind('record-1').first(),
      ()=>db.prepare('SELECT fields_json AS first_fields,fields_json AS second_fields FROM vistos_source_records WHERE id=?').bind('record-1').first('first_fields'),
      ()=>db.batch([
        db.prepare('SELECT fields_json AS evidence FROM vistos_source_records WHERE id=?').bind('record-1'),
        db.prepare('SELECT fields_json AS evidence FROM vistos_source_records WHERE id=?').bind('record-2')
      ])
    ];
    for(const operation of operations){
      f.target.calls.length=0;
      await assert.rejects(operation,codeMatches(/vistos_source_overflow_read_budget_exceeded/));
      assert.equal(adapterChunkReads(f).length,0,'the whole operation is preflighted before its first chunk read');
    }
  });

test("overflow adapter includes ordinary UTF-8 rows and nonprojected SELECT results in the batch budget", async t=>{
    const {f,db}=await overflowAdapterFixture(t);
    const ordinary='é'.repeat(900000);
    const inline=JSON.stringify({ordinary});
    f.target.sqlite.prepare('UPDATE vistos_source_records SET fields_json=? WHERE id=?').run(inline,'record-2');
    f.target.sqlite.prepare('UPDATE vistos_source_records SET customer=? WHERE id=?').run(ordinary,'record-3');
    const marker=()=>db.prepare('SELECT fields_json AS evidence FROM vistos_source_records WHERE id=?').bind('record-1');
    const plain=()=>db.prepare('SELECT customer AS ordinary FROM vistos_source_records WHERE id=?').bind('record-3');
    for(const operation of [
      ()=>db.prepare('SELECT * FROM vistos_source_records WHERE id IN (?,?)').bind('record-1','record-2').all(),
      ()=>db.prepare('SELECT fields_json FROM vistos_source_records WHERE id IN (?,?)').bind('record-1','record-2').raw({columnNames:true}),
      ()=>db.batch([marker(),plain()]),
      ()=>db.batch([plain(),marker()])
    ]){
      f.target.calls.length=0;
      await assert.rejects(operation,codeMatches(/vistos_source_overflow_read_budget_exceeded/));
      assert.equal(adapterChunkReads(f).length,0,'ordinary results are charged regardless of their position or projection');
    }
    f.target.sqlite.prepare('UPDATE vistos_source_records SET fields_json=? WHERE id=?').run(inline,'record-4');
    f.target.calls.length=0;
    const normal=await db.prepare('SELECT * FROM vistos_source_records WHERE id IN (?,?,?) ORDER BY id').bind('record-2','record-3','record-4').all();
    assert.equal(normal.results.length,3,'normal-only operations keep their existing behavior above the overflow budget');
    assert.equal(normal.results[0].fields_json,inline);
    assert.equal(normal.results[1].customer,ordinary);
    assert.equal(normal.results[2].fields_json,inline);
    assert.equal(adapterChunkReads(f).length,0);
  });

test("one oversized field still fits the read budget across every adapter method and keeps batch metadata", async t=>{
    const {f,db,exact,record}=await overflowAdapterFixture(t);
    const query=()=>db.prepare('SELECT * FROM vistos_source_records WHERE id=?').bind(record.id);
    assert.equal((await query().first()).fields_json,exact);
    assert.equal(await query().first('fields_json'),exact);
    assert.equal((await query().all()).results[0].fields_json,exact);
    assert.equal((await query().run()).results[0].fields_json,exact);
    const fields=()=>db.prepare('SELECT fields_json AS evidence FROM vistos_source_records WHERE id=?').bind(record.id);
    assert.deepEqual(await fields().raw(),[[exact]]);
    assert.deepEqual(await fields().raw({columnNames:true}),[['evidence'],[exact]]);
    const result=await db.batch([
      fields(),
      db.prepare('SELECT id FROM vistos_source_records WHERE id=?').bind('record-2'),
      db.prepare('UPDATE vistos_source_records SET mapping_version=mapping_version WHERE id=?').bind(record.id)
    ]);
    assert.deepEqual(result[0].results,[{evidence:exact}]);
    assert.deepEqual(result[1].results.map(row=>({...row})),[{id:'record-2'}]);
    assert.equal(result.at(-1).meta.changes,1);
    assert.ok(adapterChunkReads(f).length>0,'the accepted operation actually hydrates its field');
  });
