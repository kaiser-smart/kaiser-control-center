import { readFile } from "node:fs/promises";
import {
  advanceCollectionArchiveMigration, beginCollectionArchiveMigration, collectionArchiveSize,
  completeCollectionArchiveMigration
} from "../functions/_lib/collection-archive-migration.js";

const [sourceId, targetId, coreId, migrationId, pageBudgetText = "100"] = process.argv.slice(2);
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const readToken = process.env.COLLECTION_ARCHIVE_READ_TOKEN;
const targetToken = process.env.COLLECTION_ARCHIVE_TARGET_TOKEN;
const targetName = process.env.COLLECTION_ARCHIVE_TARGET_NAME;
const pageBudget = Number(pageBudgetText);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
if (!/^[a-f0-9]{32}$/i.test(account || "") || ![sourceId, targetId, coreId].every((id) => uuid.test(id || ""))
    || new Set([sourceId, targetId, coreId].map((id) => id.toLowerCase())).size !== 3
    || !/^[a-zA-Z0-9_-]{1,80}$/.test(migrationId || "")
    || !readToken || !targetToken || readToken === targetToken
    || !/^(?:SMART_ODPADY_COLLECTION_ARCHIVE|smart-odpady-collection-archive)(?:[-_][a-zA-Z0-9_-]+)?$/.test(targetName || "")
    || !Number.isInteger(pageBudget) || pageBudget < 1 || pageBudget > 1000) {
  throw new Error("Usage: node scripts/migrate-collection-archive.mjs SOURCE_D1 TARGET_D1 CORE_D1 MIGRATION_ID [PAGE_BUDGET]. "
    + "Set CLOUDFLARE_ACCOUNT_ID, COLLECTION_ARCHIVE_TARGET_NAME and distinct source-read and target-write tokens.");
}

function restDatabase(id, token, readOnly = false) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${id}`;
  async function request(path, body) {
    const response = await fetch(url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = await response.json();
    if (!response.ok || !payload.success) {
      throw new Error(`D1 HTTP ${response.status}. Codes: ${(payload.errors || []).map(({ code }) => code).join(", ")}`);
    }
    return payload.result;
  }
  const statements = new WeakMap();
  function prepare(sql, params = []) {
    if (readOnly && (!/^\s*SELECT\b/i.test(sql) || sql.includes(";"))) throw new Error("Source and Core are read-only.");
    const query = { sql, params: params.map(String) };
    const execute = async () => {
      const [result] = await request("/query", query);
      if (!result?.success) throw new Error("D1 rejected a migration statement.");
      return result;
    };
    const statement = {
      bind(...values) { return prepare(sql, values); },
      async first() { return (await execute()).results[0] ?? null; },
      all: execute,
      run: execute
    };
    statements.set(statement, query);
    return statement;
  }
  return {
    prepare,
    async metadata() { return request(""); },
    async batch(batch) {
      if (readOnly || batch.some((statement) => !statements.has(statement))) throw new Error("Invalid target batch.");
      const result = await request("/query", { batch: batch.map((statement) => statements.get(statement)) });
      if (result.length !== batch.length || result.some(({ success }) => !success)) throw new Error("D1 rejected a migration batch.");
      return result;
    }
  };
}

const source = restDatabase(sourceId, readToken, true);
const core = restDatabase(coreId, readToken, true);
const target = restDatabase(targetId, targetToken);
if ((await target.metadata()).name !== targetName) throw new Error("Target D1 name differs from the explicit migration target.");

let state = await beginCollectionArchiveMigration(source, target, migrationId);
for (let index = 0; index < pageBudget && ["copying", "verifying"].includes(state.phase); index++) {
  state = await advanceCollectionArchiveMigration(source, target, { migrationId, revision: state.revision });
}
let references;
if (state.phase === "verified") ({ state, references } = await completeCollectionArchiveMigration(core, target, {
  migrationId, revision: state.revision
}));
console.log(JSON.stringify({
  migrationId, revision: state.revision, phase: state.phase, nextTableIndex: state.table_index,
  targetSizeBytes: await collectionArchiveSize(target), manifest: JSON.parse(state.manifest_json), references
}, null, 2));
