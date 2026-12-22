import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { syncReceivablesVistosLedger as publish, getReceivablesLedgerPublicationStatus as status } from '../functions/_lib/receivables-ledger-sync.js';
import { getLatestReceivablesVistosInvoiceSnapshot as snapshot, createReceivablesVistosInvoiceIncrementalSnapshot as incremental,
  advanceReceivablesVistosInvoiceIncrementalSnapshot as continueIncremental } from '../functions/_lib/receivables-vistos-invoice-snapshot.js';
import { onRequestPost as internal } from '../functions/api/receivables/vistos/invoice-sync-internal.js';

function fixture(count = 1, migration = true) {
  const sqlite = new DatabaseSync(':memory:');
  for (const path of ['0027_create_receivables_core.sql', '0028_create_receivable_import_preview.sql',
    '0033_expand_receivables_payment_rating.sql', ...(migration ? ['modular/core/0011_receivable_ledger_publications.sql'] : [])]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${path}`, import.meta.url), 'utf8'));
  }
  const db = { sqlite, transactions: 0, queries: 0, sourcePages: [], prepare(sql) {
    const self = this; let values = [];
    return { sql, bind(...items) { assert.ok(items.length <= 100, 'D1 bound parameter budget'); values = items; this.boundValues = items; return this; },
      async first() { self.queries++;
        if (self.overloadRead && sql === "SELECT * FROM receivable_ledger_publications WHERE id = ?") {
          self.overloadRead = false; throw Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
        }
        return sqlite.prepare(sql).get(...values) || null; },
      async all() { self.queries++;
        if (self.overloadSourceRead && sql.includes('WITH bounded')) {
          self.overloadSourceRead = false; throw Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
        }
        const rows = sqlite.prepare(sql).all(...values);
        if (sql.includes('WITH bounded')) { self.sourcePages.push(rows); assert.ok(rows.length <= 250);
          assert.ok(Buffer.byteLength(JSON.stringify(rows)) < 1_510_000, 'source page bounded before transfer'); }
        return { results: rows }; },
      async run() { self.queries++;
        if (sql.includes("SET updated_at = '1970-01-01'") && self.overloadRelease) {
          self.releaseAttempts = (self.releaseAttempts || 0) + 1;
          if (self.releaseCommitThenLose) sqlite.prepare(sql).run(...values);
          self.overloadRelease--;
          if (self.releaseNewOwner) sqlite.prepare("UPDATE receivable_import_batches SET raw_payload='other-owner',updated_at='2099-01-01' WHERE id='receivables-vistos-full-sync-lease'").run();
          throw Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
        }
        if (self.failAck && sql.includes('SET parser_summary_json=?') && values[0]?.includes('ledgerPublication')) {
          self.failAck = false; throw Error('injected archive acknowledgement failure'); }
        const r = sqlite.prepare(sql).run(...values); return { meta: { changes: Number(r.changes) } }; }
    };
  }, async batch(statements) {
    this.transactions++;
    if (this.inspectBatch) this.inspectBatch(statements);
    if (this.beforeBatch) { const f = this.beforeBatch; this.beforeBatch = null; f(); }
    sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
        if (this.failAtomic && statement.sql.includes('UPDATE receivable_invoices')) { this.failAtomic = false; throw Error('injected transaction failure'); }
        if (this.overloadsRemaining && statement.sql.includes('UPDATE receivable_invoices')) {
          this.overloadsRemaining--; throw Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
        }
        if (this.overloadedUntil && Date.now() < this.overloadedUntil && statement.sql.includes('UPDATE receivable_invoices')) {
          this.windowRejections = (this.windowRejections || 0) + 1;
          throw Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
        }
      }
      sqlite.exec('COMMIT');
      if (this.afterCommit) { const f = this.afterCommit; this.afterCommit = null; f(); }
      if (this.loseAck) { this.loseAck = false; throw Error('injected committed response loss'); }
      if (this.overloadAfterCommit) {
        this.overloadAfterCommit = false; throw Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
      }
      return results;
    } catch (error) {
      if (sqlite.isTransaction) sqlite.exec('ROLLBACK');
      if (this.afterRollback) { const f = this.afterRollback; this.afterRollback = null; f(); }
      throw error;
    }
  } };
  const env = { DB_CORE: db, DB_ARCHIVE: db, DB_AUDIT: db };
  const summary = { invoiceEntity: 'InvoiceIssued', mappingRevision: 'initial', syncedThrough: '2026-12-06T10:30:00.000Z' };
  sqlite.prepare(`INSERT INTO receivable_import_batches(id,source,import_kind,status,row_count,parser_summary_json,raw_payload)
    VALUES('master','vistos','vistos_invoice_snapshot','snapshot',?,?,?)`).run(count, JSON.stringify(summary), '{}');
  function seed(id, overrides = {}, normalized = {}) {
    const raw = { Id: String(id), PriceWithTax: 120, AmountPaid: 0, RemainToPay: 120, IsPaid: false,
      Currency_FK: '970', Customer_FK: 'customer', ...overrides };
    const invoice = { vistoInvoiceId: String(id), customerCompanyId: 'customer', invoiceNumber: `INV-${id}`,
      variableSymbol: String(id), dueDate: '2026-11-30', issueDate: '2026-11-01', totalAmount: 0, paidAmount: 0, openAmount: 0,
      currency: 'CZK', ...normalized };
    sqlite.prepare(`INSERT INTO receivable_import_rows(id,batch_id,row_number,entity_kind,preview_status,normalized_json,raw_payload)
      VALUES(?,'master',?,'invoice','ready',?,?) ON CONFLICT(id) DO UPDATE SET normalized_json=excluded.normalized_json,raw_payload=excluded.raw_payload`)
      .run(`row-${id}`, Number(id), JSON.stringify(invoice), JSON.stringify(raw));
  }
  for (let id = 1; id <= count; id++) seed(id);
  function version(name, extra = {}) {
    const prior = JSON.parse(sqlite.prepare("SELECT parser_summary_json FROM receivable_import_batches WHERE id='master'").get().parser_summary_json);
    sqlite.prepare("UPDATE receivable_import_batches SET parser_summary_json=? WHERE id='master'").run(JSON.stringify({ ...prior, mappingRevision: name, ...extra }));
  }
  const invoice = id => sqlite.prepare('SELECT * FROM receivable_invoices WHERE visto_invoice_id=?').get(String(id));
  return { sqlite, db, env, seed, version, invoice, close: () => sqlite.close() };
}
const run = (f, options = {}) => publish(f.env, { persist: true, ...options });

{
  // Exercise the actual prepared publication SQL against a production-scale
  // synthetic ledger. Query-plan assertions fail before a regressed full scan
  // can consume unbounded CPU; elapsed time is deliberately not the assertion.
  const f = fixture(250);
  f.sqlite.exec(`BEGIN;
    WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<4000)
    INSERT INTO receivable_customers(id,visto_company_id,company_name)
      SELECT 'scale-customer-'||v,CAST(v AS TEXT),'Synthetic old name' FROM n;
    WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<30000)
    INSERT INTO receivable_invoices(id,visto_invoice_id,invoice_number,customer_id,total_amount,paid_amount,open_amount,raw_payload)
      SELECT 'scale-invoice-'||v,CAST(v AS TEXT),'OLD-'||v,'scale-customer-'||(v%4000+1),150,0,150,'{"historical":true}' FROM n;
    COMMIT; ANALYZE;`);
  for (let id = 1; id <= 250; id++) {
    const companyId = String(id % 4000 + 1);
    f.seed(id, { Customer_FK: companyId }, { customerCompanyId: companyId, customerCompanyName: `Current synthetic ${companyId}` });
  }
  f.seed(249, { Customer_FK: '250', PriceWithTax: null, AmountPaid: null, RemainToPay: null }, { customerCompanyId: '250' });
  f.seed(250, { Customer_FK: '251', AmountPaid: 120, RemainToPay: 0, IsPaid: true }, { customerCompanyId: '251' });
  f.sqlite.prepare("UPDATE receivable_invoices SET status='disputed' WHERE visto_invoice_id='248'").run();
  const beforeFirst = f.invoice(1), beforeUntouched = f.invoice(30000);
  const beforeCustomer = f.sqlite.prepare("SELECT * FROM receivable_customers WHERE visto_company_id='2'").get();
  let inspectedBatches = 0;
  f.db.inspectBatch = statements => {
    const plans = statements.map(statement => ({ sql: statement.sql,
      plan: f.sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.boundValues).map(row => row.detail).join('\n') }));
    const customerUpdate = plans.find(row => row.sql.includes('UPDATE receivable_customers AS c'));
    assert.match(customerUpdate.plan, /SEARCH c USING (?:COVERING )?INDEX idx_receivable_customers_visto_company \(visto_company_id=\?\)/);
    assert.doesNotMatch(customerUpdate.plan, /SCAN c(?:\s|$)/);
    const invoiceUpdates = plans.filter(row => row.sql.includes('UPDATE receivable_invoices AS i'));
    assert.equal(invoiceUpdates.length, 2, 'known amounts and quarantine both need indexed joins');
    for (const { plan } of invoiceUpdates) {
      assert.match(plan, /SEARCH i USING (?:COVERING )?INDEX idx_receivable_invoices_visto_invoice \(visto_invoice_id=\?\)/);
      assert.doesNotMatch(plan, /SCAN i(?:\s|$)/);
    }
    const customerLookups = plans.filter(row => row.sql.includes('SELECT id FROM receivable_customers WHERE'));
    assert.equal(customerLookups.length, 2, 'insert and update both resolve existing customer IDs');
    for (const { plan } of customerLookups) {
      assert.match(plan, /SEARCH receivable_customers USING (?:COVERING )?INDEX idx_receivable_customers_visto_company \(visto_company_id=\?\)/);
      assert.doesNotMatch(plan, /SCAN receivable_customers(?:\s|$)/);
    }
    inspectedBatches++;
  };
  f.db.failAtomic = true;
  await assert.rejects(run(f, { limit: 250, maxPages: 1 }));
  assert.deepEqual(f.invoice(1), beforeFirst, 'failed scale page rolls back money');
  assert.deepEqual(f.sqlite.prepare("SELECT * FROM receivable_customers WHERE visto_company_id='2'").get(), beforeCustomer);
  assert.equal((await status(f.env)).processedRows, 0);
  assert.equal((await status(f.env)).cursor, 0);
  const result = await run(f, { limit: 250, maxPages: 1 });
  assert.equal(result.done, true); assert.equal(result.pages, 1); assert.equal(result.publication.processedRows, 250);
  assert.equal(result.publication.publishedRows, 249); assert.equal(result.publication.excludedRows, 1);
  assert.equal(f.invoice(1).id, 'scale-invoice-1'); assert.equal(f.invoice(1).customer_id, 'scale-customer-2');
  assert.equal(f.invoice(1).open_amount, 120); assert.equal(f.invoice(248).status, 'disputed');
  assert.equal(f.invoice(249).open_amount, 150); assert.equal(f.invoice(249).status, 'needs_review');
  assert.equal(f.invoice(250).open_amount, 0); assert.equal(f.invoice(250).status, 'paid');
  assert.deepEqual(f.invoice(30000), beforeUntouched, 'unrelated ledger rows remain untouched');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 30000);
  assert.equal(inspectedBatches, 2, 'the exact SQL plans are verified for failure and retry');
  f.close();
}

{
  const f = fixture(1);
  f.seed(1, { Id: '' }, { vistoInvoiceId: '' });
  f.sqlite.prepare("INSERT INTO receivable_customers(id,company_name) VALUES('legacy-customer','Synthetic legacy')").run();
  f.sqlite.prepare(`INSERT INTO receivable_invoices(id,visto_invoice_id,invoice_number,customer_id,total_amount,paid_amount,open_amount,status)
    VALUES('legacy-empty','','LEGACY','legacy-customer',150,0,150,'unpaid')`).run();
  const before = f.sqlite.prepare("SELECT * FROM receivable_invoices WHERE id='legacy-empty'").get();
  const result = await run(f);
  assert.equal(result.publication.excludedRows, 1);
  assert.deepEqual(f.sqlite.prepare("SELECT * FROM receivable_invoices WHERE id='legacy-empty'").get(), before,
    'an unavailable source ID cannot quarantine an unrelated legacy empty-ID invoice');
  f.close();
}

{
  const f = fixture(1);
  f.sqlite.prepare("UPDATE receivable_import_batches SET created_at='2026-09-25 10:00:00' WHERE id='master'").run();
  for (const [index, state] of ['snapshot_loading', 'snapshot_running', 'snapshot_capped'].entries()) {
    const id = `historical-full-${index}`;
    f.sqlite.prepare(`INSERT INTO receivable_import_batches(id,source,import_kind,status,row_count,created_at,updated_at,raw_payload)
      VALUES(?,'vistos','vistos_invoice_snapshot',?,1,'2026-09-08 13:25:32','2026-12-06 12:00:00','{"historical":true}')`).run(id, state);
    f.sqlite.prepare(`INSERT INTO receivable_import_rows(id,batch_id,row_number,entity_kind,normalized_json,raw_payload)
      VALUES(?,?,1,'invoice','{"historical":true}','{"preserve":"source evidence"}')`).run(`${id}-row`, id);
  }
  const oldBatches = () => f.sqlite.prepare("SELECT * FROM receivable_import_batches WHERE id LIKE 'historical-full-%' ORDER BY id").all();
  const oldRows = () => f.sqlite.prepare("SELECT * FROM receivable_import_rows WHERE batch_id LIKE 'historical-full-%' ORDER BY id").all();
  const beforeBatches = oldBatches(), beforeRows = oldRows();
  assert.equal((await status(f.env)).waitingReason, null, 'superseded full imports do not block status');
  const result = await run(f);
  assert.equal(result.done, true); assert.equal(result.publication.publishedRows, 1, 'only current completed master is published');
  assert.equal(f.invoice(1).open_amount, 120);
  assert.deepEqual(oldBatches(), beforeBatches, 'historical statuses and metadata remain untouched');
  assert.deepEqual(oldRows(), beforeRows, 'historical invoice evidence is retained');
  f.close();
}

{
  const f = fixture(501);
  let result = await run(f, { limit: 250, maxPages: 1, offset: 999999 });
  assert.equal(result.publication.processedRows, 250, 'caller offset cannot skip durable work');
  assert.equal(result.done, false); assert.equal(result.publication.stale, true);
  result = await run(f);
  assert.equal(result.pages, 2); assert.equal(result.done, true); assert.equal(result.runnerAcknowledged, true);
  assert.equal(result.publication.publishedRows, 501); assert.equal(result.publication.reviewCount, 0, 'currency warning is not review');
  assert.equal(f.invoice(1).open_amount, 120, 'raw source replaces legacy normalized zero');
  assert.equal(f.invoice(1).currency, 'VISTOS:970', 'unverified ID never becomes CZK');
  const before = f.db.transactions;
  assert.equal((await run(f)).writesLedger, false); assert.equal(f.db.transactions, before, 'completed version only acknowledges');
  const previousVersion = result.publication.currentSourceVersion;
  f.seed(1, { AmountPaid: 120, RemainToPay: 0, IsPaid: true }); f.version('payment-change');
  result = await run(f);
  assert.equal(result.done, true); assert.notEqual(result.publication.currentSourceVersion, previousVersion);
  assert.equal(f.invoice(1).status, 'paid'); assert.equal(f.invoice(1).open_amount, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 501);
  assert.ok(f.db.queries < 500, 'bounded page queries, not per-invoice SQL');
  f.close();
}

{
  const f = fixture(2); await run(f);
  f.seed(1, { PriceWithTax: null, AmountPaid: null, RemainToPay: null });
  f.seed(2, { _sourceDetailUnavailable: true });
  f.seed(3, { PriceWithTax: null, AmountPaid: null, RemainToPay: null });
  f.sqlite.prepare("UPDATE receivable_import_batches SET row_count=3 WHERE id='master'").run(); f.version('unknown');
  const result = await run(f);
  assert.equal(result.publication.status, 'published_with_review'); assert.equal(result.publication.excludedRows, 3);
  assert.equal(f.invoice(1).open_amount, 120); assert.equal(f.invoice(1).status, 'needs_review');
  assert.equal(f.invoice(2).open_amount, 120); assert.equal(f.invoice(2).status, 'needs_review');
  assert.equal(f.invoice(3), undefined, 'unknown new money cannot be fabricated into NOT NULL zero columns');
  const reviews = f.sqlite.prepare('SELECT * FROM receivable_ledger_publication_reviews').all();
  assert.equal(reviews.length, 3); assert.ok(reviews.some(r => r.reasons_json.includes('SOURCE_DETAIL_UNAVAILABLE')));
  f.close();
}

{
  const f = fixture(2); f.db.failAtomic = true;
  await assert.rejects(run(f));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 0);
  assert.equal((await status(f.env)).processedRows, 0, 'checkpoint rolled back with money');
  assert.equal((await run(f)).done, true); f.close();
}

{
  const f = fixture(300); f.db.loseAck = true;
  await assert.rejects(run(f, { maxPages: 1 }));
  assert.equal((await status(f.env)).processedRows, 250, 'committed cursor survives lost reply');
  const result = await run(f);
  assert.equal(result.pages, 1); assert.equal(result.publication.processedRows, 300);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 300); f.close();
}

{
  const f = fixture(300); f.db.afterCommit = () => f.version('changed-during-page');
  await assert.rejects(run(f), error => error.code === 'receivables_publication_source_changed');
  const observed = await status(f.env); assert.equal(observed.stale, true); assert.equal(observed.publishedAt, null);
  const result = await run(f); assert.equal(result.done, true); assert.equal(result.publication.processedRows, 300); f.close();
}

{
  const f = fixture(2); f.db.beforeBatch = () => f.sqlite.prepare("UPDATE receivable_ledger_publications SET lease_owner='another-owner',revision=revision+1").run();
  await assert.rejects(run(f), error => error.code === 'receivables_publication_lease_lost');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 0, 'every write is guarded');
  assert.equal(f.sqlite.prepare('SELECT lease_owner FROM receivable_ledger_publications').get().lease_owner, 'another-owner', 'cleanup cannot release someone else');
  f.close();
}

{
  const f = fixture(1); f.db.failAck = true;
  const first = await run(f); assert.equal(first.done, true); assert.equal(first.runnerAcknowledged, false);
  const before = f.db.transactions;
  const retry = await run(f); assert.equal(retry.runnerAcknowledged, true); assert.equal(retry.writesLedger, false);
  assert.equal(f.db.transactions, before, 'archive ACK retry does not touch money'); f.close();
}

{
  const f = fixture(2); f.seed(2, { Status_FK: 'disputed' }); await run(f);
  f.sqlite.prepare("UPDATE receivable_invoices SET status='disputed' WHERE visto_invoice_id='1'").run();
  f.seed(1, { IsPaid: true, AmountPaid: 120, RemainToPay: 0 });
  f.seed(2, { IsPaid: true, AmountPaid: 120, RemainToPay: 0 }); f.version('paid'); await run(f);
  assert.equal(f.invoice(1).status, 'disputed', 'manual hold survives valid payment update');
  assert.equal(JSON.parse(f.invoice(1).raw_payload)._ledgerPublication.manualStatus, 'disputed');
  assert.equal(f.invoice(2).status, 'paid', 'source-derived dispute follows later source payment');
  f.seed(1, { _sourceDetailUnavailable: true }); f.version('missing-detail'); await run(f);
  assert.equal(f.invoice(1).status, 'needs_review'); assert.equal(f.invoice(1).open_amount, 0);
  f.seed(1, { IsPaid: true, AmountPaid: 120, RemainToPay: 0 }); f.version('restored'); await run(f);
  assert.equal(f.invoice(1).status, 'disputed', 'manual hold provenance survives temporary quarantine'); f.close();
}

{
  const f = fixture(1);
  for (let n = 0; n < 5; n++) {
    f.seed(1, {}, { dueDate: '' }); f.version(`review-${n}`); await run(f);
    assert.ok(f.sqlite.prepare('SELECT COUNT(DISTINCT source_version) n FROM receivable_ledger_publication_reviews').get().n <= 2);
  }
  f.seed(1); f.version('valid-warning'); const result = await run(f);
  assert.equal(result.publication.reviewCount, 0); assert.equal(f.invoice(1).status, 'unpaid'); f.close();
}

{
  const f = fixture(1);
  f.version('merge-in-progress', { reconciliationApplying: true });
  assert.equal((await run(f)).publication.waitingReason, 'reconciliation_applying');
  assert.equal((await incremental(f.env)).waitingReason, 'reconciliation_applying');
  assert.equal((await continueIncremental(f.env)).waitingReason, 'reconciliation_applying');
  f.version('merge-complete', { reconciliationApplying: false });
  f.sqlite.prepare("UPDATE receivable_import_rows SET preview_status='review',issue_code='MISSING_TOTAL_AMOUNT' WHERE batch_id='master'").run();
  const before = f.sqlite.prepare('SELECT total_changes() n').get().n;
  const read = await snapshot(f.env);
  assert.equal(read.rows[0].invoice.openAmount, 120); assert.equal(read.rows[0].invoice.currency, 'VISTOS:970');
  assert.equal(read.rows[0].previewStatus, 'ready'); assert.equal(read.rows[0].issueCode, '', 'stale saved preview issues are recomputed');
  assert.equal(f.sqlite.prepare('SELECT total_changes() n').get().n, before, 'GET normalization performs no writes');
  f.sqlite.prepare(`INSERT INTO receivable_import_batches(id,source,import_kind,status) VALUES('delta','vistos','vistos_invoice_incremental','incremental_applying')`).run();
  assert.equal((await run(f)).publication.waitingReason, 'source_sync_pending'); f.close();
  const missing = fixture(1, false); const s = await status(missing.env);
  assert.equal(s.stale, true); assert.equal(s.waitingReason, 'publication_migration_missing'); missing.close();
}

{
  const f = fixture(21);
  const result = await run(f, { limit: 1, maxPages: 999 });
  assert.equal(result.pages, 20); assert.equal(result.done, false); assert.equal(result.publication.processedRows, 20);
  assert.equal((await run(f)).done, true); f.close();
  const busy = fixture(1);
  busy.sqlite.prepare(`INSERT INTO receivable_import_batches(id,source,import_kind,status,raw_payload,updated_at)
    VALUES('receivables-vistos-full-sync-lease','vistos','vistos_invoice_sync_lease','locked','other',?)`).run(new Date(Date.now() + 60_000).toISOString());
  const blocked = await run(busy);
  assert.equal(blocked.publication.waitingReason, 'source_busy');
  assert.equal(busy.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 0); busy.close();
}

{
  const f = fixture(4);
  for (let i = 1; i <= 4; i++) f.seed(i, { Note: 'ž'.repeat(200_000) });
  const result = await run(f); assert.equal(result.done, true); assert.ok(result.pages >= 2, 'UTF-8 byte limit also bounds normalized payload');
  f.close();
  const huge = fixture(1); huge.seed(1, { Note: 'ž'.repeat(800_000) });
  await assert.rejects(run(huge), e => e.code === 'receivables_publication_row_too_large');
  assert.equal((await status(huge.env)).cursor, 0, 'oversized row is never silently skipped'); huge.close();
}

{
  const f = fixture(1); let fetches = 0; const original = globalThis.fetch;
  globalThis.fetch = async () => { fetches++; throw Error('must not contact source or payments'); };
  try {
    const unauthorized = await internal({ env: { ...f.env, RECEIVABLES_RUNNER_TOKEN: 'secret-test' },
      request: new Request('https://example.test', { method: 'POST', body: '{"action":"publish"}' }) });
    assert.equal(unauthorized.status, 401); assert.equal(f.db.queries, 0, 'authentication precedes DB');
    const response = await internal({ env: { ...f.env, RECEIVABLES_RUNNER_TOKEN: 'secret-test' }, request: new Request('https://example.test', {
      method: 'POST', headers: { Authorization: 'Bearer secret-test' }, body: '{"action":"publish"}' }) });
    assert.equal(response.status, 200); const value = await response.json();
    assert.equal(value.writesLedger, true); assert.equal(value.ledgerPublication.status, 'published');
    assert.equal(value.sendsCustomerCommunication, false); assert.equal(value.importsKbPayments, false); assert.equal(fetches, 0);
  } finally { globalThis.fetch = original; f.close(); }
}

console.log('Durable invoice publication: cursor, atomicity, leases, raw finance, manual holds, review retention, source barrier, UTF-8 bounds and internal auth passed.');

{
  const f = fixture(101); f.db.overloadsRemaining = 1;
  const result = await run(f, { limit: 100 });
  assert.equal(result.done, true); assert.equal(result.overloadRecoveries, 1);
  assert.equal(result.attempts, 4); assert.equal(result.pages, 3);
  assert.equal(result.publication.processedRows, 101);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 101);
  assert.deepEqual(f.db.sourcePages.map(rows => rows.length), [100, 50, 50, 1],
    'after an atomic rollback the next source read uses the unchanged cursor and half-sized pages');
  f.close();
}
{
  const f = fixture(101); f.db.overloadAfterCommit = true;
  const result = await run(f, { limit: 100 });
  assert.equal(result.done, true); assert.equal(result.recoveredPages, 1);
  assert.equal(result.publication.processedRows, 101); assert.equal(result.pages, 2);
  assert.equal(result.attempts, 2);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 101);
  assert.deepEqual(f.db.sourcePages.map(rows => rows.length), [100, 1],
    'a committed overload reply never replays the first page or its counters');
  f.close();
}
{
  const f = fixture(2); f.db.overloadAfterCommit = true;
  const result = await run(f);
  assert.equal(result.done, true); assert.equal(result.recoveredPages, 1);
  assert.equal(result.pages, 1); assert.equal(result.attempts, 1);
  assert.equal(result.publication.processedRows, 2); f.close();
}
{
  const f = fixture(101); f.db.afterCommit = () => { f.db.overloadRead = true; };
  const result = await run(f, { limit: 100 });
  assert.equal(result.done, true); assert.equal(result.recoveredPages, 1);
  assert.equal(result.pages, 2, 'overload in the checkpoint read counts the committed page exactly once');
  assert.equal(result.publication.processedRows, 101); f.close();
}
{
  const f = fixture(10); f.db.overloadsRemaining = 99;
  await assert.rejects(run(f, { limit: 8 }));
  assert.equal(f.db.transactions, 2, 'the unchanged 20s budget cannot accommodate a second exponential cooldown');
  assert.deepEqual(f.db.sourcePages.map(rows => rows.length), [8, 4]);
  assert.equal((await status(f.env)).processedRows, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 0);
  f.db.overloadsRemaining = 0;
  assert.equal((await run(f)).done, true, 'the following invocation resumes the original durable cursor');
  f.close();
}
{
  const f = fixture(10); f.db.overloadsRemaining = 1;
  await assert.rejects(run(f, { limit: 8, maxPages: 1 }));
  assert.equal(f.db.transactions, 1, 'a failed attempt also consumes the caller batch budget');
  assert.equal((await status(f.env)).processedRows, 0); f.close();
}
{
  const f = fixture(10); f.db.overloadsRemaining = 1;
  f.db.afterRollback = () => f.version('source-changed-during-overload');
  await assert.rejects(run(f), e => e.code === 'receivables_publication_source_changed');
  assert.equal(f.db.transactions, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 0);
  f.close();
}
{
  const f = fixture(101); f.db.afterCommit = () => {
    f.sqlite.prepare('UPDATE receivable_ledger_publications SET last_row_number=last_row_number+1').run();
  };
  f.db.overloadAfterCommit = true;
  await assert.rejects(run(f, { limit: 100 }), e => e.code === 'receivables_publication_progress_unverified');
  assert.equal(f.db.transactions, 1, 'an unexplained durable transition cannot be replayed');
  f.close();
}
{
  const f = fixture(101); f.db.afterCommit = () => {
    f.sqlite.prepare("UPDATE receivable_ledger_publications SET lease_owner='other-owner'").run();
  };
  f.db.overloadAfterCommit = true;
  await assert.rejects(run(f, { limit: 100 }), e => e.code === 'receivables_publication_progress_unverified');
  assert.equal(f.db.transactions, 1); f.close();
}
console.log('Publication overload recovery: rollback, committed reply loss, read failure, bounded retries, source and ownership changes passed.');

{
  const f = fixture(10); f.db.overloadedUntil = Date.now() + 10_000;
  const result = await run(f, { limit: 8 });
  assert.equal(result.done, true);
  assert.equal(result.overloadRecoveries, 1);
  assert.equal(f.db.windowRejections, 1, 'no repeat write enters the same 10s rejection window');
  assert.equal(result.publication.processedRows, 10);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 10);
  assert.deepEqual(f.db.sourcePages.map(rows => rows.length), [8, 4, 4, 2]);
  f.close();
}
{
  const f = fixture(10); f.db.overloadsRemaining = 1;
  const now = Date.now;
  f.db.afterRollback = () => { const late = now() + 19_000; Date.now = () => late; };
  try {
    await assert.rejects(run(f, { limit: 8 }));
    assert.equal(f.db.transactions, 1, 'insufficient time budget defers rather than sleeping past the deadline');
  } finally { Date.now = now; }
  assert.equal((await status(f.env)).processedRows, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM receivable_invoices').get().n, 0);
  assert.equal((await run(f)).done, true, 'the next invocation resumes without duplicate or skipped rows');
  f.close();
}
console.log('Overload cooldown: same-window suppression, unchanged deadline and durable next-invocation resume passed.');

{
  const f = fixture(101); f.db.overloadSourceRead = true;
  const result = await run(f, { limit: 100 });
  assert.equal(result.done, true); assert.equal(result.overloadRecoveries, 1);
  assert.equal(result.attempts, 4); assert.equal(result.pages, 3);
  assert.equal(f.db.transactions, 3, 'a source-page read failure cannot create a write batch');
  assert.equal(result.publication.processedRows, 101); f.close();
}
{
  for (const committed of [false, true]) {
    const f = fixture(2); f.db.overloadRelease = 1; f.db.releaseCommitThenLose = committed;
    const result = await run(f);
    assert.equal(result.done, true);
    assert.equal(f.sqlite.prepare("SELECT updated_at FROM receivable_import_batches WHERE id='receivables-vistos-full-sync-lease'").get().updated_at, '1970-01-01');
    assert.equal(result.publication.processedRows, 2);
    f.close();
  }
}
{
  const f = fixture(2); f.db.overloadRelease = 1; f.db.releaseNewOwner = true;
  const result = await run(f);
  assert.equal(result.done, true);
  const lease = f.sqlite.prepare("SELECT raw_payload,updated_at FROM receivable_import_batches WHERE id='receivables-vistos-full-sync-lease'").get();
  assert.equal(lease.raw_payload, 'other-owner'); assert.equal(lease.updated_at, '2099-01-01',
    'release retry cannot unlock a later owner'); f.close();
}
{
  const f = fixture(2); f.db.overloadRelease = 99;
  await assert.rejects(run(f));
  assert.equal(f.db.releaseAttempts, 3, 'source lease release also has a strict retry ceiling');
  assert.equal((await status(f.env)).processedRows, 2, 'release failure cannot roll back or duplicate committed money');
  f.close();
}
{
  const f = fixture(101);
  const response = await internal({ env: { ...f.env, RECEIVABLES_RUNNER_TOKEN: 'synthetic-token' },
    request: new Request('https://example.test', { method: 'POST',
      headers: { Authorization: 'Bearer synthetic-token' }, body: '{"action":"publish"}' }) });
  assert.equal(response.status, 200);
  assert.deepEqual(f.db.sourcePages.map(rows => rows.length), [50, 50, 1],
    'scheduled publication uses smaller pages without increasing the attempt budget');
  assert.equal((await status(f.env)).processedRows, 101); f.close();
}
console.log('Publication source-read backpressure and owner-scoped lease-release recovery passed.');
