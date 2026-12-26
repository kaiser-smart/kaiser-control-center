// Read-only restore drill for audit-copy/v1. Never attach a production DB or return restored rows.
import { isUint8Array } from "node:util/types";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const archived = new Map([
  ["database_capacity_snapshots", "recorded_at"],
  ["database_capacity_objects", null],
  ["audit_events", "created_at"],
  ["vistos_integration_events", "created_at"],
  ["vistos_sync_runs", "started_at"]
]);
const decoder = new TextDecoder("utf-8", { fatal: true });
const fail = code => { throw new Error("audit_restore_" + code); };
const valid = n => Number.isSafeInteger(n) && n >= 0;

function readPage(receipt, bytes) {
  // Compare exact object bytes, never re-encoded JSON.
  if (!isUint8Array(bytes)) fail("missing_object");
  const sum = createHash("sha256").update(bytes).digest("hex");
  if (sum !== receipt.checksum_source || sum !== receipt.checksum_target) fail("checksum");
  let page;
  try { page = JSON.parse(decoder.decode(bytes)); } catch { fail("encoding"); }
  if (page?.version !== 1 || page.table !== receipt.source_table ||
      !valid(page.after) || !valid(page.end) || page.after >= page.end) fail("header");
  const pad = n => String(n).padStart(16, "0");
  if (receipt.id !== "audit-copy/v1/" + page.table + "/" + pad(page.after) +
      "-" + pad(page.end) + "-" + sum + ".json") fail("key");
  if (!Array.isArray(page.rows) || page.rows.length < 1 || page.rows.length > 500 ||
      page.count !== page.rows.length || page.count !== receipt.selected_rows ||
      page.count !== receipt.transferred_rows) fail("count");
  return page;
}

// ranges are independent expected rowid windows, e.g. { audit_events: [0, 100] }.
// Only the caller's readObject callback has access to the source objects.
export async function verifyAuditRestore({ receipts, ranges, readObject }) {
  const planned = Object.entries(ranges);
  if (!planned.length || !Array.isArray(receipts) || !receipts.length) fail("empty");
  for (const [table, bounds] of planned) {
    if (!archived.has(table) || !Array.isArray(bounds) || bounds.length !== 2 ||
        !bounds.every(valid) || bounds[0] >= bounds[1]) fail("range");
  }
  for (const r of receipts) {
    if (r?.source_domain !== "audit" || r.status !== "completed" ||
        !archived.has(r.source_table) || !Object.hasOwn(ranges, r.source_table) ||
        typeof r.id !== "string" || !r.id.startsWith("audit-copy/v1/" + r.source_table + "/") ||
        !/^\d{16}-\d{16}-[a-f0-9]{64}\.json$/.test(r.id.split("/").at(-1)) ||
        r.id.split("/").length !== 4) fail("receipt");
  }
  const db = new DatabaseSync(":memory:");
  try {
    for (const name of ["0001_audit_foundation", "0005_vistos_jobs_payments_audit"]) {
      db.exec(readFileSync(new URL("../migrations/modular/audit/" + name + ".sql", import.meta.url), "utf8"));
    }
    const restored = {};
    for (const [table, [after, end]] of planned) {
      // Table names come from a fixed allowlist. Column names come only from the repository schema.
      const fields = db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(table).map(f => f.name);
      const insert = db.prepare("INSERT INTO " + table + " (" + fields.join(",") + ") VALUES (" +
        fields.map(() => "?").join(",") + ")");
      const lookup = db.prepare("SELECT " + fields.join(",") + " FROM " + table + " WHERE id = ?");
      const pages = receipts.filter(r => r.source_table === table).sort((a,b) => a.id.localeCompare(b.id));
      let cursor = after, count = 0;
      for (const r of pages) {
        const page = readPage(r, await readObject(r.id));
        if (page.after !== cursor || page.end > end) fail("gap_or_overlap");
        for (const row of page.rows) {
          if (!valid(row?.seq) || row.seq <= cursor || row.seq > page.end) fail("sequence");
          if (typeof row.id !== "string" || !row.id || typeof row.archiveDate !== "string" ||
              !Number.isFinite(Date.parse(row.archiveDate)) ||
              (archived.get(table) && row.archiveDate !== row[archived.get(table)]) ||
              Object.keys(row).length !== fields.length + 2 ||
              !fields.every(f => Object.hasOwn(row, f))) fail("row");
          const values = fields.map(f => row[f]);
          if (values.some(v => !(v === null || typeof v === "string" ||
              (Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)))))) fail("value");
          try { insert.run(...values); } catch { fail("constraint"); }
          const back = lookup.get(row.id);
          if (!back || !fields.every(f => back[f] === row[f])) fail("readback");
          cursor = row.seq;
          count++;
        }
        if (cursor !== page.end) fail("sequence");
      }
      if (cursor !== end) fail("incomplete");
      restored[table] = count;
    }
    const orphan = db.prepare("SELECT 1 FROM database_capacity_objects o LEFT JOIN " +
      "database_capacity_snapshots s ON o.snapshot_id = s.id WHERE s.id IS NULL LIMIT 1").get();
    if (orphan) fail("missing_snapshot");
    if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") fail("integrity");
    return { pages: receipts.length, rows: restored };
  } finally {
    db.close();
  }
}
