import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { fingerprint } from '../functions/_lib/vistos-values.js';
import { preflightVistosExport, normalizeVistosExportPage } from '../functions/_lib/vistos-export-preflight.js';
import { planVistosImportPage, vistosImportIdentity } from '../functions/_lib/vistos-import-plan.js';

globalThis.crypto ||= webcrypto;
// Synthetic identities, fields and amounts only. No original export fixtures.
const contract = { verified: true, entity: 'Payment', revision: 'synthetic-v1', fields: [
  { key: 'Id', headers: ['Id'], type: 'id', role: 'id' },
  { key: 'Modified', headers: ['Modified'], type: 'datetime', role: 'modified' },
  { key: 'Amount', headers: ['Amount'], type: 'decimal', role: 'amount', currencyKey: 'Currency' },
  { key: 'Currency', headers: ['Currency'], type: 'currency', allowedValues: ['CZK', 'EUR'] },
  { key: 'Note', headers: ['Note'], type: 'text' },
] };
const payload = (modified = '2024-01-02T10:00:00Z', amount = '12.30') => ({ entity: 'Payment',
  columns: ['Id', 'Modified', 'Amount', 'Currency', 'Note'],
  rows: [['101', modified, amount, 'CZK', 'SYNTHETIC_PRIVATE_TEXT']] });
const identity = { installation: 'synthetic-installation', entity: 'Payment', sourceId: '101' };
const absent = () => ({ ...identity, scopeAndRelationsVerified: true, exists: false });
const manifest = { fileSha256: 'a'.repeat(64), pageIndex: 0, rowOffset: 0, scopeRevision: 'synthetic-approved-scope' };
const plan = (extra = {}) => planVistosImportPage({ payload: payload(), contract,
  installation: identity.installation, manifest, observations: [absent()], ...extra });
const stored = row => ({ revision: 'synthetic-r1', contentHash: row.contentHash,
  schemaHash: row.schemaHash, fieldSetHash: row.fieldSetHash, sourceModified: row.sourceModified, tombstone: false });
const exists = row => ({ ...identity, scopeAndRelationsVerified: true, exists: true, record: stored(row) });

test('canonical normalization shares preflight and retains exact decimals without leaking through preview', async () => {
  const input = payload(undefined, '9007199254740991.123456789');
  const normalized = await normalizeVistosExportPage(input, contract);
  assert.equal(normalized.preflight.ok, true);
  assert.equal(normalized.records[0].fields.Amount, '9007199254740991.123456789');
  assert.equal(normalized.records[0].sourceModified, '2024-01-02T10:00:00.000Z');
  assert.equal(normalized.records[0].sourceId, '101');
  assert.deepEqual(normalized.preflight, await preflightVistosExport(input, contract));
  assert.equal(JSON.stringify(normalized.preflight).includes('SYNTHETIC_PRIVATE_TEXT'), false);
  assert.equal(JSON.stringify(normalized.preflight).includes('9007199254740991.123456789'), false);
});

test('a failed or duplicate page yields no canonical source records', async () => {
  for (const input of [payload(undefined, 1.23), { ...payload(), rows: [...payload().rows, ...payload().rows] },
    { ...payload(), columns: ['Note'], rows: [['101']] }]) {
    const result = await normalizeVistosExportPage(input, contract);
    assert.equal(result.preflight.ok, false);
    assert.deepEqual(result.records, []);
  }
});

test('manifest and identity frame installation and entity without collisions', async () => {
  assert.notEqual(vistosImportIdentity('a:b', 'Company', '1'), vistosImportIdentity('a', 'Company', '1'));
  assert.notEqual(vistosImportIdentity('a', 'Company', '1'), vistosImportIdentity('a', 'DirectoryWithBranch', '1'));
  for (const sourceId of ['01', 0, -1, '1.0', '9007199254740992']) assert.equal(vistosImportIdentity('a', 'Company', sourceId), null);
  const first = await plan(), again = await plan();
  assert.equal(first.pageId, again.pageId);
  assert.equal(first.planHash, again.planHash);
  assert.equal(first.ok, true);
  assert.equal(first.summary.insert, 1);
  assert.deepEqual(first.records[0].expected, { exists: false });
  const other = await plan({ manifest: { ...manifest, fileSha256: 'b'.repeat(64) } });
  assert.notEqual(first.batchId, other.batchId);
  assert.notEqual(first.pageId, other.pageId);
});

test('unknown or failed scoped reads never establish absence', async () => {
  for (const observations of [[], [{ ...absent(), scopeAndRelationsVerified: false }],
    [{ ...absent(), exists: null }], [{ ...absent(), record: {} }]]) {
    const result = await plan({ observations });
    assert.equal(result.ok, false);
    assert.equal(result.summary.insert, 0);
    assert.equal(result.summary.review, 1);
  }
});

test('observations cannot cross installation/entity or repeat an identity', async () => {
  for (const observations of [[{ ...absent(), installation: 'other' }],
    [{ ...absent(), entity: 'Company' }], [absent(), absent()], [{ ...absent(), sourceId: '102' }]]) {
    const result = await plan({ observations });
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes('invalid_or_duplicate_scoped_observation'));
    assert.deepEqual(result.records, []);
  }
});

test('repeating an applied file is unchanged and cannot create another source identity', async () => {
  const first = await plan(), row = first.records[0];
  const repeated = await plan({ observations: [exists(row)] });
  assert.equal(repeated.records[0].action, 'unchanged');
  assert.equal(repeated.summary.insert, 0);
  assert.equal(repeated.summary.update, 0);
  assert.equal(repeated.records[0].expected.revision, 'synthetic-r1');
});

test('older export cannot overwrite newer API; a newer precise source version can be proposed conditionally', async () => {
  const old = (await plan()).records[0];
  const newer = (await plan({ payload: payload('2024-01-03T10:00:00Z', '20.00') })).records[0];
  const keepApi = await plan({ observations: [exists(newer)] });
  assert.equal(keepApi.records[0].action, 'older');
  assert.equal(keepApi.summary.update, 0);
  const proposed = await plan({ payload: payload('2024-01-03T10:00:00Z', '20.00'), observations: [exists(old)] });
  assert.equal(proposed.records[0].action, 'update');
  const { tombstone, ...expected } = stored(old);
  assert.deepEqual(proposed.records[0].expected, { exists: true, ...expected });
});

test('equal Modified with different content is an explicit conflict', async () => {
  const old = (await plan()).records[0];
  const result = await plan({ payload: payload(undefined, '22.00'), observations: [exists(old)] });
  assert.equal(result.records[0].reason, 'same_version_different_content');
  assert.equal(result.summary.update, 0);
  assert.equal(result.ok, false);
});

test('missing or imprecise Modified allows new inserts only, never different-content updates', async () => {
  const old = (await plan()).records[0];
  for (const modified of [null, '2024-01-02', '2024-01-02T10:00Z', '2. 1. 2024 10:00:00']) {
    const incoming = payload(modified, '22.00');
    const insert = await plan({ payload: incoming });
    assert.equal(insert.summary.insert, 1);
    assert.equal(insert.records[0].sourceModified, null);
    const existing = await plan({ payload: incoming, observations: [exists(old)] });
    assert.equal(existing.records[0].reason, 'precise_modified_required_for_update');
    assert.equal(existing.summary.update, 0);
    const repeated = await plan({ payload: incoming, observations: [exists(insert.records[0])] });
    assert.equal(repeated.summary.unchanged, 1);
  }
});

test('unknown stored version, changed field coverage, mappings or tombstones require review', async () => {
  const old = (await plan()).records[0];
  for (const patch of [{ sourceModified: undefined }, { revision: '' }, { tombstone: true },
    { tombstone: undefined }, { schemaHash: 'b'.repeat(64) }, { fieldSetHash: 'b'.repeat(64) },
    { contentHash: 'invalid' }, { sourceModified: '2024-01-02T10:00:00Z' }]) {
    const observation = exists(old); Object.assign(observation.record, patch);
    const result = await plan({ observations: [observation] });
    assert.equal(result.ok, false);
    assert.equal(result.summary.update, 0);
    assert.equal(result.summary.unchanged, 0);
  }
  const changedSchema = JSON.parse(JSON.stringify(contract)); changedSchema.fields[2].maxScale = 5;
  const remapped = await plan({ contract: changedSchema, observations: [exists(old)] });
  assert.equal(remapped.records[0].reason, 'stored_mapping_or_columns_differ');
});

test('unqualified local timestamps keep their source wall clock instead of collapsing into the same day', async () => {
  const first = (await plan({ payload: payload('2. 1. 2024 10:00:00') })).records[0];
  const second = await plan({ payload: payload('2. 1. 2024 11:00:00'), observations: [exists(first)] });
  assert.equal(first.sourceModified, null);
  assert.equal(first.fields.Modified.source, '2. 1. 2024 10:00:00');
  assert.equal(second.records[0].fields.Modified.source, '2. 1. 2024 11:00:00');
  assert.notEqual(first.contentHash, second.records[0].contentHash);
  assert.equal(second.records[0].reason, 'precise_modified_required_for_update');
  assert.equal(second.summary.unchanged, 0);
});

test('unmapped columns and label references block proposed business writes', async () => {
  const unknown = await plan({ payload: { ...payload(), columns: [...payload().columns, 'Unknown'],
    rows: [payload().rows[0].concat('SYNTHETIC_UNMAPPED')] } });
  assert.equal(unknown.records[0].reason, 'unmapped_source_columns_require_staging');
  const referenceContract = JSON.parse(JSON.stringify(contract));
  referenceContract.fields.push({ key: 'Customer', type: 'reference_label', headers: ['Customer'] });
  const unresolved = await plan({ contract: referenceContract, payload: { ...payload(),
    columns: [...payload().columns, 'Customer'], rows: [payload().rows[0].concat('SYNTHETIC_LABEL')] } });
  assert.equal(unresolved.records[0].reason, 'reference_label_requires_api_identity');
});

test('cross-page source duplicates are rejected while page identity distinguishes offsets', async () => {
  const first = await plan();
  const next = await plan({ manifest: { ...manifest, pageIndex: 1, rowOffset: 500 }, seenIdentities: [identity] });
  assert.notEqual(first.pageId, next.pageId);
  assert.equal(next.batchId, first.batchId);
  assert.equal(next.records[0].rowNumber, 502);
  assert.equal(next.records[0].reason, 'duplicate_identity_across_file_pages');
  const invalidLedger = await plan({ seenIdentities: [{ ...identity, entity: 'Company' }] });
  assert.ok(invalidLedger.errors.includes('invalid_prior_page_identity_ledger'));
});

test('bounded pages and invalid manifests fail before any per-record plan', async () => {
  for (const patch of [{ fileSha256: 'bad' }, { pageIndex: -1 }, { rowOffset: 1.5 }, { scopeRevision: '' }]) {
    const result = await plan({ manifest: { ...manifest, ...patch } });
    assert.deepEqual(result.errors, ['invalid_trusted_staging_context']);
    assert.deepEqual(result.records, []);
  }
  const oversized = await plan({ payload: { ...payload(), rows: Array.from({ length: 501 }, () => payload().rows[0]) } });
  assert.equal(oversized.ok, false);
  assert.ok(oversized.errors.includes('export_preflight_failed'));
});

test('planner never advances a sync checkpoint, deletes absent records or declares a completed import', async () => {
  const result = await plan();
  assert.equal(result.writeReady, false);
  assert.equal(result.productionWrite, false);
  assert.equal(result.importExecuted, false);
  assert.equal(result.policy.deleteAbsentRecords, false);
  assert.equal(result.policy.advanceApiCheckpoint, false);
  assert.equal(result.policy.markBootstrapComplete, false);
  assert.equal(result.records.length, 1);
  assert.match(result.planHash, /^[a-f0-9]{64}$/);
  assert.match(await fingerprint(contract), /^[a-f0-9]{64}$/);
});

// Test adapter only: a future database writer must enforce the same revision,
// hash and precise timestamp under its transaction/unique key. These tests prove
// the planner carries enough expected state; they are not a production writer.
function conditionStillMatches(row, current) {
  if (!row.expected) return false;
  if (!row.expected.exists) return !current;
  return current && ['revision', 'contentHash', 'fieldSetHash', 'schemaHash', 'sourceModified']
    .every(key => current[key] === row.expected[key]);
}

test('a concurrent newer API version invalidates a prepared update and replanning protects it', async () => {
  const original = (await plan()).records[0];
  const importPage = payload('2024-01-03T10:00:00Z', '20.00');
  const pending = (await plan({ payload: importPage, observations: [exists(original)] })).records[0];
  assert.equal(pending.action, 'update');
  assert.equal(conditionStillMatches(pending, stored(original)), true);
  const apiRow = (await plan({ payload: payload('2024-01-04T10:00:00Z', '30.00') })).records[0];
  const afterApi = { ...stored(apiRow), revision: 'synthetic-api-r2' };
  assert.equal(conditionStillMatches(pending, afterApi), false);
  const observation = { ...exists(apiRow), record: afterApi };
  const replanned = await plan({ payload: importPage, observations: [observation] });
  assert.equal(replanned.records[0].action, 'older');
});

test('a concurrent insert invalidates expected absence instead of becoming an unconditional upsert', async () => {
  const pending = (await plan()).records[0];
  assert.equal(conditionStillMatches(pending, null), true);
  const concurrent = (await plan({ payload: payload('2024-01-04T10:00:00Z') })).records[0];
  assert.equal(conditionStillMatches(pending, stored(concurrent)), false);
});

test('replanning after partial application preserves the committed row and proposes only the remaining insert', async () => {
  const input = payload();
  input.rows.push(['102', ...input.rows[0].slice(1)]);
  const secondAbsent = { ...absent(), sourceId: '102' };
  const initial = await plan({ payload: input, observations: [absent(), secondAbsent] });
  assert.equal(initial.summary.insert, 2);
  const restarted = await plan({ payload: input, observations: [exists(initial.records[0]), secondAbsent] });
  assert.equal(restarted.summary.unchanged, 1);
  assert.equal(restarted.summary.insert, 1);
  assert.equal(restarted.summary.update, 0);
  assert.equal(restarted.records[1].identity.sourceId, '102');
  assert.equal(restarted.batchId, initial.batchId);
  assert.equal(restarted.pageId, initial.pageId);
});
