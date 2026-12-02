import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createCollectionRoutesManualImportPreview, buildCollectionRoutesManualImportPreview, persistCollectionRoutesImportPreview } from '../functions/_lib/collection-routes-store.js';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../migrations/0017_create_collection_routes_phase1a.sql', import.meta.url), 'utf8'));
let failRows = false;
let observePublication = false;
const db = {
  prepare(sql) {
    let values = [];
    const statement = {
      bind(...args) { values = args; return statement; },
      async first() { return sqlite.prepare(sql).get(...values) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...values), meta: {size_after:100000000} }; },
      async run() { return { success: true, meta: sqlite.prepare(sql).run(...values) }; }
    };
    return statement;
  },
  async batch(statements) {
    if (observePublication) {
      const batch = sqlite.prepare('SELECT api_status, finished_at FROM collection_import_batches ORDER BY rowid DESC LIMIT 1').get();
      assert.equal(batch.api_status, 'pending', 'An unfinished import must never advertise ready data');
      assert.equal(batch.finished_at, null);
    }
    if (failRows) throw new Error('forced row storage failure');
    sqlite.exec('BEGIN');
    try { const results = []; for (const statement of statements) results.push(await statement.run()); sqlite.exec('COMMIT'); return results; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  }
};
const env = { DB_ARCHIVE: db, DB_CORE: db, DB_AUDIT: db };
const user = { id: 'audit-dispatcher' };
const input = { filename: 'audit.json', text: JSON.stringify([{customerName:'Audit customer', addressRaw:'Trnkova 137, Brno', siteName:'Audit site', wasteType:'SKO', frequency:'1x7', containerVolume:1100, containerCount:1}]) };
const saved = await createCollectionRoutesManualImportPreview(env, user, input);
assert.equal(saved.batch.rowCount, 1);
assert.equal(sqlite.prepare('SELECT count(*) AS n FROM collection_import_rows WHERE batch_id=?').get(saved.batch.id).n, 1, 'Default null limit must persist all manual rows');
assert.equal(saved.batch.apiStatus, 'ready');
assert.ok(saved.batch.finishedAt);

observePublication = true;
await createCollectionRoutesManualImportPreview(env, user, input);
failRows = true;
await assert.rejects(createCollectionRoutesManualImportPreview(env, user, input));
const failed = sqlite.prepare('SELECT api_status, finished_at FROM collection_import_batches ORDER BY rowid DESC LIMIT 1').get();
assert.equal(failed.api_status, 'pending');
assert.equal(failed.finished_at, null);
assert.equal(sqlite.prepare("SELECT count(*) AS n FROM collection_import_batches WHERE api_status='ready'").get().n, 2);
console.log('Collection import defaults, publication barrier and interrupted-write tests passed.');

failRows = false;
const vistosPreview = buildCollectionRoutesManualImportPreview(input);
const snapshotOptions = {source:'vistos',sourceMode:'vistos-komunal-preview',message:'Audit snapshot',sourceEntity:'ContractRow',persistRowsLimit:10000,derivedRowsLimit:0};
const firstSnapshot = await persistCollectionRoutesImportPreview(env,user,vistosPreview,snapshotOptions);
const beforeRepeat = sqlite.prepare('SELECT count(*) AS n FROM collection_import_rows').get().n;
const repeatSnapshot = await persistCollectionRoutesImportPreview(env,user,vistosPreview,snapshotOptions);
assert.equal(repeatSnapshot.batch.id,firstSnapshot.batch.id);
assert.equal(repeatSnapshot.unchanged,true);
assert.ok(repeatSnapshot.batch.sourceVerifiedAt);
assert.equal(sqlite.prepare('SELECT count(*) AS n FROM collection_import_rows').get().n,beforeRepeat);
console.log('Unchanged Vistos snapshots reverified without duplicating archived rows.');
