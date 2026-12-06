export const COLLECTION_ARCHIVE_TABLES = Object.freeze([
  "collection_import_batches",
  "collection_import_rows",
  "collection_route_source_batches",
  "collection_route_source_files",
  "collection_route_source_rows",
  "collection_route_vistos_matches"
]);

const MAX_ROWS = 1000;
const MAX_PARAMETER_BYTES = 2_000_000;
const MAX_TARGET_BYTES = 4_000_000_000;
const COLLECTION_ARCHIVE_SCHEMA = "collection_archive_migration";
const encoder = new TextEncoder();
const bytes = (value) => encoder.encode(value).byteLength;

function fail(code) {
  throw Object.assign(new Error(code), { code, status: 409 });
}

function quote(identifier) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(identifier)) fail("collection_archive_invalid_schema");
  return `"${identifier}"`;
}

async function hash(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function collectionArchiveSize(database) {
  const { meta } = await database.prepare("SELECT 1 AS collection_archive_capacity").all();
  if (!Number.isSafeInteger(meta?.size_after) || meta.size_after < 1) fail("collection_archive_capacity_unknown");
  return meta.size_after;
}

export function readCollectionArchiveMigration(database) {
  return database.prepare(`SELECT * FROM ${COLLECTION_ARCHIVE_SCHEMA} WHERE id = 1`).first();
}

async function schema(database, table) {
  const { results: columns } = await database.prepare("SELECT * FROM pragma_table_info(?) ORDER BY cid")
    .bind(table).all();
  if (!columns?.length || columns.filter((column) => column.pk).length !== 1 || columns[0]?.name !== "id") {
    fail("collection_archive_invalid_schema");
  }
  const { results: definitions } = await database.prepare(`
    SELECT name, sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY name
  `).bind(table).all();
  return { columns: columns.map((column) => column.name), definitions };
}

async function matchingSchema(source, target, table) {
  const [original, copy] = await Promise.all([schema(source, table), schema(target, table)]);
  const canonical = ({ definitions }) => definitions.map(({ name, sql }) => [name, sql.trim().replace(/\s+/g, " ")]);
  if (JSON.stringify(original.columns) !== JSON.stringify(copy.columns)
      || JSON.stringify(canonical(original)) !== JSON.stringify(canonical(copy))) {
    fail("collection_archive_schema_mismatch");
  }
  return copy.columns;
}

async function countRows(database, table) {
  return (await database.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)}`).first()).count;
}

export async function beginCollectionArchiveMigration(source, target, migrationId) {
  if (!source || !target || source === target || !/^[a-zA-Z0-9_-]{1,80}$/.test(migrationId || "")) {
    fail("collection_archive_invalid_migration");
  }
  const state = await readCollectionArchiveMigration(target);
  if (state) {
    if (state.migration_id !== migrationId) fail("collection_archive_migration_id_mismatch");
    return state;
  }
  if (!await countRows(source, COLLECTION_ARCHIVE_TABLES[0])) fail("collection_archive_source_empty");
  for (const table of COLLECTION_ARCHIVE_TABLES) {
    await matchingSchema(source, target, table);
    if (await source.prepare(`SELECT 1 FROM ${quote(table)} WHERE id IS NULL OR id = '' LIMIT 1`).first()) {
      fail("collection_archive_invalid_source_key");
    }
    if (await countRows(target, table)) fail("collection_archive_target_not_empty");
  }
  if (await collectionArchiveSize(target) >= MAX_TARGET_BYTES) fail("collection_archive_target_full");
  await target.prepare(`
    INSERT INTO collection_archive_migration (id, migration_id, phase)
    VALUES (1, ?, 'copying') ON CONFLICT(id) DO NOTHING
  `).bind(migrationId).run();
  const created = await readCollectionArchiveMigration(target);
  if (created.migration_id !== migrationId) fail("collection_archive_migration_id_mismatch");
  return created;
}

function serializedRow(columns) {
  return `json_array(${columns.map((name) => {
    const col = quote(name);
    return `json_array(typeof(${col}), CASE typeof(${col}) WHEN 'real' THEN printf('%!.26g', ${col})
      WHEN 'text' THEN hex(${col}) WHEN 'blob' THEN hex(${col}) ELSE CAST(${col} AS TEXT) END)`;
  }).join(", ")})`;
}

async function readPage(database, table, columns, cursor, limit) {
  const row = serializedRow(columns);
  const from = `FROM ${quote(table)} ${cursor === null ? "" : "WHERE id > ?"} ORDER BY id COLLATE BINARY LIMIT ?`;
  const values = cursor === null ? [] : [cursor];
  const { results: sizes } = await database.prepare(`SELECT id, length(CAST(${row} AS BLOB)) AS bytes ${from}`)
    .bind(...values, limit).all();
  let length = 2;
  let count = 0;
  for (const item of sizes) {
    if (item.bytes + 2 > MAX_PARAMETER_BYTES) fail("collection_archive_row_too_large");
    const addition = item.bytes + (count ? 1 : 0);
    if (length + addition > MAX_PARAMETER_BYTES) break;
    length += addition;
    count++;
  }
  if (!count) return { rows: [], payload: "[]" };
  const { results: rows } = await database.prepare(`SELECT id, ${row} AS payload ${from}`)
    .bind(...values, count).all();
  const payload = `[${rows.map((entry) => entry.payload).join(",")}]`;
  if (rows.length !== count || rows.some((entry, index) => entry.id !== sizes[index].id)
      || bytes(payload) !== length) fail("collection_archive_source_changed");
  return { rows, payload };
}

function insertPage(target, table, columns, payload) {
  const values = columns.map((_, index) => {
    const value = `json_extract(value, '$[${index}][1]')`;
    return `CASE json_extract(value, '$[${index}][0]')
      WHEN 'integer' THEN CAST(${value} AS INTEGER)
      WHEN 'real' THEN CAST(${value} AS REAL)
      WHEN 'text' THEN CAST(unhex(${value}) AS TEXT)
      WHEN 'blob' THEN unhex(${value})
      ELSE NULL END`;
  });
  return target.prepare(`INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")})
    SELECT ${values.join(", ")} FROM json_each(?)`).bind(payload);
}

async function savePage(target, state, next, inserts) {
  await target.batch([
    target.prepare(`
      INSERT INTO collection_archive_migration_guard (id, matched)
      SELECT 1, EXISTS (
        SELECT 1 FROM collection_archive_migration WHERE id = 1 AND migration_id = ? AND revision = ?
      )
    `).bind(state.migration_id, state.revision),
    ...inserts,
    target.prepare(`
      UPDATE collection_archive_migration
      SET revision = revision + 1, phase = ?, table_index = ?, cursor = NULLIF(?, ''),
          progress_count = ?, progress_hash = ?, manifest_json = ?
      WHERE id = 1
    `).bind(next.phase, next.table_index, next.cursor ?? "", next.progress_count, next.progress_hash, next.manifest_json),
    target.prepare("DELETE FROM collection_archive_migration_guard WHERE id = 1")
  ]);
  return readCollectionArchiveMigration(target);
}

export async function advanceCollectionArchiveMigration(source, target, { migrationId, revision, limit = MAX_ROWS }) {
  if (!source || !target || source === target || !Number.isInteger(limit) || limit < 1 || limit > MAX_ROWS) {
    fail("collection_archive_invalid_migration");
  }
  const state = await readCollectionArchiveMigration(target);
  if (!state || state.migration_id !== migrationId || state.revision !== revision) {
    fail("collection_archive_migration_conflict");
  }
  if (state.phase === "ready" || state.phase === "verified") return state;

  const copying = state.phase === "copying";
  const table = COLLECTION_ARCHIVE_TABLES[state.table_index];
  const columns = await matchingSchema(source, target, table);
  const [page, mirror] = await Promise.all([
    readPage(source, table, columns, state.cursor, limit),
    copying ? null : readPage(target, table, columns, state.cursor, limit)
  ]);
  const inserts = [];
  const next = { ...state };
  if (mirror && page.payload !== mirror.payload) fail("collection_archive_content_mismatch");
  if (page.rows.length) {
    next.cursor = page.rows.at(-1).id;
    next.progress_count += page.rows.length;
    // Hash each row into a stable manifest independently of the page boundaries.
    for (const { payload } of page.rows) next.progress_hash = await hash(`${next.progress_hash}\n${payload}`);
    if (copying) {
      if (await collectionArchiveSize(target) + Math.max(16_000_000, bytes(page.payload) * 6) >= MAX_TARGET_BYTES) {
        fail("collection_archive_target_full");
      }
      inserts.push(insertPage(target, table, columns, page.payload));
    }
  } else {
    const manifest = JSON.parse(state.manifest_json);
    const record = { table, count: state.progress_count, sha256: state.progress_hash || await hash("") };
    const [sourceCount, targetCount] = await Promise.all([countRows(source, table), countRows(target, table)]);
    if (sourceCount !== record.count || targetCount !== record.count) fail("collection_archive_count_mismatch");
    if (copying) manifest.push(record);
    else if (JSON.stringify(record) !== JSON.stringify(manifest[state.table_index])) fail("collection_archive_hash_mismatch");
    next.manifest_json = JSON.stringify(manifest);
    next.cursor = null;
    next.progress_count = 0;
    next.progress_hash = "";
    next.table_index++;
    if (next.table_index === COLLECTION_ARCHIVE_TABLES.length) {
      next.table_index = 0;
      next.phase = copying ? "verifying" : "verified";
      if (!copying) {
        const { results } = await target.prepare("SELECT * FROM pragma_foreign_key_check LIMIT 1").all();
        if (results.length) fail("collection_archive_foreign_key_mismatch");
        if (await collectionArchiveSize(target) >= MAX_TARGET_BYTES) fail("collection_archive_target_full");
      }
    }
  }
  return savePage(target, state, next, inserts);
}

const CORE_REFERENCES = Object.freeze([
  ["collection_daily_route_runs", "source_batch_id", "collection_import_batches"],
  ["collection_daily_route_stops", "source_batch_id", "collection_import_batches"],
  ["collection_daily_route_stops", "source_row_id", "collection_import_rows"],
  ["collection_route_driver_runs", "source_batch_id", "collection_route_source_batches"],
  ["collection_customer_sites", "last_import_batch_id", "collection_import_batches"],
  ["collection_contract_services", "last_import_batch_id", "collection_import_batches"],
  ["collection_containers", "last_import_batch_id", "collection_import_batches"],
  ["collection_data_issues", "batch_id", "collection_import_batches"]
]);

export async function verifyCollectionArchiveReferences(core, archive) {
  const report = [];
  for (const [table, column, destination] of CORE_REFERENCES) {
    let cursor = "";
    let checked = 0;
    let missing = 0;
    while (true) {
      const { results: keys } = await core.prepare(`
        SELECT DISTINCT ${quote(column)} AS id FROM ${quote(table)}
        WHERE ${quote(column)} > ? ORDER BY ${quote(column)} LIMIT ?
      `).bind(cursor, MAX_ROWS).all();
      if (!keys.length) break;
      const payload = JSON.stringify(keys.map(({ id }) => id));
      if (bytes(payload) > MAX_PARAMETER_BYTES) fail("collection_archive_reference_page_too_large");
      const row = await archive.prepare(`
        SELECT COUNT(*) AS count
        FROM json_each(?) AS ref LEFT JOIN ${quote(destination)} AS target ON target.id = ref.value
        WHERE target.id IS NULL
      `).bind(payload).first();
      missing += row.count;
      checked += keys.length;
      cursor = keys.at(-1).id;
    }
    report.push({ table, column, destination, checked, missing });
  }
  return report;
}

export async function completeCollectionArchiveMigration(core, target, { migrationId, revision }) {
  const state = await readCollectionArchiveMigration(target);
  if (!state || state.migration_id !== migrationId || state.revision !== revision
      || !["verified", "ready"].includes(state.phase)) fail("collection_archive_migration_conflict");
  const references = await verifyCollectionArchiveReferences(core, target);
  if (references.some(({ missing }) => missing)) fail("collection_archive_core_reference_mismatch");
  const confirmed = state.phase === "ready"
    ? state : await savePage(target, state, { ...state, phase: "ready" }, []);
  return { state: confirmed, references };
}
