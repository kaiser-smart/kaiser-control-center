import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { runReceivablesVistosReconciliation as run, probeReceivablesVistosReconciliation as probe, getReceivablesVistosReconciliation as read,
  normalizeInvoiceDictionary, normalizeReconciliationInvoice, reconcileDetail, invoiceMinorUnits, reconciliationInvoiceComparable } from '../functions/_lib/receivables-vistos-reconciliation.js';
import { getReceivablesFinanceReferences, persistReceivablesFinanceReferences } from '../functions/_lib/receivables-finance-references.js';
import { invoiceAmounts, invoiceStatus } from '../functions/_lib/receivables-invoice-finance.js';
import { onRequestGet, onRequestPost } from '../functions/api/receivables/vistos/reconciliation.js';

const invoice = (id, extra = {}) => ({ Id: id, InvoiceNumber: `SYN-${id}`, BankReference2: String(id), Customer_FK: 11,
  Customer_FK_Caption: 'Synthetic customer', IssuedDate: '2026-11-01', DueDate: '2026-12-01', PriceWithTax: '100.00',
  AmountPaid: '0.00', RemainToPay: '100.00', IsPaid: false, Currency_FK: 7, Status_FK: 8, Modified: '2026-12-01T10:00:00Z', ...extra });
const paid = (id, extra = {}) => invoice(id, { AmountPaid: '100.00', RemainToPay: '0.00', IsPaid: true, ...extra });
const currency = () => normalizeInvoiceDictionary('Currency_FK', { kind: 'enumeration', name: 'SyntheticCurrency' }, [{ Id: 7, Description: 'CZK' }]);
const status = () => normalizeInvoiceDictionary('Status_FK', { kind: 'enumeration', name: 'SyntheticStatus' }, [{ Id: 8, Description: 'Vydaná' }, { Id: 9, Description: 'Storno' }]);
const proof = () => ({ financialDictionaries: { currency: currency(), status: status() } });

function database(archive = false) {
  const sqlite = new DatabaseSync(':memory:');
  if (archive) sqlite.exec(readFileSync(new URL('../migrations/0028_create_receivable_import_preview.sql', import.meta.url), 'utf8'));
  else sqlite.exec(`CREATE TABLE receivable_customers(id TEXT PRIMARY KEY,visto_company_id TEXT);
    CREATE UNIQUE INDEX idx_receivable_customers_visto_company ON receivable_customers(visto_company_id)
      WHERE visto_company_id IS NOT NULL AND visto_company_id <> '';
    CREATE TABLE receivable_invoices(id TEXT PRIMARY KEY,visto_invoice_id TEXT,invoice_number TEXT,variable_symbol TEXT,
    customer_id TEXT,visto_branch_id TEXT,issue_date TEXT,due_date TEXT,total_amount REAL,paid_amount REAL,open_amount REAL,currency TEXT,status TEXT,raw_payload TEXT DEFAULT '{}');
    CREATE UNIQUE INDEX idx_receivable_invoices_visto_invoice ON receivable_invoices(visto_invoice_id)
      WHERE visto_invoice_id IS NOT NULL AND visto_invoice_id <> '';
    CREATE INDEX idx_receivable_invoices_customer_status ON receivable_invoices(customer_id,status,due_date);`);
  const db = { sqlite, failBatch: false, prepare(sql) {
    let values = [];
    return { sql, bind(...args) { assert.ok(args.length <= 100, 'D1 binding limit'); values = args; this.values = args; return this; },
      async first() { if (db.inspectQuery) db.inspectQuery(sql, values); return sqlite.prepare(sql).get(...values) || null; },
      async all() { if (db.inspectQuery) db.inspectQuery(sql, values); return { results: sqlite.prepare(sql).all(...values) }; },
      async run() { const result = sqlite.prepare(sql).run(...values); return { meta: { changes: Number(result.changes) } }; } };
  }, async batch(statements) {
    assert.ok(statements.length < 1000, 'D1 query budget'); sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
        if (this.failBatch && /INSERT INTO receivable_import_rows/.test(statement.sql)) { this.failBatch = false; throw Error('Synthetic transaction failure'); }
      }
      sqlite.exec('COMMIT'); this.batchCount = (this.batchCount || 0) + 1;
      if (this.afterBatch) await this.afterBatch();
      return results;
    } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } };
  return db;
}

async function fixture(action) {
  const archive = database(true), core = database(), originalFetch = globalThis.fetch;
  const env = { DB_ARCHIVE: archive, DB_CORE: core, VISTOS_API_BASE_URL: 'https://source.invalid', VISTOS_API_USERNAME: 'synthetic', VISTOS_API_PASSWORD: 'synthetic' };
  const ctx = { archive, core, env, source: [invoice(1)], calls: [], details: new Map(), ignoredFilter: false, reverse: false, currencyLabel: 'CZK' };
  const masterState = { loadedRows: 0, totalRows: 0, syncedThrough: '2026-12-01T12:00:00Z', mappingRevision: 'old', invoiceLookback: { fromDate: '2024-12-01' } };
  archive.sqlite.prepare("INSERT INTO receivable_import_batches(id,source,import_kind,status,parser_summary_json) VALUES('master','vistos','vistos_invoice_snapshot','snapshot',?)").run(JSON.stringify(masterState));
  ctx.master = row => {
    const item = normalizeReconciliationInvoice(row, proof());
    const next = archive.sqlite.prepare("SELECT COALESCE(MAX(row_number),0)+1 AS n FROM receivable_import_rows WHERE batch_id='master'").get().n;
    archive.sqlite.prepare("INSERT INTO receivable_import_rows(id,batch_id,row_number,entity_kind,normalized_json,raw_payload) VALUES(?,'master',?,'invoice',?,?)")
      .run(`stable-master-${row.Id}`, next, JSON.stringify(item.invoice), JSON.stringify(item.raw));
    const count = archive.sqlite.prepare("SELECT COUNT(*) AS n FROM receivable_import_rows WHERE batch_id='master'").get().n;
    const summary = JSON.parse(archive.sqlite.prepare("SELECT parser_summary_json FROM receivable_import_batches WHERE id='master'").get().parser_summary_json);
    archive.sqlite.prepare("UPDATE receivable_import_batches SET row_count=?,parser_summary_json=? WHERE id='master'").run(count, JSON.stringify({ ...summary, loadedRows: count, totalRows: count }));
  };
  ctx.ledger = (row, extra = {}) => {
    const item = normalizeReconciliationInvoice(row, proof()).invoice;
    const companyId = item.customerCompanyId || '11';
    core.sqlite.prepare('INSERT OR IGNORE INTO receivable_customers(id,visto_company_id) VALUES(?,?)').run(`company-${companyId}`, companyId);
    core.sqlite.prepare(`INSERT OR REPLACE INTO receivable_invoices(id,visto_invoice_id,invoice_number,variable_symbol,customer_id,visto_branch_id,issue_date,due_date,total_amount,paid_amount,open_amount,currency,status,raw_payload)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(extra.id || `core-${row.Id}`, extra.noSource ? null : String(row.Id), item.invoiceNumber, item.variableSymbol, `company-${companyId}`, item.customerBranchId || null, item.issueDate,
      item.dueDate, item.totalAmount, item.paidAmount, item.openAmount, item.currency, extra.status || invoiceStatus(item), JSON.stringify(extra.raw || row));
  };
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body), method = Object.keys(body).find(key => ['LoginParam', 'GetSchemaEntity', 'GetPageParam', 'GetByIdParam', 'GetEnumerationParam'].includes(key));
    assert.ok(method, 'Only documented read methods may contact Vistos'); ctx.calls.push({ method, params: body[method] });
    if (method === 'LoginParam') return new Response(JSON.stringify({ status: 'OK' }), { headers: { 'set-cookie': 'VistosAccessToken=synthetic; Path=/' } });
    let data;
    if (method === 'GetSchemaEntity') {
      assert.equal(body[method].EntityName, 'InvoiceIssued');
      data = { Columns: Object.keys(invoice(1)).filter(key => !key.endsWith('_Caption')).map(ColumnName => ({ ColumnName,
        ...(ColumnName === 'Currency_FK' ? { EnumType: 'SyntheticCurrency' } : ColumnName === 'Status_FK' ? { EnumType: 'SyntheticStatus' } : {}) })) };
    } else if (method === 'GetEnumerationParam') {
      const params = body[method]; assert.equal(params.FilterText, null); assert.equal(params.ParentValue, null);
      assert.ok(['SyntheticCurrency', 'SyntheticStatus'].includes(params.EnumerationType));
      data = { Type: params.EnumerationType, Items: params.EnumerationType === 'SyntheticCurrency' ? [{ Id: 7, Description: ctx.currencyLabel }] : [{ Id: 8, Description: 'Vydaná' }, { Id: 9, Description: 'Storno' }] };
    } else if (method === 'GetPageParam') {
      const params = body[method]; assert.equal(params.EntityName, 'InvoiceIssued'); assert.deepEqual(params.SortOrder, [{ ColumnName: 'Id', Direction: 'asc' }]);
      assert.ok(!params.Filter?.IssuedDate_From && !params.Filter?.DueDate_To, 'All open invoices include all issue and due dates');
      const ordered = [...ctx.source].sort((a, b) => Number(a.Id) - Number(b.Id)); if (ctx.reverse) ordered.reverse();
      const selected = !ctx.ignoredFilter && params.Filter && Object.hasOwn(params.Filter, 'IsPaid') ? ordered.filter(row => row.IsPaid === params.Filter.IsPaid) : ordered;
      data = { data: selected.slice(params.Start, params.Start + params.Length), recordsTotal: ctx.source.length, recordsFiltered: selected.length };
    } else {
      const params = body[method]; assert.equal(params.EntityName, 'InvoiceIssued');
      const detail = ctx.details.has(params.EntityId) ? ctx.details.get(params.EntityId) : ctx.source.find(row => Number(row.Id) === params.EntityId);
      if (detail?.httpStatus) return new Response(JSON.stringify({ status: 'ERROR' }), { status: detail.httpStatus });
      data = detail || {};
    }
    return new Response(JSON.stringify({ status: 'OK', data }));
  };
  try { return await action(ctx); } finally { globalThis.fetch = originalFetch; archive.sqlite.close(); core.sqlite.close(); }
}
const start = ctx => run(ctx.env, { action: 'start', requestId: 'synthetic-reconciliation' });
const step = (ctx, batchId, options = {}) => run(ctx.env, { action: 'advance', batchId, detailLimit: 5, ...options });
async function until(ctx, batchId, predicate = value => value.complete, options = {}) {
  let result = await read(ctx.env, { batchId });
  for (let count = 0; !predicate(result); count++) { assert.ok(count < 100, 'Bounded fixture progress'); result = await step(ctx, batchId, options); }
  return result;
}
const masterRows = ctx => ctx.archive.sqlite.prepare("SELECT * FROM receivable_import_rows WHERE batch_id='master' ORDER BY row_number").all();
const masterState = ctx => JSON.parse(ctx.archive.sqlite.prepare("SELECT parser_summary_json FROM receivable_import_batches WHERE id='master'").get().parser_summary_json);

test('comparison of a full 80-row page uses the partial source-ID index on a 33k ledger without changing audit semantics', () => fixture(async ctx => {
  ctx.core.sqlite.exec(`BEGIN;
    WITH RECURSIVE n(v) AS(VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<4000)
    INSERT INTO receivable_customers(id,visto_company_id) SELECT 'company-'||v,CAST(v AS TEXT) FROM n;
    WITH RECURSIVE n(v) AS(VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<33000)
    INSERT INTO receivable_invoices(id,visto_invoice_id,invoice_number,customer_id,total_amount,paid_amount,open_amount,currency,status)
    SELECT 'core-'||v,CAST(v AS TEXT),'SYN-'||v,'company-11',100,100,0,'CZK','paid' FROM n;
    COMMIT;`);
  ctx.source = Array.from({ length: 80 }, (_, index) => invoice(index + 1));
  for (const row of ctx.source) ctx.ledger(row);
  ctx.ledger(invoice(1), { id: 'noncanonical-core-id' });
  ctx.ledger(invoice(78), { status: 'disputed', raw: { _ledgerPublication: { sourcePaymentStatus: 'unpaid' } } });
  ctx.core.sqlite.prepare("UPDATE receivable_invoices SET due_date='2027-01-01' WHERE visto_invoice_id='79'").run();
  ctx.core.sqlite.prepare("DELETE FROM receivable_invoices WHERE visto_invoice_id='80'").run();
  ctx.core.sqlite.exec('ANALYZE');
  const beforeChanges = ctx.core.sqlite.prepare('SELECT total_changes() count').get().count;
  const plans = [];
  ctx.core.inspectQuery = (sql, values) => {
    if (!sql.includes('reconciliation_company_source_id')) return;
    assert.equal(values.length, 80, 'exercise the actual maximum comparison page');
    const plan = ctx.core.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map(row => row.detail).join('\n');
    assert.match(plan, /SEARCH i USING (?:COVERING )?INDEX idx_receivable_invoices_visto_invoice \(visto_invoice_id=\?\)/);
    assert.doesNotMatch(plan, /SCAN i(?:\s|$)/, 'comparison must not scan the full ledger for each source page');
    assert.match(plan, /SEARCH c USING (?:COVERING )?INDEX .*\(id=\?\) LEFT-JOIN/);
    plans.push(plan);
  };
  const started = await start(ctx);
  const result = await until(ctx, started.batchId, value => value.phase === 'merge');
  assert.equal(plans.length, 1);
  assert.equal(result.compareCursor, 80);
  assert.equal(result.comparison.comparedRows, 80); assert.equal(result.comparison.verifiedRows, 80);
  assert.equal(result.comparison.reviewRows, 0); assert.equal(result.comparison.missingInCore, 1);
  assert.equal(result.comparison.changedInCore, 1); assert.equal(result.comparison.fieldDifferences.dueDate, 1);
  assert.equal(result.comparison.retainedManualHolds, 1);
  assert.equal(result.comparison.byCurrency.CZK.sourceOpenAmount, '8000.00');
  assert.equal(result.comparison.byCurrency.CZK.matchedCoreOpenAmount, '7900.00');
  assert.equal(ctx.core.sqlite.prepare("SELECT id FROM receivable_invoices WHERE visto_invoice_id='1'").get().id, 'noncanonical-core-id');
  assert.equal(ctx.core.sqlite.prepare('SELECT total_changes() count').get().count, beforeChanges, 'comparison is read-only in CORE');
}));

test('superseded full imports allow reconciliation start and merge while an equally dated active full still blocks merge', () => fixture(async ctx => {
  ctx.master(invoice(1));
  ctx.archive.sqlite.prepare("UPDATE receivable_import_batches SET created_at='2026-09-25 10:00:00' WHERE id='master'").run();
  ctx.archive.sqlite.prepare(`INSERT INTO receivable_import_batches(id,source,import_kind,status,row_count,created_at,updated_at,raw_payload)
    VALUES('historical-full','vistos','vistos_invoice_snapshot','snapshot_running',1,'2026-09-08 13:25:32','2026-12-06 12:00:00','{"historical":true}')`).run();
  ctx.archive.sqlite.prepare(`INSERT INTO receivable_import_rows(id,batch_id,row_number,entity_kind,raw_payload)
    VALUES('historical-evidence','historical-full',1,'invoice','{"preserve":"source evidence"}')`).run();
  const beforeBatch = ctx.archive.sqlite.prepare("SELECT * FROM receivable_import_batches WHERE id='historical-full'").get();
  const beforeRows = ctx.archive.sqlite.prepare("SELECT * FROM receivable_import_rows WHERE batch_id='historical-full'").all();
  const result = await start(ctx);
  assert.ok(result.batchId, 'historical full does not prevent starting the source audit');
  await until(ctx, result.batchId, value => value.phase === 'merge');
  ctx.archive.sqlite.prepare(`INSERT INTO receivable_import_batches(id,source,import_kind,status,created_at)
    VALUES('current-active','vistos','vistos_invoice_snapshot','snapshot_capped','2026-09-25T10:00:00Z')`).run();
  assert.equal((await step(ctx, result.batchId)).waitingReason, 'source_sync_pending');
  assert.equal((await read(ctx.env, { batchId: result.batchId })).appliedRows, 0, 'blocked merge cannot advance its cursor');
  ctx.archive.sqlite.prepare("DELETE FROM receivable_import_batches WHERE id='current-active'").run();
  assert.equal((await until(ctx, result.batchId)).complete, true);
  assert.deepEqual(ctx.archive.sqlite.prepare("SELECT * FROM receivable_import_batches WHERE id='historical-full'").get(), beforeBatch);
  assert.deepEqual(ctx.archive.sqlite.prepare("SELECT * FROM receivable_import_rows WHERE batch_id='historical-full'").all(), beforeRows);
}));

test('an old pending incremental still prevents reconciliation start before any source request', () => fixture(async ctx => {
  ctx.archive.sqlite.prepare(`INSERT INTO receivable_import_batches(id,source,import_kind,status,created_at)
    VALUES('old-delta','vistos','vistos_invoice_incremental','incremental_applying','2026-07-10 17:18:52')`).run();
  assert.equal((await start(ctx)).waitingReason, 'source_sync_pending');
  assert.equal(ctx.calls.length, 0);
}));

test('probe verifies boolean partition, stable order and schema-derived dictionaries without source writes', () => fixture(async ctx => {
  ctx.source = [invoice(1), paid(2), invoice(3)]; const result = await probe(ctx.env);
  assert.equal(result.filterVerified, true); assert.equal(result.orderVerified, true); assert.equal(result.expectedRows, 2);
  assert.equal(result.scanMode, 'all_unpaid_without_date_filter'); assert.equal(result.financialDictionaries.currency.codeById['7'], 'CZK');
  assert.equal(result.financialDictionaries.status.labelById['9'], 'Storno');
  assert.deepEqual((await getReceivablesFinanceReferences(ctx.env)).dictionaries, {}, 'GET probe does not persist references');
}));

test('ignored filter falls back to all history; labels and unstable order are never guessed', () => fixture(async ctx => {
  ctx.source = [invoice(1), paid(2)]; ctx.ignoredFilter = true; ctx.currencyLabel = 'Kč';
  const result = await probe(ctx.env); assert.equal(result.filterVerified, false); assert.equal(result.scanMode, 'all_history_without_date_filter');
  assert.equal(result.financialDictionaries.currency.status, 'unverified'); ctx.reverse = true;
  await assert.rejects(probe(ctx.env), error => error.code === 'receivables_reconciliation_order_unverified');
}));

test('durable reconciliation brings historical open rows and resolves paid CORE rows absent from the open list', () => fixture(async ctx => {
  ctx.master(invoice(1)); ctx.ledger(invoice(1)); ctx.ledger(invoice(3)); ctx.source = [paid(1), invoice(2, { IssuedDate: '2019-01-01' }), paid(3)];
  const original = masterState(ctx), result = await start(ctx); assert.equal((await start(ctx)).batchId, result.batchId, 'Start is idempotent');
  const complete = await until(ctx, result.batchId, undefined, { pageSize: 1 });
  assert.equal(complete.coreRowsAddedForDetail, 1); assert.equal(complete.masterRowsAddedForDetail, 1); assert.equal(complete.detailsRead, 2); assert.equal(complete.appendedRows, 2);
  const rows = masterRows(ctx), byId = new Map(rows.map(row => [JSON.parse(row.normalized_json).vistoInvoiceId, row]));
  assert.equal(JSON.parse(byId.get('1').normalized_json).paidAmount, 100); assert.equal(byId.get('1').id, 'stable-master-1');
  assert.equal(JSON.parse(byId.get('2').normalized_json).issueDate, '2019-01-01');
  assert.equal(masterState(ctx).syncedThrough, original.syncedThrough); assert.notEqual(masterState(ctx).mappingRevision, original.mappingRevision);
  assert.equal(masterState(ctx).reconciliationApplying, false);
  assert.equal(ctx.core.sqlite.prepare('SELECT open_amount FROM receivable_invoices').get().open_amount, 100, 'Reconciliation never writes CORE directly');
  ctx.ledger(paid(1)); ctx.ledger(invoice(2, { IssuedDate: '2019-01-01' })); ctx.ledger(paid(3));
  await run(ctx.env, { action: 'verify', batchId: result.batchId }); const verified = await until(ctx, result.batchId);
  assert.equal(verified.comparison.coreCoverageComplete, true); assert.equal(verified.comparison.verifiedRowsMatch, true);
  assert.equal(verified.comparison.byCurrency.CZK.sourceOpenAmount, '100.00');
}));

test('an open master row never published to CORE also needs a fresh detail when absent from the source open list', () => fixture(async ctx => {
  ctx.master(invoice(4)); ctx.source = [paid(4)]; const result = await start(ctx), complete = await until(ctx, result.batchId);
  assert.equal(complete.masterRowsAddedForDetail, 1); assert.equal(complete.coreRowsChecked, 0);
  assert.equal(JSON.parse(masterRows(ctx)[0].normalized_json).paidAmount, 100);
  assert.equal(JSON.parse(masterRows(ctx)[0].normalized_json).openAmount, 0);
}));

test('source-page transaction failure leaves its durable checkpoint unchanged and retry has no duplicates', () => fixture(async ctx => {
  ctx.source = [invoice(1), invoice(2), invoice(3)]; const result = await start(ctx); ctx.archive.failBatch = true;
  await assert.rejects(step(ctx, result.batchId, { pageSize: 2 }), /Synthetic transaction failure/);
  const failed = await read(ctx.env, { batchId: result.batchId }); assert.equal(failed.sourceRowsScanned, 0); assert.equal(failed.storedRows, 0);
  assert.equal(ctx.archive.sqlite.prepare('SELECT COUNT(*) AS n FROM receivable_import_rows WHERE batch_id=?').get(result.batchId).n, 0);
  const finished = await until(ctx, result.batchId, undefined, { pageSize: 2 }); assert.equal(finished.storedRows, 3);
  assert.equal(masterRows(ctx).length, 3);
}));

test('count changes and equal-count source edits require restart before master application', () => fixture(async ctx => {
  ctx.master(invoice(1)); const result = await start(ctx); ctx.source.push(invoice(2));
  await assert.rejects(step(ctx, result.batchId), error => error.restartRequired && error.code === 'receivables_reconciliation_source_changed');
  assert.equal((await read(ctx.env, { batchId: result.batchId })).restartRequired, true);
  const second = await run(ctx.env, { action: 'start', requestId: 'synthetic-second-attempt' });
  const scanned = await step(ctx, second.batchId); assert.equal(scanned.phase, 'confirm_source');
  ctx.source[0] = invoice(1, { AmountPaid: '10.00', RemainToPay: '90.00' });
  await assert.rejects(step(ctx, second.batchId), error => error.restartRequired); assert.equal(masterRows(ctx).length, 1);
  assert.equal(JSON.parse(masterRows(ctx)[0].normalized_json).paidAmount, 0);
}));

test('wrong or older GetById detail cannot overwrite a completed master', () => fixture(async ctx => {
  ctx.master(invoice(1)); ctx.ledger(invoice(1)); ctx.source = [paid(1)]; ctx.details.set(1, paid(2));
  const result = await start(ctx); await until(ctx, result.batchId, result => result.phase === 'details');
  await assert.rejects(step(ctx, result.batchId), error => error.code === 'receivables_reconciliation_detail_identity');
  assert.equal(JSON.parse(masterRows(ctx)[0].normalized_json).openAmount, 100);
  assert.throws(() => reconcileDetail(invoice(1), invoice(1, { Modified: '2025-01-01' })), error => error.code === 'receivables_reconciliation_detail_older');
}));

test('unavailable detail is quarantined while historical source amounts are preserved', () => fixture(async ctx => {
  ctx.master(invoice(1)); ctx.ledger(invoice(1)); ctx.source = []; ctx.details.set(1, { httpStatus: 404 });
  const result = await start(ctx), complete = await until(ctx, result.batchId);
  assert.equal(complete.unavailableDetails, 1); assert.equal(complete.comparison.reviewRows, 1);
  const row = masterRows(ctx)[0], raw = JSON.parse(row.raw_payload), normalized = JSON.parse(row.normalized_json);
  assert.equal(raw.PriceWithTax, '100.00'); assert.equal(raw.RemainToPay, '100.00'); assert.equal(raw.IsPaid, false);
  assert.equal(raw._sourceDetailUnavailable, true); assert.equal(row.preview_status, 'review');
  assert.ok(invoiceAmounts(normalized).quality.blockingFlags.includes('SOURCE_DETAIL_UNAVAILABLE'));
  assert.equal(normalized.totalAmount, 100); assert.equal(normalized.openAmount, 100); assert.equal(reconciliationInvoiceComparable(normalized), false);
}));

test('transient detail failure is retryable and cannot be marked unavailable or advance past it', () => fixture(async ctx => {
  ctx.ledger(invoice(1)); ctx.source = [paid(1)]; ctx.details.set(1, { httpStatus: 503 });
  const result = await start(ctx); await until(ctx, result.batchId, result => result.phase === 'details');
  await assert.rejects(step(ctx, result.batchId)); const failed = await read(ctx.env, { batchId: result.batchId });
  assert.equal(failed.detailCursor, 0); assert.equal(failed.unavailableDetails, 0); ctx.details.delete(1);
  assert.equal((await until(ctx, result.batchId)).detailsRead, 1);
}));

test('master merge preserves a newer source row and atomic failure cannot lose a page', () => fixture(async ctx => {
  ctx.master(invoice(1, { AmountPaid: '50.00', RemainToPay: '50.00', Modified: '2026-12-02T10:00:00Z' }));
  ctx.source = [invoice(1), invoice(2)]; const result = await start(ctx); await until(ctx, result.batchId, value => value.phase === 'merge');
  const previous = masterState(ctx); ctx.archive.failBatch = true; await assert.rejects(step(ctx, result.batchId));
  assert.equal(masterRows(ctx).length, 1); assert.equal(masterState(ctx).mappingRevision, previous.mappingRevision);
  assert.equal((await read(ctx.env, { batchId: result.batchId })).appliedRows, 0);
  const complete = await until(ctx, result.batchId); assert.equal(complete.newerMasterRowsPreserved, 1);
  assert.equal(JSON.parse(masterRows(ctx)[0].normalized_json).paidAmount, 50); assert.equal(masterRows(ctx).length, 2);
}));

test('verification rechecks all CORE open IDs and reports new extras, missing source IDs and manual holds separately', () => fixture(async ctx => {
  ctx.source = [invoice(1)]; ctx.ledger(invoice(1), { status: 'disputed', raw: { _ledgerPublication: { sourcePaymentStatus: 'unpaid' } } });
  const result = await start(ctx); await until(ctx, result.batchId);
  ctx.ledger(invoice(20)); ctx.ledger(invoice(21), { noSource: true });
  await run(ctx.env, { action: 'verify', batchId: result.batchId }); const complete = await until(ctx, result.batchId);
  assert.equal(complete.comparison.retainedManualHolds, 1); assert.equal(complete.comparison.changedInCore, 0);
  assert.equal(complete.comparison.extraCoreOpen, 1); assert.equal(complete.comparison.coreRowsWithoutSourceId, 1);
  assert.equal(complete.comparison.coreCoverageComplete, true); assert.equal(complete.comparison.verifiedRowsMatch, false);
}));

test('blocking metadata stays review while safe derived remainder is comparable and totals remain exact', () => {
  const withoutDue = normalizeReconciliationInvoice(invoice(1, { DueDate: null }), proof()).invoice;
  assert.equal(reconciliationInvoiceComparable(withoutDue), false);
  const derivedRaw = invoice(1); delete derivedRaw.RemainToPay;
  const derived = normalizeReconciliationInvoice(derivedRaw, proof()).invoice;
  assert.equal(derived.quality.status, 'warning'); assert.equal(reconciliationInvoiceComparable(derived), true);
  assert.equal(invoiceMinorUnits('90071992547409.99'), 9007199254740999n); assert.equal(invoiceMinorUnits('1.005'), 101n);
  assert.equal(invoiceMinorUnits(null), null); assert.equal(invoiceMinorUnits('not-a-number'), null);
  assert.equal(normalizeInvoiceDictionary('Currency_FK', 'synthetic', [{ Id: 1, Code: 'CZK' }, { Id: 1, Code: 'EUR' }]).status, 'unverified');
});

test('verification detects corrupted due date, company link and invoice identity even when all amounts agree', () => fixture(async ctx => {
  ctx.source = [invoice(1), invoice(2), invoice(3)]; for (const row of ctx.source) ctx.ledger(row);
  const result = await start(ctx); await until(ctx, result.batchId);
  ctx.core.sqlite.prepare("UPDATE receivable_invoices SET due_date='2027-01-01' WHERE visto_invoice_id='1'").run();
  ctx.core.sqlite.prepare("INSERT INTO receivable_customers(id,visto_company_id) VALUES('other-company','22')").run();
  ctx.core.sqlite.prepare("UPDATE receivable_invoices SET customer_id='other-company' WHERE visto_invoice_id='2'").run();
  ctx.core.sqlite.prepare("UPDATE receivable_invoices SET invoice_number='WRONG-NUMBER',variable_symbol='999',raw_payload=? WHERE visto_invoice_id='3'").run(JSON.stringify({ vistoInvoiceId: '999' }));
  await run(ctx.env, { action: 'verify', batchId: result.batchId }); const verified = await until(ctx, result.batchId);
  assert.equal(verified.comparison.changedInCore, 3); assert.equal(verified.comparison.verifiedRowsMatch, false);
  assert.deepEqual(verified.comparison.fieldDifferences, { dueDate: 1, customerCompanyId: 1, sourceInvoiceId: 1, invoiceNumber: 1, variableSymbol: 1 });
  for (const row of ctx.source) ctx.ledger(row);
  ctx.core.sqlite.prepare("UPDATE receivable_invoices SET due_date='2026-12-01T00:00:00' WHERE visto_invoice_id='1'").run();
  await run(ctx.env, { action: 'verify', batchId: result.batchId }); const repaired = await until(ctx, result.batchId);
  assert.equal(repaired.comparison.changedInCore, 0); assert.equal(repaired.comparison.verifiedRowsMatch, true);
}));

test('a failed dictionary refresh cannot erase verified references, and a held lease blocks source access', () => fixture(async ctx => {
  const saved = await persistReceivablesFinanceReferences(ctx.env, proof().financialDictionaries);
  await persistReceivablesFinanceReferences(ctx.env, { currency: { field: 'Currency_FK', status: 'unverified' } });
  const readback = await getReceivablesFinanceReferences(ctx.env); assert.deepEqual(readback.mappingOptions.currencyCodeBySourceId, saved.mappingOptions.currencyCodeBySourceId);
  ctx.archive.sqlite.prepare("INSERT INTO receivable_import_batches(id,source,import_kind,status,raw_payload,updated_at) VALUES('receivables-vistos-full-sync-lease','vistos','vistos_invoice_sync_lease','locked','other',?)").run(new Date(Date.now() + 60000).toISOString());
  const result = await start(ctx); assert.equal(result.syncBusy, true); assert.equal(ctx.calls.length, 0);
}));

test('a confirmed changed or removed schema reference revokes the old verified mapping when the new lookup is unavailable', () => fixture(async ctx => {
  const original = currency(); await persistReceivablesFinanceReferences(ctx.env, { currency: original });
  const retained = await persistReceivablesFinanceReferences(ctx.env, { currency: { field: 'Currency_FK', reference: original.reference, status: 'unverified', reason: 'vistos_api_unavailable' } });
  assert.equal(retained.mappingOptions.currencyMappingVerified, true);
  const changed = await persistReceivablesFinanceReferences(ctx.env, { currency: { field: 'Currency_FK', reference: { kind: 'enumeration', name: 'ChangedCurrencyReference' }, status: 'unverified', reason: 'vistos_api_unavailable' } });
  assert.equal(changed.mappingOptions.currencyMappingVerified, false); assert.deepEqual(changed.mappingOptions.currencyCodeBySourceId, {});
  assert.equal(changed.dictionaries.currency.reason, 'schema_reference_changed');
  assert.equal((await getReceivablesFinanceReferences(ctx.env)).mappingOptions.currencyMappingVerified, false, 'Revocation must persist even when no verified dictionary remains');
  await persistReceivablesFinanceReferences(ctx.env, { currency: original });
  const removed = await persistReceivablesFinanceReferences(ctx.env, { currency: { field: 'Currency_FK', reference: null, schemaReferenceObserved: true, status: 'unverified', reason: 'schema_reference_missing' } });
  assert.equal(removed.mappingOptions.currencyMappingVerified, false);
}));

test('GET and POST reject unauthenticated requests before any Vistos access', () => fixture(async ctx => {
  const env = { ...ctx.env, AUTH_MODE: 'mock' };
  const get = await onRequestGet({ env, request: new Request('https://app.invalid/api/receivables/vistos/reconciliation?section=probe') });
  const post = await onRequestPost({ env, request: new Request('https://app.invalid/api/receivables/vistos/reconciliation', { method: 'POST', body: JSON.stringify({ action: 'start', requestId: 'synthetic-unauthenticated' }) }) });
  assert.equal(get.status, 401); assert.equal(post.status, 401); assert.equal(ctx.calls.length, 0);
}));

test('stepsPerRun batches at most ten durable database steps, defaults to one and stops before and after source phases', () => fixture(async ctx => {
  ctx.source = [];
  for (let id = 1; id <= 1000; id++) ctx.master(paid(id));
  const started = await start(ctx); await until(ctx, started.batchId, result => result.phase === 'master_checks');
  const callsBefore = ctx.calls.length;
  const bounded = await step(ctx, started.batchId, { stepsPerRun: 1000 });
  assert.equal(bounded.stepsCompleted, 10); assert.equal(bounded.masterCursor, 800); assert.equal(bounded.masterRowsChecked, 800);
  assert.equal((await read(ctx.env, { batchId: started.batchId })).masterCursor, 800);
  const single = await step(ctx, started.batchId); assert.equal(single.stepsCompleted, 1); assert.equal(single.masterCursor, 880);
  const beforeDetails = await step(ctx, started.batchId, { stepsPerRun: 10 });
  assert.equal(beforeDetails.stepsCompleted, 3); assert.equal(beforeDetails.phase, 'details'); assert.equal(beforeDetails.masterRowsChecked, 1000);
  assert.equal(ctx.calls.length, callsBefore, 'Database loops cannot start a Vistos detail request');
  const afterDetails = await step(ctx, started.batchId, { stepsPerRun: 10 });
  assert.equal(afterDetails.stepsCompleted, 1); assert.equal(afterDetails.phase, 'compare', 'Stop after the detail phase even when no details were needed');
  const done = await step(ctx, started.batchId, { stepsPerRun: 10 }); assert.equal(done.stepsCompleted, 2); assert.equal(done.complete, true);
  assert.equal((await step(ctx, started.batchId, { stepsPerRun: 10 })).stepsCompleted, 0);
}));

test('stepsPerRun never multiplies source pages and respects the database time budget', () => fixture(async ctx => {
  ctx.source = [invoice(1), invoice(2), invoice(3)]; const started = await start(ctx), callsBefore = ctx.calls.length;
  const scanned = await step(ctx, started.batchId, { stepsPerRun: 10, pageSize: 1 });
  assert.equal(scanned.stepsCompleted, 1); assert.equal(scanned.sourceRowsScanned, 1);
  assert.equal(ctx.calls.length - callsBefore, 2, 'Exactly one login and one source page');
  for (let id = 1; id <= 200; id++) ctx.master(paid(id));
  await until(ctx, started.batchId, result => result.phase === 'master_checks');
  const originalNow = Date.now, initialNow = originalNow();
  ctx.archive.afterBatch = () => { ctx.archive.afterBatch = null; Date.now = () => initialNow + 21000; };
  try {
    Date.now = () => initialNow;
    const result = await step(ctx, started.batchId, { stepsPerRun: 10 });
    assert.equal(result.stepsCompleted, 1); assert.equal(result.masterCursor, 80);
  } finally { Date.now = originalNow; }
  assert.equal((await read(ctx.env, { batchId: started.batchId })).masterCursor, 80);
}));

test('each database step checks lease ownership and keeps the last committed cursor after lease loss', () => fixture(async ctx => {
  ctx.source = []; for (let id = 1; id <= 200; id++) ctx.master(paid(id));
  const started = await start(ctx); await until(ctx, started.batchId, result => result.phase === 'master_checks');
  ctx.archive.afterBatch = () => {
    ctx.archive.afterBatch = null;
    ctx.archive.sqlite.prepare("UPDATE receivable_import_batches SET raw_payload='new-owner' WHERE id='receivables-vistos-full-sync-lease'").run();
  };
  await assert.rejects(step(ctx, started.batchId, { stepsPerRun: 10 }), error => error.code === 'receivables_snapshot_lease_lost');
  const saved = await read(ctx.env, { batchId: started.batchId }); assert.equal(saved.masterCursor, 80); assert.equal(saved.masterRowsChecked, 80);
  assert.equal(ctx.archive.sqlite.prepare("SELECT raw_payload FROM receivable_import_batches WHERE id='receivables-vistos-full-sync-lease'").get().raw_payload, 'new-owner');
  ctx.archive.sqlite.prepare("UPDATE receivable_import_batches SET updated_at='1970-01-01' WHERE id='receivables-vistos-full-sync-lease'").run();
  const resumed = await step(ctx, started.batchId, { stepsPerRun: 10 }); assert.equal(resumed.masterRowsChecked, 200); assert.equal(resumed.phase, 'details');
}));
