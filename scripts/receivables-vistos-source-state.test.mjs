import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getReceivablesPendingVistosSource as pendingSource } from '../functions/_lib/receivables-vistos-source-state.js';

async function fixture(action, masterCreated = '2026-09-25 10:00:00') {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0028_create_receivable_import_preview.sql', import.meta.url), 'utf8'));
  const insert = (id, kind, status, created, updated = created) => sqlite.prepare(`INSERT INTO receivable_import_batches
    (id,source,import_kind,status,created_at,updated_at,raw_payload) VALUES(?,'vistos',?,?,?,?,?)`)
    .run(id, kind, status, created, updated, JSON.stringify({ preserved: id }));
  if (masterCreated !== null) insert('master', 'vistos_invoice_snapshot', 'snapshot', masterCreated);
  const db = { prepare(sql) { return { async first() { return sqlite.prepare(sql).get() || null; } }; } };
  try { await action({ sqlite, db, insert }); } finally { sqlite.close(); }
}

test('strictly older full imports stop blocking without changing their status or evidence', () => fixture(async ({ sqlite, db, insert }) => {
  for (const [index, status] of ['snapshot_loading', 'snapshot_running', 'snapshot_capped'].entries()) {
    insert(`history-${index}`, 'vistos_invoice_snapshot', status, '2026-09-08 13:25:32', '2026-12-06 12:00:00');
  }
  const before = sqlite.prepare('SELECT * FROM receivable_import_batches ORDER BY id').all();
  assert.equal(await pendingSource(db), null, 'later updated_at on old evidence is not a new import');
  assert.deepEqual(sqlite.prepare('SELECT * FROM receivable_import_batches ORDER BY id').all(), before);
}));

for (const status of ['snapshot_loading', 'snapshot_running', 'snapshot_capped']) {
  for (const [label, created] of [
    ['equal timestamp', '2026-09-25 10:00:00'],
    ['equal ISO timestamp', '2026-09-25T10:00:00Z'],
    ['newer timestamp', '2026-09-25 11:00:00'],
    ['unknown timestamp', 'unknown']
  ]) {
    test(`${status} still blocks with ${label}`, () => fixture(async ({ db, insert }) => {
      insert('active', 'vistos_invoice_snapshot', status, created);
      assert.equal((await pendingSource(db))?.id, 'active');
    }));
  }
}

test('comparison is chronological across ISO and SQLite formats, not lexical', async () => {
  await fixture(async ({ db, insert }) => {
    insert('older-iso', 'vistos_invoice_snapshot', 'snapshot_running', '2026-09-25T09:00:00Z');
    assert.equal(await pendingSource(db), null);
  });
  await fixture(async ({ db, insert }) => {
    insert('newer-sqlite', 'vistos_invoice_snapshot', 'snapshot_running', '2026-09-25 11:00:00');
    assert.equal((await pendingSource(db))?.id, 'newer-sqlite');
  }, '2026-09-25T10:00:00Z');
});

for (const status of ['incremental_loading', 'incremental_running', 'incremental_applying']) {
  test(`${status} remains blocking even when older than the current master`, () => fixture(async ({ db, insert }) => {
    insert('delta', 'vistos_invoice_incremental', status, '2026-07-10 17:18:52');
    assert.equal((await pendingSource(db))?.id, 'delta');
  }));
}

test('no completed master or an invalid master timestamp cannot dismiss a full import', async () => {
  for (const masterCreated of [null, 'unknown']) {
    await fixture(async ({ db, insert }) => {
      insert('active', 'vistos_invoice_snapshot', 'snapshot_capped', '2026-07-10 17:18:52');
      assert.equal((await pendingSource(db))?.id, 'active');
    }, masterCreated);
  }
});

test('a later unfinished full import cannot supersede an earlier unfinished one', () => fixture(async ({ db, insert }) => {
  insert('old-active', 'vistos_invoice_snapshot', 'snapshot_running', '2026-07-10 17:18:52');
  insert('new-active', 'vistos_invoice_snapshot', 'snapshot_capped', '2026-09-25 10:00:00');
  assert.ok(['old-active', 'new-active'].includes((await pendingSource(db))?.id));
}, null));
