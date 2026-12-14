import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { COLLECTION_ARCHIVE_TABLES } from '../functions/_lib/collection-archive-migration.js';
import { COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS } from '../src/data/collectionRoutesSnapshotHealth.js';
import { readVistosExistingContractState, readVistosExistingContractStates, readVistosExistingContractPage, VISTOS_EXISTING_CONTRACT_LIMITS }
  from '../functions/_lib/vistos-module-existing-contracts.js';
import { vistosModuleDefinition, visibleVistosModuleColumns } from '../functions/_lib/vistos-module-registry.js';
import { vistosModuleQuery } from '../functions/_lib/vistos-module-live.js';

function fixture({ isolated = true, empty = false } = {}) {
  const sqlite = new DatabaseSync(':memory:'), queries = [];
  sqlite.exec(`CREATE TABLE collection_import_batches(id TEXT PRIMARY KEY,source TEXT,source_mode TEXT,api_status TEXT,
    row_count INTEGER,created_at TEXT,finished_at TEXT,metadata_json TEXT);
    CREATE INDEX idx_collection_import_batches_created ON collection_import_batches(created_at);
    CREATE TABLE collection_import_rows(id TEXT PRIMARY KEY,batch_id TEXT,row_number INTEGER,source_entity TEXT,source_id TEXT,summary_json TEXT);
    CREATE INDEX idx_collection_import_rows_batch ON collection_import_rows(batch_id,row_number);
    CREATE TABLE collection_archive_migration(id INTEGER PRIMARY KEY,migration_id TEXT,phase TEXT,manifest_json TEXT,first_write_at TEXT,revision INTEGER);`);
  const now = new Date().toISOString();
  const manifest = COLLECTION_ARCHIVE_TABLES.map(table => ({ table, count: 0, sha256: 'a'.repeat(64) }));
  sqlite.prepare('INSERT INTO collection_archive_migration VALUES(1,?,?,?,?,1)').run('synthetic-migration', 'ready', JSON.stringify(manifest), now);
  const metadata = { sourceVerifiedAt: now, persistedRowCount: empty ? 0 : 4, filter: { Status_FK: 74, Typsmlouvy_FK: [14735] } };
  sqlite.prepare('INSERT INTO collection_import_batches VALUES(?,?,?,?,?,?,?,?)')
    .run('synthetic-batch', 'vistos', 'vistos-komunal-preview', 'ready', empty ? 0 : 4, now, now, JSON.stringify(metadata));
  const rows = empty ? [] : [
    { contract: '9', child: '102' }, { contract: '2', child: '100' }, { contract: '2', child: '101' }, { contract: '10', child: '' }
  ];
  const add = ({ contract: parent, child = '', rowNumber = rows.length + 1, id = `synthetic-row-${rowNumber}` }) => {
    const sourceEntity = child ? 'ContractRow' : 'Contract', sourceId = `Contract:${parent}${child ? ':ContractRow:' + child : ''}`;
    const summary = { sourceEntity, sourceId, sourceContractId: parent, contractId: parent, contractRowId: child,
      contractNumber: 'S-' + parent, validFrom: '2026-01-01', validTo: '2026-12-31', sourceCustomerId: '77',
      productId: '88', rowName: 'Synthetic service', customerManagerName: 'NEVER_PRIVATE',
      customerManagerEmail: 'NEVER_PRIVATE@example.test', raw: { Password: 'NEVER_SECRET' } };
    sqlite.prepare('INSERT INTO collection_import_rows VALUES(?,?,?,?,?,?)')
      .run(id, 'synthetic-batch', rowNumber, sourceEntity, sourceId, JSON.stringify(summary));
  };
  rows.forEach((row, i) => add({ ...row, rowNumber: i + 1 }));
  const db = { prepare(sql) {
    assert.match(sql.trim(), /^SELECT\b/i, 'The source adapter is strictly read-only');
    let values = [];
    return { bind(...args) { values = args; return this; },
      async first() { queries.push({ sql, values }); return sqlite.prepare(sql).get(...values) || null; },
      async all() { queries.push({ sql, values }); return { results: sqlite.prepare(sql).all(...values) }; },
      async run() { throw new Error('Production-like writes are forbidden in this read fixture'); } };
  }, async batch(statements) {
    sqlite.exec('BEGIN');
    try { const result = []; for (const statement of statements) result.push(await statement.all()); sqlite.exec('COMMIT'); return result; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } };
  const env = { VISTOS_INSTALLATION_ID: 'synthetic', VISTOS_API_BASE_URL: 'https://source.example.test/API',
    ...(isolated ? { DB_COLLECTION_ARCHIVE: db, COLLECTION_ARCHIVE_MODE: 'isolated', COLLECTION_ARCHIVE_MIGRATION_ID: 'synthetic-migration' }
      : { DB_ARCHIVE: db }) };
  const scope = { installation: 'synthetic', companies: ['1'], rights: { finance: true, personal: false },
    user: { id: 'synthetic-user', role: 'admin', active: true } };
  const contract = { installation: 'synthetic', apiOrigin: 'https://source.example.test', companyIds: ['1'] };
  const state = entity => readVistosExistingContractState(env, scope, contract, entity);
  const read = async (entity, search = '', suppliedState) => {
    const definition = vistosModuleDefinition(entity);
    const query = vistosModuleQuery(new URLSearchParams(search), visibleVistosModuleColumns(definition, scope.rights));
    return readVistosExistingContractPage(env, scope, contract, definition, query, suppliedState || await state(entity));
  };
  const updateSummary = (rowNumber, transform) => {
    const row = sqlite.prepare('SELECT summary_json FROM collection_import_rows WHERE row_number=?').get(rowNumber);
    sqlite.prepare('UPDATE collection_import_rows SET summary_json=? WHERE row_number=?')
      .run(JSON.stringify(transform(JSON.parse(row.summary_json))), rowNumber);
  };
  const updateMetadata = transform => sqlite.prepare('UPDATE collection_import_batches SET metadata_json=? WHERE id=?')
    .run(JSON.stringify(transform({ ...metadata })), 'synthetic-batch');
  return { sqlite, queries, env, scope, contract, state, read, add, updateSummary, updateMetadata, close: () => sqlite.close() };
}

test('existing snapshots count unique source parents and items, preserve provenance and limited scope', async () => {
  const f = fixture();
  try {
    const parents = await f.state('Contract'), items = await f.state('ContractRow');
    assert.equal(parents.metadata.available, true); assert.equal(parents.metadata.count, 3);
    assert.equal(items.metadata.count, 3); assert.equal(parents.metadata.completeness, 'partial');
    assert.equal(parents.metadata.sourceSnapshotRows, 4); assert.equal(parents.metadata.parentIdentityVerified, true);
    assert.equal(parents.metadata.mode, 'existing'); assert.equal(parents.metadata.nativeModule, 'collection-routes');
    assert.equal(parents.metadata.stale, false); assert.ok(parents.metadata.sourceUpdatedAt.endsWith('Z'));
    assert.equal(parents.metadata.importedCount, undefined); assert.equal(parents.metadata.storedCount, undefined);
    assert.ok(!JSON.stringify(parents.metadata).includes('NEVER'));
    const sql = f.queries.filter(q => q.sql.includes('collection_import_rows'));
    assert.ok(sql.every(q => q.sql.includes('batch_id=?') && q.values[0] === 'synthetic-batch'));
    assert.ok(sql.every(q => q.values.includes(VISTOS_EXISTING_CONTRACT_LIMITS.rows + 1)));
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN SELECT row_number FROM collection_import_rows WHERE batch_id=? ORDER BY row_number LIMIT ?')
      .all('synthetic-batch', 10001);
    assert.ok(plan.some(row => /USING COVERING INDEX idx_collection_import_rows_batch/.test(row.detail)));
  } finally { f.close(); }
});

test('parent pages deduplicate repeated children, sort numeric IDs, and do not disclose nested or personal fields', async () => {
  const f = fixture();
  try {
    const first = await f.read('Contract', 'pageSize=2'), second = await f.read('Contract', 'page=2&pageSize=2');
    assert.deepEqual(first.rows.map(row => row.id), ['2', '9']); assert.deepEqual(second.rows.map(row => row.id), ['10']);
    assert.equal(first.pagination.total, 3); assert.equal(first.pagination.hasNext, true); assert.equal(second.pagination.hasPrevious, true);
    assert.equal(first.rows[0].values.ContractNumber, 'S-2'); assert.equal(first.rows[0].values.StartDate, '2026-01-01');
    assert.equal(first.rows[0].values.Directory_FK.id, '77'); assert.equal(first.rows[0].values.Name, undefined);
    assert.deepEqual(first.columns.map(column => column.key), ['Id', 'ContractNumber', 'Directory_FK', 'StartDate', 'EndDate']);
    assert.ok(first.source.unavailableFields.includes('Name')); assert.equal(first.source.snapshotIsolationVerified, true);
    assert.equal(first.source.completeness, 'partial'); assert.ok(!JSON.stringify(first).includes('NEVER'));
    assert.equal(first.source.sourceCount, undefined); assert.equal(first.readOnly, true); assert.equal(first.writesBusinessData, false);
  } finally { f.close(); }
});

test('overview shares a single bounded snapshot read for both entities without persistent caching', async () => {
  const f = fixture();
  try {
    const states = await readVistosExistingContractStates(f.env, f.scope, f.contract);
    assert.equal(states.Contract.metadata.count, 3); assert.equal(states.ContractRow.metadata.count, 3);
    assert.equal(states.Contract.metadata.sourceEntity, 'Contract'); assert.equal(states.ContractRow.metadata.sourceEntity, 'ContractRow');
    assert.equal(f.queries.filter(q => q.sql.includes('FROM collection_import_batches')).length, 1);
    f.sqlite.prepare('DELETE FROM collection_import_rows WHERE row_number=1').run();
    const changed = await readVistosExistingContractStates(f.env, f.scope, f.contract);
    assert.equal(changed.Contract.metadata.available, false); assert.equal(changed.ContractRow.metadata.available, false);
    f.queries.length = 0; f.scope.rights.finance = false;
    const denied = await readVistosExistingContractStates(f.env, f.scope, f.contract);
    assert.equal(denied.Contract.metadata.count, null); assert.equal(denied.ContractRow.metadata.count, null);
    assert.equal(f.queries.length, 0);
  } finally { f.close(); }
});

test('item pages retain real parent identities and expose only exact stored Vistos fields', async () => {
  const f = fixture();
  try {
    const result = await f.read('ContractRow', 'id=101');
    assert.equal(result.pagination.total, 1); assert.equal(result.rows[0].id, '101');
    assert.equal(result.rows[0].values.Contract_FK.id, '2'); assert.equal(result.rows[0].values.Product_FK.id, '88');
    assert.equal(result.rows[0].values.Name, 'Synthetic service'); assert.equal(result.rows[0].values.Quantity, undefined);
    assert.ok(!result.columns.some(column => column.key === 'Quantity'));
    assert.ok(result.source.unavailableFields.includes('Quantity'));
    const empty = await f.read('ContractRow', 'id=999'); assert.equal(empty.status, 'empty'); assert.equal(empty.pagination.total, 0);
    await assert.rejects(() => f.read('ContractRow', 'page=3&pageSize=2'), error => error.status === 409);
  } finally { f.close(); }
});

test('finance, native permission, full company scope and installation are required before database reads', async () => {
  for (const alter of [
    f => { f.scope.rights.finance = false; },
    f => { f.scope.user = { id: 'synthetic-driver', role: 'ridic', active: true }; },
    f => { f.contract.companyIds = ['1', '2']; },
    f => { f.scope.installation = 'other'; },
    f => { f.env.VISTOS_API_BASE_URL = 'https://unverified.example.test'; }
  ]) {
    const f = fixture();
    try {
      alter(f); const state = await f.state('Contract');
      assert.equal(state.metadata.available, false); assert.equal(state.metadata.count, null);
      assert.equal(state.context, null); assert.equal(f.queries.length, 0);
      await assert.rejects(() => f.read('Contract', '', state), error => [403, 503].includes(error.status));
    } finally { f.close(); }
  }
});

test('malformed, duplicate, conflicting and incorrectly linked identities cannot become empty or complete lists', async () => {
  const changes = [
    f => f.updateSummary(1, row => ({ ...row, contractId: '0' })),
    f => f.updateSummary(1, row => ({ ...row, contractRowId: '01' })),
    f => f.updateSummary(1, row => ({ ...row, sourceContractId: '12' })),
    f => f.updateSummary(1, row => ({ ...row, sourceId: 'Contract:wrong' })),
    f => f.updateSummary(2, row => ({ ...row, sourceEntity: 'Company' })),
    f => f.updateSummary(2, row => ({ ...row, contractNumber: 'conflicting' })),
    f => f.sqlite.prepare('UPDATE collection_import_rows SET row_number=1 WHERE row_number=2').run(),
    f => f.sqlite.prepare("UPDATE collection_import_rows SET summary_json='{invalid' WHERE row_number=1").run()
  ];
  for (const change of changes) {
    const f = fixture();
    try { change(f); const state = await f.state('Contract'); assert.equal(state.metadata.available, false); assert.equal(state.metadata.count, null);
      await assert.rejects(() => f.read('Contract', '', state), error => error.status === 503); }
    finally { f.close(); }
  }
});

test('snapshot provenance, row count and byte limits block oversized or truncated sources', async () => {
  for (const change of [
    f => f.sqlite.prepare('UPDATE collection_import_batches SET row_count=?').run(VISTOS_EXISTING_CONTRACT_LIMITS.rows + 1),
    f => f.updateMetadata(meta => ({ ...meta, filter: { Status_FK: 74, Typsmlouvy_FK: [999] } })),
    f => f.updateMetadata(meta => ({ ...meta, persistedRowCount: 3 })),
    f => f.sqlite.prepare('DELETE FROM collection_import_rows WHERE row_number=1').run(),
    f => f.updateSummary(1, row => ({ ...row, extra: 'x'.repeat(VISTOS_EXISTING_CONTRACT_LIMITS.rowBytes) }))
  ]) {
    const f = fixture();
    try { change(f); const state = await f.state('Contract'); assert.equal(state.metadata.available, false); assert.equal(state.metadata.count, null); }
    finally { f.close(); }
  }
});

test('current ready batch is selected and no older snapshot conceals an invalid current batch', async () => {
  const f = fixture();
  try {
    f.sqlite.prepare('INSERT INTO collection_import_batches SELECT ?,source,source_mode,?,row_count,?,finished_at,metadata_json FROM collection_import_batches')
      .run('synthetic-incomplete-newer', 'pending', '2999-01-01T00:00:00Z');
    assert.equal((await f.state('Contract')).metadata.sourceBatchId, 'synthetic-batch');
    f.sqlite.prepare("UPDATE collection_import_batches SET api_status='ready' WHERE id=?").run('synthetic-incomplete-newer');
    const result = await f.state('Contract'); assert.equal(result.metadata.available, false); assert.equal(result.metadata.count, null);
  } finally { f.close(); }
});

test('stale or timezone-unknown timestamps remain explicit and never imply current synchronization', async () => {
  const f = fixture();
  try {
    f.updateMetadata(meta => ({ ...meta, sourceVerifiedAt: new Date(Date.now() - COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS - 1000).toISOString() }));
    const stale = await f.state('Contract'); assert.equal(stale.metadata.available, true); assert.equal(stale.metadata.stale, true);
    assert.equal(stale.metadata.healthStatus, 'partial');
    assert.equal(stale.metadata.staleAfterSeconds, COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS / 1000);
    f.updateMetadata(meta => ({ ...meta, sourceVerifiedAt: '2026-12-14T08:30:00' }));
    const unknown = await f.state('Contract'); assert.equal(unknown.metadata.sourceUpdatedAt, null); assert.equal(unknown.metadata.stale, true);
  } finally { f.close(); }
});

test('a proved empty source remains distinguishable from unavailable data and shared storage keeps its existing policy', async () => {
  const f = fixture({ isolated: false, empty: true });
  try {
    const state = await f.state('Contract'), page = await f.read('Contract', '', state);
    assert.equal(state.metadata.available, true); assert.equal(state.metadata.count, 0); assert.equal(page.status, 'empty');
    assert.equal(page.source.countVerified, true); assert.equal(page.source.completeness, 'partial');
    f.sqlite.prepare('DELETE FROM collection_import_batches').run();
    const missing = await f.state('Contract'); assert.equal(missing.metadata.available, false); assert.equal(missing.metadata.count, null);
  } finally { f.close(); }
});

test('changed page identities and invalid archive cutovers fail safely without writes or raw SQL errors', async () => {
  const f = fixture();
  try {
    const state = await f.state('ContractRow');
    f.updateSummary(2, row => ({ ...row, sourceId: 'Contract:invalid' }));
    await assert.rejects(() => f.read('ContractRow', '', state), error => error.code === 'vistos_existing_contracts_identity');
    f.sqlite.prepare("UPDATE collection_archive_migration SET phase='copying'").run();
    const result = await f.state('Contract'); assert.equal(result.metadata.available, false); assert.equal(result.metadata.count, null);
    assert.deepEqual(result.metadata.error, { code: 'vistos_existing_contracts_unavailable', message: 'Snímek komunálních smluv nyní nelze bezpečně načíst.' });
    assert.ok(!JSON.stringify(result.metadata).includes('SELECT'));
  } finally { f.close(); }
});

test('bounded contract pages keep one indexed source input under analyzed historical data', async () => {
  const f = fixture({ empty: true });
  try {
    // Thousands of current rows and a larger unrelated history exercise real
    // planner statistics. A tiny four-row fixture concealed the old repeated
    // aggregation: the outer self-join could rescan its parent coroutine for
    // every row in the batch even when LIMIT requested only one result.
    let rowNumber = 0;
    f.sqlite.exec('BEGIN');
    for (let parent = 1; parent <= 256; parent++) for (let child = 1; child <= 12; child++) {
      f.add({ contract: String(parent), child: String(10000 + (parent - 1) * 12 + child), rowNumber: ++rowNumber });
    }
    for (let parent = 257; parent <= 272; parent++) f.add({ contract: String(parent), rowNumber: ++rowNumber });
    f.sqlite.prepare('UPDATE collection_import_batches SET row_count=? WHERE id=?').run(rowNumber, 'synthetic-batch');
    f.updateMetadata(meta => ({ ...meta, persistedRowCount: rowNumber }));
    f.sqlite.prepare("UPDATE collection_import_rows SET summary_json=json_set(summary_json,'$.syntheticPadding',?) WHERE batch_id=?")
      .run('x'.repeat(1400), 'synthetic-batch');
    const insertBatch = f.sqlite.prepare('INSERT INTO collection_import_batches VALUES(?,?,?,?,?,?,?,?)');
    const insertRow = f.sqlite.prepare('INSERT INTO collection_import_rows VALUES(?,?,?,?,?,?)');
    for (let batch = 1; batch <= 40; batch++) {
      const batchId = 'synthetic-history-' + batch;
      insertBatch.run(batchId, 'vistos', 'vistos-komunal-preview', 'ready', 256,
        '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z', '{}');
      for (let row = 1; row <= 256; row++) {
        insertRow.run(batchId + '-' + row, batchId, row, 'ContractRow', 'Contract:999999:ContractRow:' + row,
          JSON.stringify({ contractId: '999999', contractRowId: String(row), rowName: 'HISTORY_MUST_NOT_LEAK', extra: 'h'.repeat(1400) }));
      }
    }
    f.sqlite.exec('COMMIT; ANALYZE');
    assert.ok(f.sqlite.prepare("SELECT stat FROM sqlite_stat1 WHERE idx='idx_collection_import_rows_batch'").get());
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM collection_import_rows WHERE batch_id<>?').get('synthetic-batch').count, 10240);
    const states = await readVistosExistingContractStates(f.env, f.scope, f.contract);
    assert.equal(states.Contract.metadata.count, 272); assert.equal(states.ContractRow.metadata.count, 3072);

    for (const [entity, total, firstIds, secondIds, exactId, missingId] of [
      ['Contract', 272, ['1','2'], ['3','4'], '272', '999999'],
      ['ContractRow', 3072, ['10001','10002'], ['10003','10004'], '10014', '1']
    ]) {
      const state = states[entity];
      f.queries.length = 0;
      const first = await f.read(entity, 'pageSize=2', state);
      const second = await f.read(entity, 'pageSize=2&page=2', state);
      const exact = await f.read(entity, 'id=' + exactId, state);
      const absent = await f.read(entity, 'id=' + missingId, state);
      assert.equal(first.pagination.total, total); assert.equal(first.pagination.hasNext, true);
      assert.deepEqual(first.rows.map(row => row.id), firstIds);
      assert.deepEqual(second.rows.map(row => row.id), secondIds); assert.equal(second.pagination.hasPrevious, true);
      assert.equal(exact.pagination.total, 1); assert.equal(exact.rows[0].id, exactId);
      assert.equal(absent.status, 'empty'); assert.equal(absent.pagination.total, 0);
      assert.ok(!JSON.stringify([first,second,exact,absent]).includes('HISTORY_MUST_NOT_LEAK'));
      if (entity === 'ContractRow') assert.equal(exact.rows[0].values.Contract_FK.id, '2');
      const reads = f.queries.filter(query => query.sql.includes('FROM collection_import_rows'));
      assert.equal(reads.length, 8, 'Each list and exact-ID read retains one batched count plus page');
      // Check page plans first so the regression exposes the old self-join,
      // independently of the count query's missing input-bound parameter.
      for (const query of [...reads.filter(query => !query.sql.startsWith('SELECT COUNT(*)')),
        ...reads.filter(query => query.sql.startsWith('SELECT COUNT(*)'))]) {
        const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.values);
        const baseAccesses = plan.filter(row => /\b(?:SCAN|SEARCH) (?:collection_import_rows|r)(?:\s|$)/.test(row.detail));
        assert.equal(baseAccesses.length, 1, entity + ': count and page each need one base-table input; repeated aggregation via a self-join is forbidden: ' + JSON.stringify(plan));
        assert.match(baseAccesses[0].detail, /SEARCH collection_import_rows USING INDEX idx_collection_import_rows_batch \(batch_id=\?\)/,
          'History must remain outside the selected indexed batch');
        assert.equal(query.values[0], 'synthetic-batch');
        assert.equal(query.values[1], VISTOS_EXISTING_CONTRACT_LIMITS.rows + 1, 'Bound the input before deduplication and pagination');
        assert.ok(!Object.values(first.rows[0].values).some(value => typeof value === 'string' && value.includes('syntheticPadding')));
      }
    }
  } finally { f.close(); }
});
