import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { getReceivablesLedgerTotals, getReceivablesCustomerTotals, receivablesTotalsFromRows } from '../functions/_lib/receivables-ledger-summary.js';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE receivable_invoices (id TEXT, customer_id TEXT, currency TEXT, open_amount REAL, due_date TEXT, status TEXT, visto_invoice_id TEXT)');
  sqlite.exec('CREATE TABLE receivable_customers (id TEXT PRIMARY KEY, visto_company_id TEXT UNIQUE)');
  sqlite.exec(readFileSync(new URL('../migrations/modular/core/0011_receivable_ledger_publications.sql', import.meta.url), 'utf8'));
  const bindings = [];
  const db = { prepare(sql) {
    let values = [];
    return { bind(...args) { values = args; bindings.push(args.length); return this; },
      async all() { return { results: sqlite.prepare(sql).all(...values) }; },
      async first() { return sqlite.prepare(sql).get(...values) || null; }
    };
  }};
  const add = (...values) => sqlite.prepare('INSERT INTO receivable_invoices VALUES (?,?,?,?,?,?,?)').run(...values.slice(0, 6), values[6] || values[0]);
  const customer = (id, sourceId) => sqlite.prepare('INSERT INTO receivable_customers VALUES (?,?)').run(id, sourceId);
  function publication(current = 'current', published = current) {
    sqlite.prepare(`INSERT INTO receivable_ledger_publications
      (id,source_batch_id,source_version,mapping_revision,finance_revision,status,total_rows,started_at,updated_at,published_source_version)
      VALUES('vistos','batch',?,'mapping','finance','published_with_review',0,'2026-12-06','2026-12-06',?)`).run(current, published);
  }
  function review(version, row, invoiceId, companyId) {
    sqlite.prepare(`INSERT INTO receivable_ledger_publication_reviews
      (source_version,source_batch_id,row_number,source_invoice_id,finance_json,excluded,created_at)
      VALUES(?,'batch',?,?,?,1,'2026-12-06')`).run(version, row, invoiceId, JSON.stringify({ companyId, invoiceId }));
  }
  return { sqlite, db, add, bindings, customer, publication, review };
}

test('whole-ledger sums cover more than 5000 rows and never combine currencies', async () => {
  const {db,add} = fixture();
  for (let i=0;i<5001;i++) add(`czk-${i}`, 'c1','CZK',1.25,'2026-11-30','unpaid');
  add('eur','c1','EUR',10.4,'2026-11-30','partially_paid');
  add('unverified','c2','42',7,'2026-11-30','unpaid');
  for (const status of ['paid','overpaid','cancelled','void','needs_review','review','unknown']) {
    add(status,'c1','CZK',9000,'2026-01-01',status);
  }
  const totals = await getReceivablesLedgerTotals(db,'2026-12-06');
  assert.equal(totals.invoiceCount,5003);
  assert.equal(totals.totalOpen,null);
  assert.equal(totals.totalOverdue,null);
  assert.equal(totals.reviewInvoiceCount,3);
  assert.equal(totals.byCurrency.find(row=>row.currency==='CZK').totalOpen,6251.25);
  assert.equal(totals.byCurrency.find(row=>row.currency==='EUR').totalOpen,10.4);
  assert.equal(totals.byCurrency.find(row=>row.currency==='VISTOS:42').currencyVerified,false);
});

test('ageing respects supplied Prague business date and marks missing due dates', async () => {
  const {db,add}=fixture();
  add('due-today','c','CZK',10,'2026-12-06','unpaid');
  add('due-yesterday','c','CZK',20,'2026-12-05','unpaid');
  add('invalid-due','c','CZK',30,'broken','unpaid');
  const totals=await getReceivablesLedgerTotals(db,'2026-12-06');
  assert.equal(totals.totalOpen,60); assert.equal(totals.totalOverdue,20);
  assert.equal(totals.overdue1To15,20); assert.equal(totals.missingDueDateCount,1);
});

test('current zero balance is explicit; customer query chunks remain within D1 bindings', async () => {
  const {db,add,bindings}=fixture();
  const ids=Array.from({length:240},(_,i)=>`c${i}`);
  add('paid','c0','CZK',0,'2026-01-01','paid');
  add('open','c1','EUR',12.01,'2026-12-05','unpaid');
  const totals=await getReceivablesCustomerTotals(db,ids,'2026-12-06');
  assert.equal(totals.size,240);assert.equal(totals.get('c0').totalOpen,0);
  assert.deepEqual(totals.get('c0').byCurrency,[]);
  assert.equal(totals.get('c1').currency,'EUR');
  assert.ok(bindings.every(count=>count<=91));
  assert.equal(receivablesTotalsFromRows([]).totalOverdue,0);
});

test('manual holds remain unpaid balances and unresolved customer balances never become zero',async()=>{
  const {db,add}=fixture();
  add('legal','c1','CZK',100,'2026-12-01','legal_handoff');
  add('insolvency','c1','CZK',50,'2026-12-01','insolvency_hold');
  add('review','c2','CZK',200,'2026-12-01','needs_review');
  const totals=await getReceivablesCustomerTotals(db,['c1','c2'],'2026-12-06');
  assert.equal(totals.get('c1').totalOpen,150);
  assert.equal(totals.get('c1').complete,true);
  assert.equal(totals.get('c2').totalOpen,null);
  assert.equal(totals.get('c2').reviewInvoiceCount,1);
  assert.equal(totals.get('c2').complete,false);
});

test('excluded new invoices keep global and existing-customer totals incomplete without a CORE invoice', async () => {
  const { db, add, customer, publication, review } = fixture();
  customer('legacy-customer-key', 'source-company');
  customer('other-customer', 'other-company');
  add('known', 'legacy-customer-key', 'CZK', 50, '2026-12-01', 'unpaid');
  publication();
  review('current', 1, 'new-excluded-invoice', 'source-company');
  const global = await getReceivablesLedgerTotals(db, '2026-12-06');
  assert.equal(global.reviewInvoiceCount, 1);
  assert.equal(global.complete, false);
  assert.equal(global.totalOpen, null);
  assert.equal(global.byCurrency[0].totalOpen, 50, 'known subtotal is retained');
  const totals = await getReceivablesCustomerTotals(db, ['legacy-customer-key', 'other-customer'], '2026-12-06');
  assert.equal(totals.get('legacy-customer-key').reviewInvoiceCount, 1);
  assert.equal(totals.get('legacy-customer-key').totalOpen, null);
  assert.equal(totals.get('legacy-customer-key').complete, false);
  assert.equal(totals.get('other-customer').reviewInvoiceCount, 0);
  assert.equal(totals.get('other-customer').complete, true);
});

test('CORE and current/published diagnostics count one review per source invoice', async () => {
  const { db, add, customer, publication, review } = fixture();
  customer('first', 'company-first'); customer('second', 'company-second');
  add('core-review', 'first', 'CZK', 90, '2026-12-01', 'needs_review', 'source-core');
  add('core-corrected', 'first', 'CZK', 0, '2026-12-01', 'paid', 'source-corrected');
  publication('current', 'previous');
  review('current', 1, 'source-core', 'company-first');
  review('previous', 1, 'source-core', 'company-first');
  review('previous', 2, 'source-corrected', 'company-first');
  review('previous', 3, 'excluded', 'company-first');
  review('current', 2, 'excluded', 'company-second');
  review('obsolete', 1, 'obsolete-invoice', 'company-first');
  const global = await getReceivablesLedgerTotals(db, '2026-12-06');
  assert.equal(global.reviewInvoiceCount, 2);
  const totals = await getReceivablesCustomerTotals(db, ['first', 'second'], '2026-12-06');
  assert.equal(totals.get('first').reviewInvoiceCount, 1, 'CORE owns its existing invoice review state');
  assert.equal(totals.get('second').reviewInvoiceCount, 1, 'current source identity wins over a previous publication');
});

test('reviews without a resolved customer remain global and unknown invoice IDs are not collapsed', async () => {
  const { db, customer, publication, review } = fixture();
  customer('known-customer', 'known-company'); publication();
  review('current', 1, null, null);
  review('current', 2, null, 'company-not-in-core');
  const global = await getReceivablesLedgerTotals(db, '2026-12-06');
  assert.equal(global.reviewInvoiceCount, 2);
  assert.equal(global.unassignedReviewInvoiceCount, 2);
  assert.equal(global.complete, false);
  assert.equal(global.totalOpen, null);
  const totals = await getReceivablesCustomerTotals(db, ['known-customer'], '2026-12-06');
  assert.equal(totals.get('known-customer').reviewInvoiceCount, 0);
  assert.equal(totals.get('known-customer').totalOpen, 0);
});
