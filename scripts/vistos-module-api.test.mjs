import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createSessionCookie } from '../functions/_lib/auth.js';
import { encodeSourceFields, mergeSourceFields } from '../functions/_lib/vistos-source-model.js';
import { readVistosModuleOverview, readVistosModuleEntity, vistosModuleFailure, vistosModuleLiveAllowed } from '../functions/_lib/vistos-module.js';
import { VISTOS_MODULE_ENTITIES, vistosModuleDefinition, visibleVistosModuleColumns } from '../functions/_lib/vistos-module-registry.js';
import { readVistosModuleLive, vistosModuleQuery, VISTOS_MODULE_LIMITS } from '../functions/_lib/vistos-module-live.js';
import * as entitiesEndpoint from '../functions/api/vistos/entities.js';
import * as entityEndpoint from '../functions/api/vistos/entities/[entity].js';
import * as dashboardEndpoint from '../functions/api/vistos/dashboard.js';

const sourceEnv = { VISTOS_API_BASE_URL: 'https://vistos-source.example.test/installation', VISTOS_INSTALLATION_ID: 'synthetic',
  VISTOS_API_USERNAME: 'synthetic-user', VISTOS_API_PASSWORD: 'synthetic-secret', VISTOS_SHARED_REQUESTS_PER_MINUTE: '60',
  DB_CORE: { prepare() { return { bind() { return this; }, async run() { return { meta: { changes: 1 } }; } }; } } };
const schemaFields = ['Id', 'Name', 'RegNumber', 'BillingAddressCity', 'Email1', 'Parent_FK', 'Created', 'Modified', 'Password'];
const sourceRows = Array.from({ length: 5 }, (_, index) => ({ Id: index + 1, Name: `Synthetic ${index + 1}`, RegNumber: '00000000',
  Parent_FK: { Id: 20, Caption: 'Synthetic parent', Email: 'hidden@example.test', Password: 'NEVER' },
  Email1: 'person@example.test', Modified: '2026-12-01T10:00:00', Password: 'NEVER_DISCLOSE' }));

async function sourceFixture(options, run) {
  const savedFetch = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).origin, 'https://vistos-source.example.test');
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body);
    const method = Object.keys(body).find(key => ['LoginParam', 'GetSchemaEntity', 'GetPageParam'].includes(key));
    assert.ok(method, 'No Vistos mutation or unbounded metadata scan');
    const payload = body[method]; calls.push({ method, payload });
    if (method === 'LoginParam') return Response.json({ status: 'OK' }, { headers: { 'Set-Cookie': 'VistosAccessToken=synthetic; Path=/' } });
    if (options.upstreamStatus) return new Response(JSON.stringify({ status: 'Failed', error: 'NEVER_DISCLOSE person@example.test' }), { status: options.upstreamStatus });
    if (method === 'GetSchemaEntity') return Response.json({ status: 'OK', data: { EntityName: options.schemaEntity || payload.EntityName,
      Columns: (options.fields || schemaFields).map(ColumnName => ({ ColumnName })) } });
    assert.ok(payload.Length <= VISTOS_MODULE_LIMITS.pageSize);
    assert.ok(payload.Columns.every(column => column.ColumnName !== 'Password'));
    let rows = [...(options.rows || sourceRows)], total = rows.length;
    if (payload.Filter && !options.ignoreFilter) rows = options.emptyFilter ? [] : rows.filter(row => Object.entries(payload.Filter).every(([field, value]) => {
      if (field === 'Id') return Number(row.Id) === value;
      if (options.ignorePolicy) return true;
      const sourceId = row[field + '_RecordId'] ?? row[field]?.Id ?? row[field];
      return Array.isArray(value) && value.some(id => Number(sourceId) === id);
    }));
    rows.sort((a, b) => Number(a.Id) - Number(b.Id));
    if (payload.SortOrder[0].Direction === 'desc' && !options.ignoreSort) rows.reverse();
    const filtered = rows.length, offset = options.ignoreOffset ? 0 : payload.Start;
    const result = { recordsTotal: total, recordsFiltered: filtered, data: rows.slice(offset, offset + payload.Length).map(row => ({ ...row })) };
    if (options.omitCounts) { delete result.recordsTotal; delete result.recordsFiltered; }
    options.mutate?.(result, payload, calls);
    return Response.json({ status: 'OK', data: result });
  };
  try { return await run(calls); } finally { globalThis.fetch = savedFetch; }
}
const fullRights = { finance: true, personal: true, manage: true };
function liveQuery(search = '', rights = fullRights, entity = 'DirectoryWithBranch') {
  const definition = vistosModuleDefinition(entity);
  return { definition, query: vistosModuleQuery(new URLSearchParams(search), visibleVistosModuleColumns(definition, rights)) };
}
function readLive(search = '', rights = fullRights) {
  const { definition, query } = liveQuery(search, rights);
  return readVistosModuleLive(sourceEnv, definition, query);
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:'), queries = [];
  for (const name of ['vistos-archive/0001_isolated_vistos_archive.sql', 'vistos-archive/0002_source_field_chunks.sql',
    'vistos-archive/0003_vistos_module_scope.sql', 'modular/core/0006_vistos_integration_controls.sql']) {
    sqlite.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  }
  const contract = { installation: 'synthetic', apiOrigin: 'https://vistos-source.example.test', revision: 'synthetic-contract', companyIds: ['1'],
    entities: { ServiceList: { readVerified: true, orderVerified: true, companyField: 'Issuer_FK' },
      ServiceListItem: { readVerified: true, orderVerified: true, inheritCompanyFromParent: true } } };
  sqlite.prepare('INSERT INTO vistos_integration_contracts VALUES(?,?,?,?,?)').run('synthetic', contract.revision, JSON.stringify(contract), 'synthetic', '2026-12-01');
  const add = (sourceId, entity = 'ServiceList', company = '1', installation = 'synthetic', extras = {}) => {
    const source = { Id: Number(sourceId), Number: 'S-' + sourceId, CustomerCompany_FK: { Id: 99, Email: 'NEVER_NESTED' },
      RidicContact_FK: { Id: 88, Email: 'NEVER_NESTED_PERSONAL' }, Modified: '2026-12-01T10:00:00', ...extras };
    const fields = encodeSourceFields(mergeSourceFields({}, source, { entity, kind: 'detail', observedAt: '2026-12-01T10:00:00Z' }), entity);
    sqlite.prepare(`INSERT INTO vistos_source_records(id,installation,entity,source_id,company_id,fields_json,fingerprint,received_at,mapping_version)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(`${installation}-${entity}-${sourceId}`, installation, entity, String(sourceId), company, fields, 'synthetic-fingerprint', '2026-12-01T10:00:00Z', contract.revision);
  };
  add(1); add(2); add(3); add(4, 'ServiceList', '2'); add(5, 'ServiceList', '1', 'other'); add(6, 'ServiceListItem');
  add(7, 'Payment', '1', 'synthetic', { Amount: '123.4500' });
  sqlite.prepare(`INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,offset,expected_count,status,updated_at,last_success_at)
    VALUES('synthetic-initial','synthetic','ServiceList','initial_backfill',3,10,'partial','2026-12-01T10:00:00Z',NULL)`).run();
  sqlite.prepare(`INSERT INTO vistos_sync_checkpoints(id,installation,entity,mode,offset,expected_count,status,updated_at,last_success_at)
    VALUES('synthetic-recent','synthetic','ServiceList','recent_refresh',2,2,'compared','2026-12-01T10:00:00Z','2026-12-01T10:00:00Z')`).run();
  const db = { prepare(sql) { let values = []; return { bind(...args) { values = args; return this; },
    async first() { queries.push({ sql, values }); return sqlite.prepare(sql).get(...values) || null; },
    async all() { queries.push({ sql, values }); return { results: sqlite.prepare(sql).all(...values) }; } }; },
  async batch(statements) { sqlite.exec('BEGIN'); try { const result = []; for (const statement of statements) result.push(await statement.all()); sqlite.exec('COMMIT'); return result; } catch (error) { sqlite.exec('ROLLBACK'); throw error; } } };
  const scope = { db, installation: 'synthetic', companies: ['1'], rights: fullRights, user: { id: 'synthetic-reader', role: 'admin' } };
  return { sqlite, queries, scope, contract, add, close() { sqlite.close(); } };
}

test('registry keeps exported entities separate and includes existing job items and combined directory', () => {
  assert.equal(VISTOS_MODULE_ENTITIES.length, 12);
  assert.equal(new Set(VISTOS_MODULE_ENTITIES.map(item => item.entity)).size, 12);
  for (const entity of ['Company', 'DirectoryBranch', 'Contact', 'Contract', 'ContractRow', 'ServiceList', 'ServiceListItem', 'InvoiceIssued', 'Payment', 'Vehicle', 'AnalysesIvo', 'DirectoryWithBranch']) assert.ok(vistosModuleDefinition(entity));
  assert.equal(vistosModuleDefinition('__proto__'), null);
  assert.equal(vistosModuleDefinition('Company').directory, undefined, 'Company is not silently mapped to DirectoryWithBranch');
});

test('all GET routes authenticate and require Vistos view before database/source reads', async () => {
  for (const endpoint of [entitiesEndpoint, entityEndpoint, dashboardEndpoint]) {
    assert.deepEqual(Object.keys(endpoint), ['onRequestGet']);
    const request = new Request('https://app.example.test/api/vistos/entities');
    assert.equal((await endpoint.onRequestGet({ request, env: {} })).status, 401);
    const user = { id: 'synthetic-denied', role: 'ridic', active: true, status: 'active' };
    const env = { AUTH_SESSION_SECRET: 'synthetic-module-session-secret', AUTH_USERS_JSON: JSON.stringify([user]) };
    const cookie = (await createSessionCookie(env, user)).split(';')[0];
    assert.equal((await endpoint.onRequestGet({ env, request: new Request(request.url, { headers: { Cookie: cookie } }), params: { entity: 'Payment' } })).status, 403);
  }
});

test('query accepts bounded pages/exact source IDs and rejects SQL/columns/duplicate or unknown filters', () => {
  for (const search of ['page=0', 'page=1&page=2', 'pageSize=51', 'pageSize=0', 'id=1e2', 'id=2&page=2', 'entity=Payment',
    'company=2', 'installation=other', 'q=anything', 'mode=write', 'columns=Password', 'columns=Id,Id', 'columns=Id;DROP TABLE', 'page=9999999']) {
    assert.throws(() => liveQuery(search), error => error.status === 400, search);
  }
  assert.equal(liveQuery('pageSize=1&id=2&mode=live&columns=Name').query.id, '2');
  assert.throws(() => liveQuery('columns=Email1', { finance: false, personal: false }), error => error.status === 400);
});

test('live page uses exact schema, bounded projection and verified counts/order; nested objects cannot leak', async () => {
  await sourceFixture({}, async calls => {
    const result = await readLive('pageSize=2', { finance: false, personal: false });
    assert.equal(result.status, 'ready'); assert.equal(result.readOnly, true);
    assert.deepEqual(result.rows.map(row => row.id), ['1', '2']);
    assert.equal(result.pagination.total, 5); assert.equal(result.pagination.hasNext, true);
    assert.equal(result.source.countVerified, true); assert.equal(result.source.orderVerified, true);
    assert.equal(result.source.snapshotIsolationVerified, false); assert.equal(result.source.completeness, 'unknown');
    assert.equal(result.rows[0].values.Parent_FK.id, '20');
    assert.equal(result.rows[0].values.Parent_FK.caption, 'Synthetic parent');
    assert.ok(!JSON.stringify(result).includes('NEVER'));
    assert.ok(!JSON.stringify(result).includes('example.test'));
    assert.ok(!result.columns.some(column => column.key === 'Email1'));
    assert.ok(calls.length <= VISTOS_MODULE_LIMITS.maxLogicalCalls);
  });
});

test('live decimal text retains precision, missing schema columns remain unavailable', async () => {
  const definition = vistosModuleDefinition('Payment');
  const query = vistosModuleQuery(new URLSearchParams('columns=Id,Amount'), definition.columns);
  await sourceFixture({ fields: ['Id', 'Amount'], rows: [{ Id: 1, Amount: '123456789012345.6700', Password: 'NEVER' }] }, async () => {
    const result = await readVistosModuleLive(sourceEnv, definition, query);
    assert.equal(result.rows[0].values.Amount, '123456789012345.6700');
  });
  await sourceFixture({ fields: ['Id'], rows: [{ Id: 1 }] }, async () => {
    const result = await readVistosModuleLive(sourceEnv, definition, query);
    assert.deepEqual(result.source.unavailableFields, ['Amount']);
    assert.deepEqual(result.columns.map(item => item.key), ['Id']);
  });
});

test('provider failures and ignored filters/sorts/counts cannot masquerade as an empty list', async () => {
  const attempts = [
    [{ schemaEntity: 'WrongEntity' }, '', 'vistos_module_schema_unverified'],
    [{ fields: ['Name'] }, '', 'vistos_module_schema_unverified'],
    [{ omitCounts: true }, '', 'vistos_module_count_unverified'],
    [{ ignoreSort: true }, 'pageSize=2', 'vistos_module_order_unverified'],
    [{ ignoreOffset: true }, 'pageSize=2&page=2', 'vistos_module_order_unverified'],
    [{ ignoreFilter: true }, 'id=2', 'vistos_module_filter_unverified'],
    [{ emptyFilter: true }, 'id=900', 'vistos_module_filter_unverified']
  ];
  for (const [options, search, code] of attempts) await sourceFixture(options, async () => {
    await assert.rejects(readLive(search), error => error.code === code, code);
  });
  for (const status of [403, 429, 502]) await sourceFixture({ upstreamStatus: status }, async () => {
    let failure; try { await readLive(); } catch (error) { failure = vistosModuleFailure(error); }
    assert.ok(failure.status >= 400); assert.ok(!Object.hasOwn(failure.body, 'rows'));
    assert.ok(!JSON.stringify(failure).includes('NEVER')); assert.ok(!JSON.stringify(failure).includes('person@example.test'));
    if (status === 429) assert.equal(failure.status, 429);
  });
});

test('zero live results require a working exact filter or a verified empty source', async () => {
  await sourceFixture({}, async () => { const result = await readLive('id=900'); assert.equal(result.status, 'empty'); assert.equal(result.pagination.total, 0); });
  await sourceFixture({ rows: [] }, async () => { const result = await readLive(); assert.equal(result.status, 'empty'); assert.equal(result.source.totalRecords, 0); });
});

test('archive page and dashboard isolate installation/company and do not claim a complete import', async () => {
  const f = fixture();
  try {
    const overview = await readVistosModuleOverview({ VISTOS_READ_SYNC_ENABLED: 'true' }, f.scope);
    const jobs = overview.entities.find(item => item.entity === 'ServiceList');
    assert.equal(jobs.storedCount, 3); assert.equal(jobs.sourceCount, 10); assert.equal(jobs.completeness, 'partial');
    assert.equal(jobs.sourceCountVerified, false); assert.equal(jobs.syncStatus, 'enabled');
    assert.equal(jobs.readAvailable, true); assert.equal(jobs.liveReadAvailable, false);
    assert.equal(overview.entities.find(item => item.entity === 'Company').storedCount, 0);
    assert.equal(overview.entities.find(item => item.entity === 'Company').sourceCount, null);
    assert.equal(overview.entities.find(item => item.entity === 'Company').importStatus, 'not_imported');
    assert.equal(overview.entities.find(item => item.entity === 'DirectoryWithBranch').readAvailable, true);
    assert.equal(overview.sync.parentCheckpoints.total, null, 'Unqueried parent counts are unknown, not zero');
    assert.equal(overview.totals.importedRecords, 5);
    const data = await readVistosModuleEntity({}, f.scope, 'ServiceList', new URLSearchParams('pageSize=2'));
    assert.equal(data.source.mode, 'archive'); assert.equal(data.source.snapshotIsolationVerified, true);
    assert.equal(data.pagination.total, 3); assert.deepEqual(data.rows.map(row => row.id), ['1', '2']);
    assert.ok(!JSON.stringify(data).includes('NEVER_NESTED'));
    const exact = await readVistosModuleEntity({}, f.scope, 'ServiceList', new URLSearchParams('mode=archive&id=4'));
    assert.equal(exact.status, 'empty'); assert.equal(exact.pagination.total, 0, 'Foreign company ID is not disclosed');
    const foreign = await readVistosModuleEntity({}, f.scope, 'ServiceList', new URLSearchParams('mode=archive&id=5'));
    assert.equal(foreign.pagination.total, 0, 'Foreign installation ID is not disclosed');
    assert.ok(f.queries.every(item => /^SELECT\b/.test(item.sql.trim())), 'No business write in a read endpoint');
  } finally { f.close(); }
});

test('financial/personal access is denied before any entity row read; unknown fields stay undisclosed', async () => {
  const f = fixture();
  try {
    const scope = { ...f.scope, rights: { finance: false, personal: false, manage: false }, user: { id: 'scoped-reader', role: 'readonly' } };
    for (const entity of ['Payment', 'InvoiceIssued', 'Contract', 'Contact']) {
      f.queries.length = 0;
      await assert.rejects(readVistosModuleEntity({}, scope, entity, new URLSearchParams()), error => error.status === 403);
      assert.equal(f.queries.length, 0);
    }
    const overview = await readVistosModuleOverview({}, scope);
    assert.equal(overview.entities.find(item => item.entity === 'Payment').storedCount, null);
    assert.equal(overview.entities.find(item => item.entity === 'Contact').sourceCount, null);
    const sourceQuery = f.queries.find(item => item.sql.includes('GROUP BY entity'));
    assert.ok(!sourceQuery.values.includes('Payment')); assert.ok(!sourceQuery.values.includes('Contact'));
    const page = await readVistosModuleEntity({}, scope, 'ServiceList', new URLSearchParams());
    assert.ok(!page.columns.some(item => item.key === 'RidicContact_FK'));
    assert.ok(!JSON.stringify(page).includes('88'));
    await assert.rejects(readVistosModuleEntity({}, scope, 'ServiceList', new URLSearchParams('columns=RidicContact_FK')), error => error.status === 400);
    await assert.rejects(readVistosModuleOverview({}, { ...scope, companies: [] }), error => error.status === 403);
  } finally { f.close(); }
});

test('generic live access requires approved source/company rules and cannot be granted by admin status', async () => {
  const f = fixture();
  try {
    assert.equal(vistosModuleLiveAllowed(f.scope, vistosModuleDefinition('Company'), f.contract), false);
    assert.equal(vistosModuleLiveAllowed(f.scope, vistosModuleDefinition('ServiceList'), f.contract), false, 'A companyField without a verified live filter is not a global read grant');
    await assert.rejects(readVistosModuleEntity(sourceEnv, f.scope, 'Company', new URLSearchParams('mode=live')), error => error.code === 'vistos_live_scope_unverified');
    const approved = { ...f.contract, entities: { Company: { readVerified: true, orderVerified: true, fixedCompanyId: '1' } } };
    assert.equal(vistosModuleLiveAllowed(f.scope, vistosModuleDefinition('Company'), approved), true);
    assert.equal(vistosModuleLiveAllowed({ ...f.scope, companies: ['2'] }, vistosModuleDefinition('Company'), approved), false);
  } finally { f.close(); }
});

test('enabled read configuration does not assert a running or regularly successful delta sync', async () => {
  const f = fixture();
  try {
    f.sqlite.prepare('DELETE FROM vistos_sync_checkpoints').run();
    const overview = await readVistosModuleOverview({ VISTOS_READ_SYNC_ENABLED: 'true' }, f.scope);
    const jobs = overview.entities.find(item => item.entity === 'ServiceList');
    assert.equal(jobs.syncStatus, 'enabled');
    assert.equal(jobs.lastSyncAt, null);
    assert.deepEqual(overview.sync.streams, []);
    assert.ok(!overview.entities.some(item => ['running', 'active'].includes(item.syncStatus)));
    assert.equal(overview.entities.find(item => item.entity === 'Payment').syncStatus, 'not_configured');
    assert.equal(overview.totals.enabledSyncEntities, 2);
    assert.equal(overview.totals.activeSyncEntities, undefined);
  } finally { f.close(); }
});

test('dashboard aggregates use the covering scope index without opening raw payload table', async () => {
  const f = fixture();
  try {
    await readVistosModuleOverview({}, f.scope);
    const count = f.queries.find(query => query.sql.includes('GROUP BY entity'));
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + count.sql).all(...count.values);
    assert.ok(plan.some(row => row.detail.includes('COVERING INDEX idx_vistos_module_scope')), JSON.stringify(plan));
    const root = f.sqlite.prepare("SELECT rootpage FROM sqlite_master WHERE name='vistos_source_records'").get().rootpage;
    assert.ok(!f.sqlite.prepare('EXPLAIN ' + count.sql).all(...count.values).some(op => op.opcode === 'OpenRead' && op.p2 === root));
    assert.ok(!f.queries.some(query => query.sql.includes('fields_json')));
    const stream = f.queries.find(query => query.sql.includes('FROM vistos_sync_checkpoints'));
    assert.match(stream.sql, /mode IN/);
    const streamPlan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + stream.sql).all(...stream.values);
    assert.ok(streamPlan.some(row => /SEARCH.*INDEX/.test(row.detail)), JSON.stringify(streamPlan));
  } finally { f.close(); }
});

const vehicleFields = ['Id', 'Name', 'RegistrationPlate', 'VIN', 'Stavvozidla_FK'];
const vehicleRows = [1, 2, 3, 4].map(Id => ({ Id, Name: 'Synthetic vehicle ' + Id, RegistrationPlate: 'TEST-' + Id,
  VIN: 'SYNTHETICVIN' + String(Id).padStart(6, '0'), Stavvozidla_FK: Id === 2 ? 'Inactive' : 'Active',
  Stavvozidla_FK_RecordId: Id === 2 ? 99999 : 16541, Stavvozidla_FK_Caption: Id === 2 ? 'Inactive' : 'Active' }));
function readVehicle(search = '') {
  const { definition, query } = liveQuery(search, fullRights, 'Vehicle');
  return readVistosModuleLive(sourceEnv, definition, query);
}

test('existing fleet source reads one bounded active Vehicle page, verifies real FK identity and masks VIN', async () => {
  await sourceFixture({ fields: vehicleFields, rows: vehicleRows }, async calls => {
    const result = await readVehicle('pageSize=2');
    assert.deepEqual(result.rows.map(row => row.id), ['1', '3']);
    assert.equal(result.pagination.total, 3); assert.equal(result.source.sourceCount, 3);
    assert.equal(result.rows[0].values.RegistrationPlate, 'TEST-1');
    assert.equal(result.rows[0].values.Stavvozidla_FK.id, '16541');
    assert.equal(result.rows[0].values.VIN, '…000001');
    assert.match(result.columns.find(column => column.key === 'VIN').label, /posledních 6/);
    assert.ok(!JSON.stringify(result).includes('SYNTHETICVIN'));
    assert.ok(calls.length <= VISTOS_MODULE_LIMITS.maxLogicalCalls);
    const pages = calls.filter(call => call.method === 'GetPageParam');
    assert.ok(pages.every(call => call.payload.Columns.some(column => column.ColumnName === 'Stavvozidla_FK')));
    assert.ok(pages.some(call => call.payload.Filter.Stavvozidla_FK[0] === 0));
    assert.ok(pages.every(call => ['Vehicle'].includes(call.payload.EntityName)), 'No T-Cars fallback is mixed in');
  });
});

test('exact source ID never bypasses fleet active policy and preserves a verified empty selection', async () => {
  for (const id of ['2', '999']) await sourceFixture({ fields: vehicleFields, rows: vehicleRows }, async calls => {
    const result = await readVehicle('id=' + id);
    assert.equal(result.status, 'empty'); assert.equal(result.pagination.total, 0);
    assert.equal(result.source.sourceCount, null, 'Filtered zero is not the global active fleet count');
    assert.equal(result.source.sourceCountVerified, false);
    assert.ok(calls.length <= VISTOS_MODULE_LIMITS.maxLogicalCalls);
    assert.ok(calls.filter(call => call.method === 'GetPageParam').every(call => Array.isArray(call.payload.Filter.Stavvozidla_FK)));
  });
});

test('fleet live reader rejects ignored active filters, missing policy schema and numeric captions mistaken for FK IDs', async () => {
  for (const options of [
    { ignorePolicy: true },
    { rows: vehicleRows.filter(row => row.Id !== 2), ignorePolicy: true },
    { fields: vehicleFields.filter(field => field !== 'Stavvozidla_FK') },
    { mutate(result) { for (const row of result.data) { delete row.Stavvozidla_FK_RecordId; row.Stavvozidla_FK = '16541'; } } }
  ]) await sourceFixture({ fields: vehicleFields, rows: vehicleRows, ...options }, async () => {
    await assert.rejects(readVehicle('pageSize=2'), error => ['vistos_module_filter_unverified', 'vistos_module_schema_unverified'].includes(error.code));
  });
});

test('native directory and fleet are connected without a duplicate archive and are the useful automatic source', async () => {
  const f = fixture();
  try {
    f.add(30, 'Vehicle'); f.add(31, 'DirectoryWithBranch');
    const overview = await readVistosModuleOverview({}, f.scope);
    for (const entity of ['Vehicle', 'Contact', 'DirectoryWithBranch']) {
      const item = overview.entities.find(item => item.entity === entity);
      assert.equal(item.connected, true); assert.equal(item.defaultMode, 'live');
      assert.equal(item.syncStatus, 'on_demand'); assert.equal(item.sources.find(source => source.mode === 'live').count, null);
    }
    for (const entity of ['Company', 'DirectoryBranch']) {
      const item = overview.entities.find(item => item.entity === entity);
      assert.equal(item.connected, false); assert.equal(item.defaultMode, null);
    }
    assert.equal(overview.entities.find(item => item.entity === 'Vehicle').storedCount, 1);
    assert.equal(overview.entities.find(item => item.entity === 'Vehicle').archiveSyncStatus, 'not_configured');
    assert.equal(overview.totals.connectedEntities, overview.entities.filter(item => item.connected).length);
    await sourceFixture({ fields: vehicleFields, rows: vehicleRows }, async () => {
      const result = await readVistosModuleEntity(sourceEnv, f.scope, 'Vehicle', new URLSearchParams('pageSize=2'));
      assert.equal(result.source.mode, 'live'); assert.equal(result.source.nativeModule, 'fleet');
      assert.equal(result.source.storedCount, 1); assert.equal(result.pagination.total, 3);
    });
  } finally { f.close(); }
});

test('fleet view is required before archive reads and archived VIN remains masked', async () => {
  const f = fixture();
  try {
    f.add(30, 'Vehicle');
    // Historical disclosure metadata remains authoritative, even after a new UI
    // field candidate is added. A deliberately classified fixture checks masking.
    f.sqlite.prepare('UPDATE vistos_source_records SET fields_json=? WHERE entity=?').run(JSON.stringify({
      VIN: { value: 'SYNTHETICVIN000030', disclosure: 'operational', availability: 'known' },
      RegistrationPlate: { value: 'TEST-30', disclosure: 'operational', availability: 'known' }
    }), 'Vehicle');
    const scope = { ...f.scope, user: { id: 'synthetic-no-fleet', role: 'readonly', active: true,
      permissions: [{ moduleId: 'vistos', action: 'view', allowed: true }, { moduleId: 'fleet', action: 'view', allowed: false }] } };
    for (const mode of ['auto','archive','live']) {
      f.queries.length = 0;
      await assert.rejects(readVistosModuleEntity(sourceEnv, scope, 'Vehicle', new URLSearchParams('mode=' + mode)), error => error.status === 403);
      assert.equal(f.queries.length, 0);
    }
    assert.equal(vistosModuleLiveAllowed({ ...f.scope, companies: ['2'] }, vistosModuleDefinition('Vehicle'), f.contract), false);
    const result = await readVistosModuleEntity({}, f.scope, 'Vehicle', new URLSearchParams('mode=archive'));
    assert.equal(result.rows[0].values.VIN, '…000030'); assert.equal(result.rows[0].values.RegistrationPlate, 'TEST-30');
    assert.ok(!JSON.stringify(result).includes('SYNTHETICVIN'));
  } finally { f.close(); }
});
