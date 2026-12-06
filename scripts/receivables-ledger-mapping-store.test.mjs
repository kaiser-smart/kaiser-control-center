import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { getReceivablesVistosLedgerMapping as mapping } from "../functions/_lib/receivables-vistos-ledger-mapping.js";

const options = { today: "2026-12-02", enrichCustomers: false, probeCustomerLink: false, limit: 80 };

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0028_create_receivable_import_preview.sql", import.meta.url), "utf8"));
  const db = { rowQueries: 0, afterRead: null, prepare(sql) {
    let values = [];
    return { bind(...args) { values = args; return this; },
      async first() { return sqlite.prepare(sql).get(...values) || null; },
      async all() {
        assert.ok(!sql.includes("OFFSET"), "aggregate pages must use the indexed row cursor");
        db.rowQueries++;
        const results = sqlite.prepare(sql).all(...values);
        db.afterRead?.();
        return { results };
      }
    };
  } };
  const objects = new Map();
  let etag = 0;
  const bucket = { fail: false, async get(key) {
    if (this.fail) throw new Error("cache unavailable");
    if (!objects.has(key)) return null;
    const response = new Response(objects.get(key)); response.etag = String(etag); return response;
  }, async put(key, value, options = {}) {
    if (this.fail) throw new Error("cache unavailable");
    if (options.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
    if (options.onlyIf?.etagMatches && options.onlyIf.etagMatches !== String(etag)) return null;
    objects.set(key, value); etag++; return { etag: String(etag) };
  } };
  const env = { DB_CORE: db, DB_ARCHIVE: db, R2_ARCHIVE: bucket };
  function batch(id, status, count, date = "2026-12-01 10:00:00") {
    sqlite.prepare(`INSERT INTO receivable_import_batches
      (id,source,import_kind,status,row_count,accepted_count,review_count,created_at,updated_at,parser_summary_json)
      VALUES(?, 'vistos', 'vistos_invoice_snapshot', ?, ?, ?, 0, ?, ?, '{}')`)
      .run(id, status, count, count, date, date);
  }
  function invoices(id, count) {
    const insert = sqlite.prepare(`INSERT INTO receivable_import_rows
      (id,batch_id,row_number,entity_kind,preview_status,normalized_json)
      VALUES(?,?,?,'invoice','ready',?)`);
    sqlite.exec("BEGIN");
    for (let i = 1; i <= count; i++) insert.run(`${id}-${i}`, id, i * 2, JSON.stringify({
      vistoInvoiceId: String(i), invoiceNumber: `INV-${i}`, customerCompanyId: `C-${i % 90}`,
      customerName: `Company ${i % 90}`, dueDate: "2026-12-01", totalAmount: 100,
      paidAmount: 0, openAmount: 100, currency: "CZK", variableSymbol: String(i)
    }));
    sqlite.exec("COMMIT");
  }
  let now = Date.now();
  async function ready(opts = options) {
    for (let attempts = 0; attempts < 100; attempts++) {
      const result = await mapping(env, { ...opts, clock: () => now });
      if (result.apiStatus !== "building") return result;
      now += 2000;
    }
    throw Error("Mapping never finished");
  }
  return { sqlite, db, env, bucket, objects, batch, invoices, ready };
}

test("newer unfinished imports cannot replace the last completed snapshot", async () => {
  const f = fixture();
  f.batch("complete", "snapshot", 2); f.invoices("complete", 2);
  for (const [index, status] of ["snapshot_running", "incremental_running", "incremental_applying", "incremental", "failed"].entries()) {
    f.batch(`partial-${index}`, status, 1, `2026-12-02 10:00:0${index}`);
    f.invoices(`partial-${index}`, 1);
  }
  const result = await f.ready();
  assert.equal(result.snapshot.batchId, "complete");
  assert.equal(result.mapping.summary.invoiceCount, 2);
});

test("only unfinished imports return an empty preview without reading their rows", async () => {
  const f = fixture(); f.batch("partial", "snapshot_running", 1); f.invoices("partial", 1);
  const result = await f.ready();
  assert.equal(result.apiStatus, "empty");
  assert.equal(result.mapping, null);
  assert.equal(f.db.rowQueries, 0);
  assert.equal(f.objects.size, 0);
});

test("32906 invoices keep complete totals; repeated views and limits reuse the aggregate", async () => {
  const f = fixture(); f.batch("full", "snapshot", 32906); f.invoices("full", 32906);
  const first = await f.ready();
  assert.equal(first.mapping.summary.invoiceCount, 32906);
  assert.equal(first.mapping.summary.totalOpenAmount, 3290600);
  assert.equal(first.mapping.candidates.length, 80);
  assert.equal(f.db.rowQueries, 33);
  const again = await f.ready({ ...options, limit: 90 });
  assert.equal(again.mapping.candidates.length, 90);
  assert.equal(again.mapping.summary.invoiceCount, 32906);
  assert.equal(again.mapping.pagination.totalCandidates, 90);
  assert.equal(f.db.rowQueries, 33, "cache hit must not scan invoices again");
  assert.equal(f.objects.size, 1);
});

test("empty completed snapshots and exact page boundaries remain valid", async () => {
  for (const count of [0, 1000, 2000]) {
    const f = fixture(); f.batch("full", "snapshot", count); f.invoices("full", count);
    const result = await f.ready();
    assert.equal(result.mapping.summary.invoiceCount, count);
    assert.equal(f.db.rowQueries, Math.max(1, count / 1000));
  }
});

test("source revision invalidates cached amounts even within the same timestamp", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  await f.ready();
  f.sqlite.prepare(`UPDATE receivable_import_rows SET normalized_json = json_set(normalized_json,'$.openAmount',75,'$.paidAmount',25)` ).run();
  f.sqlite.prepare(`UPDATE receivable_import_batches SET parser_summary_json = '{"mappingRevision":"new"}'`).run();
  const updated = await f.ready();
  assert.equal(updated.mapping.summary.totalOpenAmount, 75);
  assert.equal(f.db.rowQueries, 2);
  assert.equal(f.objects.size, 1, "refresh replaces the same private cache object");
});

test("day rollover recalculates overdue days instead of reusing yesterday's result", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  const first = await f.ready();
  const tomorrow = await f.ready({ ...options, today: "2026-12-03" });
  assert.equal(first.mapping.candidates[0].maxDaysOverdue, 1);
  assert.equal(tomorrow.mapping.candidates[0].maxDaysOverdue, 2);
  assert.equal(f.db.rowQueries, 2);
});

test("expired cache rebuilds; unavailable cache fails without a full D1 scan", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  await f.ready();
  const [key, body] = [...f.objects.entries()][0];
  f.objects.set(key, JSON.stringify({ ...JSON.parse(body), storedAt: Date.now() - 300001 }));
  await f.ready();
  f.objects.set(key, "invalid json");
  await assert.rejects(f.ready(), { code: "receivables_mapping_cache_unavailable" });
  f.bucket.fail = true;
  await assert.rejects(f.ready(), { code: "receivables_mapping_cache_unavailable" });
  assert.equal(f.db.rowQueries, 2);
  delete f.env.R2_ARCHIVE;
  assert.equal((await f.ready()).mapping.summary.invoiceCount, 1);
});

test("source changes during page reads cannot produce or cache mixed aggregates", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1001); f.invoices("full", 1001);
  f.db.afterRead = () => {
    f.db.afterRead = null;
    f.sqlite.prepare(`UPDATE receivable_import_batches SET parser_summary_json = '{"mappingRevision":"changed"}'`).run();
  };
  await assert.rejects(f.ready(), { code: "receivables_snapshot_changed" });
  assert.equal(f.objects.size, 0);
});

test("a completed batch with missing rows is rejected instead of reporting partial totals", async () => {
  const f = fixture(); f.batch("full", "snapshot", 2); f.invoices("full", 1);
  await assert.rejects(f.ready(), { code: "receivables_snapshot_changed" });
  assert.equal(f.objects.size, 0);
});

test("cold requests are bounded and concurrent callers cannot double-count a page", async () => {
  const f = fixture(); f.batch("full", "snapshot", 2001); f.invoices("full", 2001);
  let now = Date.now(); const opts = { ...options, clock: () => now };
  const results = await Promise.all([mapping(f.env, opts), mapping(f.env, opts)]);
  assert.ok(results.every(result => result.apiStatus === "building" && result.mapping === null));
  assert.ok(results.every(result => result.progress.processed === 1000));
  const queries = f.db.rowQueries;
  assert.equal((await mapping(f.env, opts)).progress.processed, 1000);
  assert.equal(f.db.rowQueries, queries, "early polls do not read another page");
  now += 2000;
  assert.equal((await mapping(f.env, opts)).progress.processed, 2000);
  now += 2000;
  const complete = await mapping(f.env, opts);
  assert.equal(complete.apiStatus, "ready");
  assert.equal(complete.mapping.summary.invoiceCount, 2001);
  assert.equal(complete.mapping.summary.totalOpenAmount, 200100);
});

test("transient D1 overload resumes the stored cursor with backoff and unchanged totals", async () => {
  const f = fixture(); f.batch("full", "snapshot", 2001); f.invoices("full", 2001);
  let now = Date.now(); const opts = { ...options, clock: () => now };
  assert.equal((await mapping(f.env, opts)).progress.processed, 1000);
  now += 2000;
  f.db.afterRead = () => { f.db.afterRead = null; throw Error("D1 DB is overloaded. Too many resources consumed within a 10 second window."); };
  const retry = await mapping(f.env, opts);
  assert.equal(retry.apiStatus, "building");
  assert.equal(retry.mapping, null);
  assert.equal(retry.retryAfterMs, 15000);
  now += 15000;
  assert.equal((await mapping(f.env, opts)).progress.processed, 2000);
  now += 2000;
  const complete = await mapping(f.env, opts);
  assert.equal(complete.mapping.summary.invoiceCount, 2001);
  assert.equal(complete.mapping.summary.totalOpenAmount, 200100);
});

test("v2 cache cannot reuse pre-validation aggregates", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  f.objects.set("receivables/ledger-mapping/v2/full.json", JSON.stringify({ result: { apiStatus: "ready", mapping: { summary: { totalOpenAmount: 999 } } } }));
  const result = await f.ready();
  assert.equal(result.mapping.summary.totalOpenAmount, 100);
  assert.equal(f.db.rowQueries, 1);
  assert.ok(f.objects.has("receivables/ledger-mapping/v3/full.json"));
});

function installReferences(f, code) {
  const value = { revision: "stable-envelope", dictionaries: { currency: {
    status: "verified", field: "Currency_FK", revision: "stable-dictionary", codeById: { "currency-test": code }
  } } };
  f.sqlite.prepare(`INSERT INTO receivable_import_batches(id,source,import_kind,status,row_count,parser_summary_json)
    VALUES('receivable-vistos-finance-references','vistos','vistos_finance_references','verified',0,?)
    ON CONFLICT(id) DO UPDATE SET parser_summary_json=excluded.parser_summary_json`).run(JSON.stringify(value));
}

test("dictionary content changes invalidate cached currency even when revisions do not change", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  const source = { PriceWithTax: 100, AmountPaid: 0, RemainToPay: 100, IsPaid: false, Currency_FK: "currency-test" };
  f.sqlite.prepare("UPDATE receivable_import_rows SET normalized_json=json_set(normalized_json,'$.raw',json(?))").run(JSON.stringify(source));
  installReferences(f, "EUR");
  assert.equal((await f.ready()).mapping.summary.byCurrency[0].currency, "EUR");
  installReferences(f, "USD");
  const updated = await f.ready();
  assert.equal(updated.mapping.summary.byCurrency[0].currency, "USD");
  assert.equal(f.db.rowQueries, 2);
});

test("dictionary changes during a page cannot mix currency interpretations", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  installReferences(f, "EUR");
  f.db.afterRead = () => { f.db.afterRead = null; installReferences(f, "USD"); };
  await assert.rejects(f.ready(), { code: "receivables_snapshot_changed" });
  assert.equal(f.objects.size, 0);
});

test("currency buckets survive cache pagination without cross-currency summing", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1001); f.invoices("full", 1001);
  f.sqlite.prepare("UPDATE receivable_import_rows SET normalized_json=json_set(normalized_json,'$.currency','EUR') WHERE row_number>1000").run();
  const result = await f.ready();
  assert.equal(result.mapping.summary.totalOpenAmount, null);
  assert.deepEqual(result.mapping.summary.byCurrency.map((item) => [item.currency, item.openAmount]), [["CZK", 50000], ["EUR", 50100]]);
  assert.ok(result.mapping.candidates.every((candidate) => candidate.openAmount === null && candidate.byCurrency.length === 2));
  const again = await f.ready();
  assert.deepEqual(again.mapping.summary.byCurrency, result.mapping.summary.byCurrency);
  assert.equal(f.db.rowQueries, 2);
});
