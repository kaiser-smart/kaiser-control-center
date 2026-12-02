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
  const bucket = { fail: false, async get(key) {
    if (this.fail) throw new Error("cache unavailable");
    return objects.has(key) ? new Response(objects.get(key)) : null;
  }, async put(key, value) {
    if (this.fail) throw new Error("cache unavailable");
    objects.set(key, value);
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
      paidAmount: 0, openAmount: 100
    }));
    sqlite.exec("COMMIT");
  }
  return { sqlite, db, env, bucket, objects, batch, invoices };
}

test("newer unfinished imports cannot replace the last completed snapshot", async () => {
  const f = fixture();
  f.batch("complete", "snapshot", 2); f.invoices("complete", 2);
  for (const [index, status] of ["snapshot_running", "incremental_running", "incremental_applying", "incremental", "failed"].entries()) {
    f.batch(`partial-${index}`, status, 1, `2026-12-02 10:00:0${index}`);
    f.invoices(`partial-${index}`, 1);
  }
  const result = await mapping(f.env, options);
  assert.equal(result.snapshot.batchId, "complete");
  assert.equal(result.mapping.summary.invoiceCount, 2);
});

test("only unfinished imports return an empty preview without reading their rows", async () => {
  const f = fixture(); f.batch("partial", "snapshot_running", 1); f.invoices("partial", 1);
  const result = await mapping(f.env, options);
  assert.equal(result.apiStatus, "empty");
  assert.equal(result.mapping, null);
  assert.equal(f.db.rowQueries, 0);
  assert.equal(f.objects.size, 0);
});

test("32906 invoices keep complete totals; repeated views and limits reuse the aggregate", async () => {
  const f = fixture(); f.batch("full", "snapshot", 32906); f.invoices("full", 32906);
  const first = await mapping(f.env, options);
  assert.equal(first.mapping.summary.invoiceCount, 32906);
  assert.equal(first.mapping.summary.totalOpenAmount, 3290600);
  assert.equal(first.mapping.candidates.length, 80);
  assert.equal(f.db.rowQueries, 33);
  const again = await mapping(f.env, { ...options, limit: 90 });
  assert.equal(again.mapping.candidates.length, 90);
  assert.equal(again.mapping.summary.invoiceCount, 32906);
  assert.equal(again.mapping.pagination.totalCandidates, 90);
  assert.equal(f.db.rowQueries, 33, "cache hit must not scan invoices again");
  assert.equal(f.objects.size, 1);
});

test("empty completed snapshots and exact page boundaries remain valid", async () => {
  for (const count of [0, 1000, 2000]) {
    const f = fixture(); f.batch("full", "snapshot", count); f.invoices("full", count);
    const result = await mapping(f.env, options);
    assert.equal(result.mapping.summary.invoiceCount, count);
    assert.equal(f.db.rowQueries, count / 1000 + 1);
  }
});

test("source revision invalidates cached amounts even within the same timestamp", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  await mapping(f.env, options);
  f.sqlite.prepare(`UPDATE receivable_import_rows SET normalized_json = json_set(normalized_json,'$.openAmount',75)` ).run();
  f.sqlite.prepare(`UPDATE receivable_import_batches SET parser_summary_json = '{"mappingRevision":"new"}'`).run();
  const updated = await mapping(f.env, options);
  assert.equal(updated.mapping.summary.totalOpenAmount, 75);
  assert.equal(f.db.rowQueries, 2);
  assert.equal(f.objects.size, 1, "refresh replaces the same private cache object");
});

test("day rollover recalculates overdue days instead of reusing yesterday's result", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  const first = await mapping(f.env, options);
  const tomorrow = await mapping(f.env, { ...options, today: "2026-12-03" });
  assert.equal(first.mapping.candidates[0].maxDaysOverdue, 1);
  assert.equal(tomorrow.mapping.candidates[0].maxDaysOverdue, 2);
  assert.equal(f.db.rowQueries, 2);
});

test("expired, unreadable and unavailable cache fall back to source data", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1); f.invoices("full", 1);
  await mapping(f.env, options);
  const [key, body] = [...f.objects.entries()][0];
  f.objects.set(key, JSON.stringify({ ...JSON.parse(body), storedAt: Date.now() - 300001 }));
  await mapping(f.env, options);
  f.objects.set(key, "invalid json");
  await mapping(f.env, options);
  f.bucket.fail = true;
  const result = await mapping(f.env, options);
  assert.equal(result.mapping.summary.totalOpenAmount, 100);
  assert.equal(f.db.rowQueries, 4);
  delete f.env.R2_ARCHIVE;
  assert.equal((await mapping(f.env, options)).mapping.summary.invoiceCount, 1);
});

test("source changes during page reads cannot produce or cache mixed aggregates", async () => {
  const f = fixture(); f.batch("full", "snapshot", 1001); f.invoices("full", 1001);
  f.db.afterRead = () => {
    f.db.afterRead = null;
    f.sqlite.prepare(`UPDATE receivable_import_batches SET parser_summary_json = '{"mappingRevision":"changed"}'`).run();
  };
  await assert.rejects(mapping(f.env, options), { code: "receivables_snapshot_changed" });
  assert.equal(f.objects.size, 0);
});

test("a completed batch with missing rows is rejected instead of reporting partial totals", async () => {
  const f = fixture(); f.batch("full", "snapshot", 2); f.invoices("full", 1);
  await assert.rejects(mapping(f.env, options), { code: "receivables_snapshot_changed" });
  assert.equal(f.objects.size, 0);
});
