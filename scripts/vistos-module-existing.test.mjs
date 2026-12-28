import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readVistosExistingInvoiceState, readVistosExistingInvoicePage } from '../functions/_lib/vistos-module-existing.js';
import { readVistosModuleOverview, readVistosModuleEntity } from '../functions/_lib/vistos-module.js';
import { vistosModuleDefinition, visibleVistosModuleColumns } from '../functions/_lib/vistos-module-registry.js';
import { vistosModuleQuery } from '../functions/_lib/vistos-module-live.js';
import { getReceivablesLedgerPublicationStatus } from '../functions/_lib/receivables-ledger-sync.js';

function fixture() {
  const sqlite = new DatabaseSync(':memory:'), queries = [];
  sqlite.exec(`CREATE TABLE receivable_ledger_publications(id TEXT PRIMARY KEY,source_batch_id TEXT,source_version TEXT,
    published_source_version TEXT,status TEXT,source_synced_through TEXT,published_source_synced_through TEXT,
    published_at TEXT,updated_at TEXT,published_rows INTEGER);
    CREATE TABLE receivable_import_batches(id TEXT PRIMARY KEY,source TEXT,import_kind TEXT,status TEXT,
      updated_at TEXT,parser_summary_json TEXT,raw_payload TEXT,row_count INTEGER,created_at TEXT DEFAULT '2026-12-01T00:00:00Z');
    CREATE TABLE receivable_invoices(id TEXT PRIMARY KEY,source_snapshot_batch_id TEXT,visto_invoice_id TEXT,
      customer_id TEXT,issue_date TEXT,invoice_number TEXT,raw_payload TEXT,data_quality_flags_json TEXT,updated_at TEXT,
      total_amount REAL,paid_amount REAL,open_amount REAL);
    CREATE INDEX idx_receivable_invoices_snapshot_customer ON receivable_invoices(source_snapshot_batch_id,customer_id,issue_date);
    CREATE UNIQUE INDEX idx_receivable_invoices_visto_invoice ON receivable_invoices(visto_invoice_id)
      WHERE visto_invoice_id IS NOT NULL AND visto_invoice_id<>'';`);
  for (const migration of ['vistos-archive/0001_isolated_vistos_archive.sql','vistos-archive/0002_source_field_chunks.sql',
    'vistos-archive/0003_vistos_module_scope.sql','modular/core/0006_vistos_integration_controls.sql']) {
    sqlite.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  }
  const contract = { installation: 'synthetic', apiOrigin: 'https://source.example.test', revision: 'synthetic-contract', companyIds: ['1'], entities: {} };
  sqlite.prepare('INSERT INTO vistos_integration_contracts VALUES(?,?,?,?,?)').run('synthetic', contract.revision, JSON.stringify(contract), 'synthetic', '2026-12-01');
  sqlite.prepare('INSERT INTO receivable_ledger_publications VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('vistos','synthetic-invoice-batch','current-version','previous-version','publishing',
      '2026-12-14T05:30:00Z','2026-12-13T23:00:00Z','2026-12-13T23:10:00Z','2026-12-14T05:45:00Z',99999);
  sqlite.prepare('INSERT INTO receivable_import_batches(id,source,import_kind,status,updated_at,parser_summary_json,raw_payload,row_count) VALUES(?,?,?,?,?,?,?,?)')
    .run('synthetic-invoice-batch','vistos','vistos_invoice_snapshot','snapshot','2026-12-14T05:30:00Z',
      JSON.stringify({ invoiceEntity: 'InvoiceIssued' }), '{}', 100);
  const defaultRaw = id => ({ Id: Number(id), InvoiceNumber: 'SYN-' + id,
    PriceWithTax: '1234.5600', AmountPaid: '234.5600', RemainToPay: '1000.0000', IsPaid: false,
    Currency_FK: { Id: 90, Caption: 'CZK', Password: 'NEVER' }, Modified: '2026-12-14T05:15:00Z',
    CustomerEmail: 'NEVER_PRIVATE@example.test', Password: 'NEVER_SECRET' });
  const add = (id, { raw = defaultRaw(id), payload = {}, batch = 'synthetic-invoice-batch', storedId = id } = {}) => {
    const normalized = { vistoInvoiceId: id, invoiceNumber: 'SYN-' + id, customerCompanyId: '7', dueDate: '2026-12-31',
      variableSymbol: String(id), totalAmount: 0, paidAmount: 0, openAmount: 0, ...payload };
    if (raw !== undefined && raw !== false) normalized.raw = raw;
    sqlite.prepare('INSERT INTO receivable_invoices VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('ledger-' + id, batch, storedId, 'customer-7', '2026-12-01', 'SYN-' + id, JSON.stringify(normalized), '[]',
        '2026-12-14T05:45:00Z', 0, 0, 0);
  };
  add('1');
  const missingRemainder = defaultRaw('2'); delete missingRemainder.RemainToPay;
  add('2', { raw: missingRemainder });
  add('3', { raw: { ...defaultRaw('3'), AmountPaid: null, PriceWithTax: '200.00', RemainToPay: '200.00' } });
  add('4', { raw: false });
  add('5', { raw: { ...defaultRaw('5'), IsPaid: true, PriceWithTax: '100.00', AmountPaid: '0.00', RemainToPay: '1.00' } });
  add('91', { batch: 'unrelated-manual-import', storedId: null });
  add('92', { batch: 'older-vistos-batch' });
  const db = { prepare(sql) {
    assert.match(sql.trim(), /^(SELECT|WITH)\b/, 'Read provider must not mutate business data');
    let values = [];
    return { bind(...args) { values = args; return this; },
      async first() { queries.push({ sql, values }); return sqlite.prepare(sql).get(...values) || null; },
      async all() { queries.push({ sql, values }); return { results: sqlite.prepare(sql).all(...values) }; } };
  }, async batch(statements) {
    sqlite.exec('BEGIN');
    try { const result = []; for (const statement of statements) result.push(await statement.all()); sqlite.exec('COMMIT'); return result; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } };
  const env = { DB_CORE: db, DB_ARCHIVE: db, VISTOS_INSTALLATION_ID: 'synthetic', VISTOS_API_BASE_URL: 'https://source.example.test/API' };
  const scope = { db, installation: 'synthetic', companies: ['1'], rights: { finance: true, personal: false }, user: { id: 'synthetic-admin', role: 'admin' } };
  const definition = vistosModuleDefinition('InvoiceIssued');
  const query = search => vistosModuleQuery(new URLSearchParams(search), visibleVistosModuleColumns(definition, scope.rights));
  const state = () => readVistosExistingInvoiceState(env, scope, contract);
  const read = async (search = '', provided) => readVistosExistingInvoicePage(env, scope, contract, definition, query(search), provided || await state());
  const alterPayload = (id, transform) => {
    const row = sqlite.prepare('SELECT raw_payload FROM receivable_invoices WHERE visto_invoice_id=?').get(id);
    sqlite.prepare('UPDATE receivable_invoices SET raw_payload=? WHERE visto_invoice_id=?').run(JSON.stringify(transform(JSON.parse(row.raw_payload))), id);
  };
  return { sqlite, queries, db, env, scope, contract, definition, query, state, read, add, alterPayload, close: () => sqlite.close() };
}

test('existing invoices prove source-batch provenance and count current projection, never publication counters', async () => {
  const f = fixture();
  try {
    const state = await f.state();
    assert.equal(state.metadata.available, true); assert.equal(state.metadata.count, 5);
    assert.equal(state.metadata.sourceEntity, 'InvoiceIssued'); assert.equal(state.metadata.nativeModule, 'receivables');
    assert.equal(state.metadata.completeness, 'partial'); assert.equal(state.metadata.healthStatus, 'partial');
    assert.equal(state.metadata.stale, true); assert.equal(state.metadata.nativeStatus, 'publishing');
    assert.equal(state.metadata.sourceUpdatedAt, '2026-12-14T05:30:00Z');
    assert.equal(state.metadata.projectionUpdatedAt, '2026-12-14T05:45:00Z');
    assert.ok(Date.parse(state.metadata.countObservedAt) > Date.parse(state.metadata.sourceUpdatedAt));
    const count = f.queries.find(query => query.sql.startsWith('SELECT COUNT(*)'));
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + count.sql).all(...count.values);
    assert.ok(plan.some(row => row.detail.includes('COVERING INDEX idx_receivable_invoices_snapshot_customer')), JSON.stringify(plan));
    assert.ok(f.queries.every(query => !/SELECT[^]*raw_payload[^]*FROM receivable_invoices/.test(query.sql)), 'Overview does not hydrate invoice payloads');
    assert.ok(!JSON.stringify(state.metadata).includes('99999'));
    assert.equal(state.metadata.storedCount, undefined); assert.equal(state.metadata.importedCount, undefined);
  } finally { f.close(); }
});

test('invoice native default source is connected independently of Vistos archive import status', async () => {
  const f = fixture();
  try {
    const overview = await readVistosModuleOverview(f.env, f.scope);
    const invoices = overview.entities.find(item => item.entity === 'InvoiceIssued');
    assert.equal(invoices.defaultMode, 'existing'); assert.equal(invoices.connected, true);
    assert.equal(invoices.storedCount, 0); assert.equal(invoices.importStatus, 'not_imported');
    assert.equal(invoices.count, 5); assert.equal(invoices.existingCount, 5); assert.equal(invoices.syncStatus, 'managed_by_module');
    assert.equal(invoices.archiveSyncStatus, 'not_configured');
    const page = await readVistosModuleEntity(f.env, f.scope, 'InvoiceIssued', new URLSearchParams('pageSize=2'));
    assert.equal(page.source.mode, 'existing'); assert.equal(page.pagination.total, 5);
    const payment = overview.entities.find(item => item.entity === 'Payment');
    assert.equal(payment.connected, false); assert.equal(payment.existingReadAvailable, false, 'Manual/bank transactions are not Vistos Payment');
  } finally { f.close(); }
});

test('native invoice pages are bounded, retain source IDs, exclude unrelated batches and never reveal raw objects', async () => {
  const f = fixture();
  try {
    const first = await f.read('pageSize=2'), second = await f.read('pageSize=2&page=2');
    assert.deepEqual(first.rows.map(row => row.id), ['1','2']); assert.deepEqual(second.rows.map(row => row.id), ['3','4']);
    assert.equal(first.pagination.hasNext, true); assert.equal(second.pagination.hasPrevious, true);
    assert.equal(first.source.countVerified, true); assert.equal(first.source.snapshotIsolationVerified, true);
    assert.equal(first.source.completeness, 'partial'); assert.equal(first.source.stale, true);
    assert.equal(first.rows[0].values.PriceWithTax, '1234.5600'); assert.equal(first.rows[0].values.AmountPaid, '234.5600');
    assert.equal(first.rows[0].values.RemainToPay, '1000.0000'); assert.equal(first.rows[0].quality.status, 'ready');
    assert.equal(first.rows[0].values.Currency_FK.id, '90'); assert.equal(first.rows[0].values.Currency_FK.caption, 'CZK');
    assert.ok(!JSON.stringify(first).includes('NEVER')); assert.ok(!JSON.stringify(first).includes('ledger-'));
    const exact = await f.read('id=3'); assert.equal(exact.rows[0].id, '3'); assert.equal(exact.pagination.total, 1);
    const excluded = await f.read('id=92'); assert.equal(excluded.status, 'empty'); assert.equal(excluded.pagination.total, 0);
    await assert.rejects(f.read('pageSize=2&page=4'), error => error.status === 409);
    assert.ok(f.queries.filter(query => query.sql.includes('FROM receivable_invoices')).every(query => query.sql.includes('source_snapshot_batch_id=?')));
    const exactQuery = f.queries.find(query => query.sql.startsWith('SELECT COUNT(*)') && query.sql.includes('visto_invoice_id=?'));
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + exactQuery.sql).all(...exactQuery.values);
    assert.ok(plan.some(row => row.detail.includes('idx_receivable_invoices_visto_invoice')), JSON.stringify(plan));
  } finally { f.close(); }
});

test('source null/no-payment is supported; missing, derived, contradictory and legacy zero amounts remain visibly unverified', async () => {
  const f = fixture();
  try {
    const result = await f.read();
    assert.equal(result.rows[1].values.RemainToPay, null, 'Computed remainder is not a source RemainToPay');
    assert.equal(result.rows[1].quality.status, 'warning');
    assert.equal(result.rows[2].values.AmountPaid, '0', 'The existing verified invoice contract defines explicit null plus IsPaid:false');
    assert.equal(result.rows[3].quality.status, 'review'); assert.equal(result.rows[3].quality.amountsKnown, false);
    for (const row of result.rows.slice(3)) for (const field of ['PriceWithTax','AmountPaid','RemainToPay']) assert.equal(row.values[field], null);
    assert.equal(result.rows[4].quality.status, 'review'); assert.equal(result.rows[4].quality.contradictory, true);
    f.sqlite.prepare("UPDATE receivable_invoices SET data_quality_flags_json='[\"SOURCE_DETAIL_UNAVAILABLE\"]' WHERE visto_invoice_id='1'").run();
    const unavailable = await f.read('id=1');
    assert.equal(unavailable.rows[0].quality.status, 'review'); assert.equal(unavailable.rows[0].values.PriceWithTax, null);
  } finally { f.close(); }
});

test('missing invoice metadata retains review while consistent source monetary values remain readable', async () => {
  for (const [field, flag] of [['dueDate','MISSING_DUE_DATE'], ['invoiceNumber','MISSING_INVOICE_NUMBER'], ['variableSymbol','MISSING_VARIABLE_SYMBOL']]) {
    const f = fixture();
    try {
      f.alterPayload('1', payload => ({ ...payload, [field]: null }));
      const { rows } = await f.read('id=1');
      assert.equal(rows[0].quality.status, 'review');
      assert.ok(rows[0].quality.flags.includes(flag));
      assert.equal(rows[0].quality.amountsKnown, true);
      assert.equal(rows[0].quality.contradictory, false);
      assert.equal(rows[0].values.PriceWithTax, '1234.5600');
      assert.equal(rows[0].values.AmountPaid, '234.5600');
      assert.equal(rows[0].values.RemainToPay, '1000.0000');
    } finally { f.close(); }
  }
  const f = fixture();
  try {
    f.alterPayload('1', payload => {
      const { RemainToPay, ...raw } = payload.raw;
      return { ...payload, dueDate: null, raw };
    });
    const { rows } = await f.read('id=1');
    assert.equal(rows[0].quality.status, 'review');
    assert.ok(rows[0].quality.flags.includes('MISSING_DUE_DATE'));
    assert.equal(rows[0].values.PriceWithTax, '1234.5600');
    assert.equal(rows[0].values.AmountPaid, '234.5600');
    assert.equal(rows[0].values.RemainToPay, null, 'A computed balance remains distinct from source evidence');
  } finally { f.close(); }
});

test('finance parser aliases are never relabeled as different original Vistos source fields', async () => {
  const f = fixture();
  try {
    f.alterPayload('1', payload => {
      const { PriceWithTax, AmountPaid, RemainToPay, ...raw } = payload.raw;
      return { ...payload, raw: { ...raw, TotalPrice: PriceWithTax, PaidAmount: AmountPaid, OpenAmount: RemainToPay } };
    });
    const result = await f.read('id=1');
    assert.equal(result.rows[0].quality.status, 'ready', 'The shared parser may interpret normalized finance aliases');
    for (const field of ['PriceWithTax','AmountPaid','RemainToPay']) assert.equal(result.rows[0].values[field], null,
      'The original-source view cannot rename aliases into an unobserved field');
  } finally { f.close(); }
});

test('native finance, Vistos, complete company scope and installation are required before projection access', async () => {
  for (const alter of [
    f => { f.scope.rights.finance = false; },
    f => { f.scope.user = { id: 'synthetic-restricted', role: 'readonly', allowedModules: ['vistos'], deniedModules: ['receivables'] }; },
    f => { f.scope.user = { id: 'synthetic-restricted', role: 'readonly', allowedModules: ['receivables'], deniedModules: ['vistos'] }; },
    f => { f.contract.companyIds = ['1','2']; },
    f => { f.scope.installation = 'different'; },
    f => { f.env.VISTOS_API_BASE_URL = 'https://different.example.test/API'; }
  ]) {
    const f = fixture();
    try {
      alter(f); const state = await f.state();
      assert.equal(state.metadata.available, false); assert.equal(state.metadata.count, null); assert.equal(f.queries.length, 0);
      await assert.rejects(f.read('', state), error => [403,503].includes(error.status));
      assert.equal(f.queries.length, 0);
    } finally { f.close(); }
  }
});

test('a wrong provider, entity or import kind cannot become InvoiceIssued or a fake empty list', async () => {
  for (const change of [
    "UPDATE receivable_import_batches SET source='manual'",
    "UPDATE receivable_import_batches SET import_kind='bank_csv'",
    "UPDATE receivable_import_batches SET parser_summary_json='{\"invoiceEntity\":\"Payment\"}'",
    "UPDATE receivable_import_batches SET status='failed'",
    'DELETE FROM receivable_ledger_publications'
  ]) {
    const f = fixture();
    try {
      f.sqlite.exec(change); const state = await f.state();
      assert.equal(state.metadata.available, false); assert.equal(state.metadata.count, null);
      await assert.rejects(f.read('', state), error => error.status === 503);
    } finally { f.close(); }
  }
});

test('changed projection counts refresh per page and a fully published projection still does not claim full Vistos history', async () => {
  const f = fixture();
  try {
    const state = await f.state();
    f.add('6');
    const page = await f.read('pageSize=2', state); assert.equal(page.pagination.total, 6); assert.equal(page.source.count, 6);
    const nativeStatus = await getReceivablesLedgerPublicationStatus(f.env);
    f.sqlite.prepare("UPDATE receivable_ledger_publications SET status='published',source_version=?,published_source_version=?")
      .run(nativeStatus.currentSourceVersion, nativeStatus.currentSourceVersion);
    const published = await f.state(); assert.equal(published.metadata.stale, false); assert.equal(published.metadata.completeness, 'partial');
    f.sqlite.prepare('UPDATE receivable_import_batches SET row_count=row_count+1 WHERE id=?').run('synthetic-invoice-batch');
    const advanced = await f.state();
    assert.equal(advanced.metadata.available, true); assert.equal(advanced.metadata.stale, true, 'A saved published state cannot hide a newer source snapshot');
  } finally { f.close(); }
});

test('malformed source IDs and oversized payloads stop bounded reading instead of returning misleading data', async () => {
  for (const change of [
    f => f.alterPayload('1', payload => ({ ...payload, raw: { ...payload.raw, Id: 999 } })),
    f => f.alterPayload('1', payload => ({ ...payload, vistoInvoiceId: '999' })),
    f => f.sqlite.exec("UPDATE receivable_invoices SET visto_invoice_id='01' WHERE visto_invoice_id='1'")
  ]) {
    const f = fixture();
    try { change(f); await assert.rejects(f.read('pageSize=1'), error => error.code === 'vistos_existing_identity_unverified'); }
    finally { f.close(); }
  }
  const f = fixture();
  try {
    f.alterPayload('1', payload => ({ ...payload, extra: 'large'.repeat(210000) }));
    await assert.rejects(f.read('pageSize=1'), error => error.status === 413);
    const pageQuery = f.queries.find(query => query.sql.startsWith('WITH bounded'));
    assert.ok(pageQuery.sql.includes('running_bytes<=?')); assert.ok(pageQuery.values.includes(1_000_000));
    const state = await f.state();
    for (const broken of [{ ...f.query(''), pageSize: 500 }, { ...f.query(''), offset: -1 },
      { ...f.query(''), columns: [{ key: 'Password', type: 'text' }] }]) {
      await assert.rejects(readVistosExistingInvoicePage(f.env, f.scope, f.contract, f.definition, broken, state), error => error.status === 400);
    }
  } finally { f.close(); }
});
