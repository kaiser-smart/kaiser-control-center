import { getArchiveDatabase } from "./databases.js";
import { COLLECTION_ARCHIVE_TABLES, readCollectionArchiveMigration } from "./collection-archive-migration.js";

function fail(code) {
  throw Object.assign(new Error(code), { code, status: 503 });
}

function archiveMode(env) {
  const mode = env.COLLECTION_ARCHIVE_MODE || "shared";
  if (!["shared", "copying", "isolated"].includes(mode)) fail("collection_archive_invalid_mode");
  return mode;
}

function verified(state, migrationId) {
  if (!state || state.phase !== "ready" || state.migration_id !== migrationId) return false;
  try {
    const manifest = JSON.parse(state.manifest_json);
    return Array.isArray(manifest) && manifest.length === COLLECTION_ARCHIVE_TABLES.length && manifest.every((entry, index) =>
      entry?.table === COLLECTION_ARCHIVE_TABLES[index]
      && Number.isSafeInteger(entry.count) && entry.count >= 0
      && /^[a-f0-9]{64}$/.test(entry.sha256));
  } catch {
    return false;
  }
}

export function getCollectionArchiveDatabase(env, options = {}) {
  const mode = archiveMode(env);
  const shared = getArchiveDatabase(env, options);
  const target = env.DB_COLLECTION_ARCHIVE;
  const migrationId = env.COLLECTION_ARCHIVE_MIGRATION_ID;
  // Existing deployments without migration configuration use the original binding.
  if (mode === "shared" && !target && !migrationId) return shared;
  if (!target || target === shared || !migrationId) fail("collection_archive_binding_invalid");
  if (mode !== "isolated" && !shared) return shared;

  const database = mode === "isolated" ? target : shared;
  const statementOwners = new WeakMap();
  let stateRead, markWrite;
  async function check(mutation) {
    if (mode === "copying" && mutation) fail("collection_archive_source_frozen");
    // Shared access should observe the live rollback barrier even if the caller
    // has already read shared data using the same instance.
    const state = mode === "isolated"
      ? await (stateRead ??= readCollectionArchiveMigration(target))
      : await readCollectionArchiveMigration(target);
    if (mode !== "isolated") {
      if (state?.first_write_at) fail("collection_archive_rollback_requires_reconciliation");
      if (state && state.migration_id !== migrationId) fail("collection_archive_migration_id_mismatch");
      return;
    }
    if (!verified(state, migrationId)) fail("collection_archive_cutover_not_verified");
    if (mutation && !state.first_write_at) {
      markWrite ??= target.prepare(`
        UPDATE collection_archive_migration
        SET first_write_at = COALESCE(first_write_at, CURRENT_TIMESTAMP)
        WHERE id = 1 AND migration_id = ? AND phase = 'ready' AND revision = ?
      `).bind(migrationId, state.revision).run();
      const { meta } = await markWrite;
      if (meta?.changes !== 1) fail("collection_archive_cutover_changed");
    }
  }

  function prepare(sql) {
    const normalized = sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\r\n]*/g, " ").trim();
    const mutation = !/^SELECT\b/i.test(normalized);
    function wrap(statement) {
      const scoped = {
        bind(...values) { return wrap(statement.bind(...values)); },
        async first(column) { await check(mutation); return statement.first(column); },
        async all() { await check(mutation); return statement.all(); },
        async run() { await check(mutation); return statement.run(); },
        async raw(options) { await check(mutation); return statement.raw(options); }
      };
      statementOwners.set(scoped, { statement, mutation });
      return scoped;
    }
    return wrap(database.prepare(sql));
  }

  return {
    prepare,
    async batch(statements) {
      const entries = statements.map((statement) => statementOwners.get(statement));
      if (!entries.length || entries.some((entry) => !entry)) fail("collection_archive_invalid_batch");
      await check(entries.some(({ mutation }) => mutation));
      return database.batch(entries.map(({ statement }) => statement));
    }
  };
}
