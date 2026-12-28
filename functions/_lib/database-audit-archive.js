// Private R2_ARCHIVE only. Every committed archive_runs.id is an R2 key.
// No cursor can move past a failed copy, an unverified object, or a fresh row.
const sources = Object.freeze({
  database_capacity_objects: {
    time: "s.recorded_at",
    join: "LEFT JOIN database_capacity_snapshots s ON s.id=t.snapshot_id",
    fields: "id snapshot_id object_type object_name table_name row_count logical_payload_bytes size_estimate_type rank_position metadata_json"
  },
  database_capacity_snapshots: {
    time: "t.recorded_at",
    fields: "id database_domain database_name database_id size_bytes max_bytes usage_percent level growth_bytes_24h estimated_days_to_full page_count free_page_count source recorded_at"
  },
  audit_events: {
    time: "t.created_at",
    fields: "id event_type module_key severity actor_type actor_id entity_type entity_id idempotency_key detail metadata_json created_at"
  },
  vistos_integration_events: {
    time: "t.created_at",
    fields: "id entity_id company_id kind actor before_value after_value fields_json created_at"
  },
  vistos_sync_runs: {
    time: "t.started_at",
    fields: "id installation entity mode status started_at finished_at rows_seen error_code scope_json"
  }
});

const encoder = new TextEncoder();
const pad = n => String(n).padStart(16, "0");
const retention = 90 * 86400000;
async function checksum(bytes) {
  const sha = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(sha), n => n.toString(16).padStart(2, "0")).join("");
}

function utc(value) {
  const when = String(value || "");
  if (!/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(when)) return NaN;
  return Date.parse(when.replace(" ", "T") + (/(?:Z|[+-]\d\d:\d\d)$/.test(when) ? "" : "Z"));
}

export async function archivePage(db, bucket, table, time) {
  if (!Object.hasOwn(sources, table)) throw Error("unknown_archive_source");
  if (!bucket || !Number.isSafeInteger(time) || time > Date.now() + 60000) throw Error("invalid_archive_context");
  const source = sources[table];
  const prefix = "audit-copy/v1/" + table + "/";
  const previous = await db.prepare(`
    SELECT id, status, selected_rows, transferred_rows, checksum_source, checksum_target
    FROM archive_runs WHERE id >= ? AND id < ? ORDER BY id DESC LIMIT 1
  `).bind(prefix, prefix + "~").first();
  let after = 0;
  if (previous) {
    const parts = /^(\d{16})-(\d{16})-([a-f0-9]{64})\.json$/.exec(previous.id.slice(prefix.length));
    if (!parts || previous.status !== "completed" || previous.selected_rows !== previous.transferred_rows ||
        previous.checksum_source !== parts[3] || previous.checksum_target !== parts[3]) throw Error("invalid_receipt");
    after = Number(parts[2]);
    if (!Number.isSafeInteger(after) || after <= Number(parts[1])) throw Error("invalid_cursor");
  }
  const cutoff = time - retention;
  const fields = source.fields.split(" ").map(name => "t." + name);
  const from = table + " t " + (source.join || "");
  const first = await db.prepare(`SELECT ${source.time} AS stamp FROM ${from}
    WHERE t.rowid > ? ORDER BY t.rowid LIMIT 1`).bind(after).first();
  if (!first) return 0;
  if (!Number.isFinite(utc(first.stamp))) throw Error("invalid_archive_date");
  if (utc(first.stamp) >= cutoff) return 0;

  // Bound D1 payload as well as row count. The first query reads only sizes and dates.
  const lengthSql = fields.map(f => "COALESCE(length(CAST(" + f + " AS BLOB)),0)").join("+");
  const candidates = (await db.prepare(`SELECT t.rowid AS seq, ${source.time} AS stamp, ${lengthSql} AS bytes
    FROM ${from} WHERE t.rowid > ? ORDER BY t.rowid LIMIT 500`).bind(after).all()).results;
  let end = after, size = 0, count = 0;
  for (const row of candidates) {
    if (!Number.isFinite(utc(row.stamp))) throw Error("invalid_archive_date");
    if (utc(row.stamp) >= cutoff || size + row.bytes > 900000) break;
    if (!Number.isSafeInteger(row.seq) || row.seq <= end) throw Error("invalid_sequence");
    size += row.bytes;
    end = row.seq;
    count++;
  }
  if (!count) throw Error("archive_page_unavailable");
  const rows = (await db.prepare(`SELECT t.rowid AS seq, ${source.time} AS archiveDate, ${fields.join(",")}
    FROM ${from} WHERE t.rowid > ? AND t.rowid <= ? ORDER BY t.rowid LIMIT 500`).bind(after, end).all()).results;
  if (rows.length !== count || rows.some((row, i) => row.seq !== candidates[i].seq ||
      row.archiveDate !== candidates[i].stamp || !(utc(row.archiveDate) < cutoff))) throw Error("source_changed");
  const bytes = encoder.encode(JSON.stringify({ version: 1, table, after, end, count, rows }));
  const digest = await checksum(bytes);
  const key = prefix + pad(after) + "-" + pad(end) + "-" + digest + ".json";
  await bucket.put(key, bytes, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json" },
    customMetadata: { sha256: digest, rows: String(count) }
  });
  const object = await bucket.get(key);
  if (!object || object.size !== bytes.length) throw Error("archive_size_mismatch");
  const copy = await object.arrayBuffer();
  const actual = await checksum(copy);
  if (actual !== digest || JSON.parse(new TextDecoder().decode(copy)).rows.length !== count)
    throw Error("archive_readback_mismatch");

  // If overlapping invocations read the same cursor only one can commit.
  const result = await db.prepare(`
    INSERT INTO archive_runs (id,source_domain,source_table,status,selected_rows,transferred_rows,
      deleted_rows,checksum_source,checksum_target,started_at,finished_at)
    SELECT ?, 'audit', ?, 'completed', ?, ?, 0, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM archive_runs WHERE id >= ? AND id < ? LIMIT 1)
  `).bind(key, table, count, count, digest, actual, new Date(time).toISOString(),
    new Date().toISOString(), prefix + pad(after) + "-", prefix + "~").run();
  return result.meta.changes === 1 ? count : 0;
}

export async function archiveAudit(env, time) {
  const summary = [];
  for (const table of Object.keys(sources)) {
    let count = 0;
    try {
      // More historical index inventories than other records. Never loop without a bound.
      const pages = table === "database_capacity_objects" ? 6 : 1;
      for (let i = 0; i < pages; i++) {
        const copied = await archivePage(env.DB_AUDIT, env.R2_ARCHIVE, table, time);
        count += copied;
        if (copied < 500) break;
      }
      summary.push({ table, count, ok: true });
    } catch {
      summary.push({ table, count, ok: false });
    }
  }
  return summary;
}
