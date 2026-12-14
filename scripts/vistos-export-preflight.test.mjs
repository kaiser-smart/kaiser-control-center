import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import {
  preflightVistosExport, parseVistosExportDate, parseVistosExportDecimal,
} from '../functions/_lib/vistos-export-preflight.js';

globalThis.crypto ||= webcrypto;

// Every value in this file is synthetic. No production export, identifier,
// captioned company, contact, document or payment is used as a fixture.
const schema = (extra = {}) => ({
  verified: true, entity: 'Payment', revision: 'synthetic-schema-v1',
  timeZone: 'Europe/Prague', timeZoneVerified: true,
  fields: [
    { key: 'Id', headers: ['Systémové ID', 'Id'], type: 'id', role: 'id' },
    { key: 'Modified', headers: ['Změněno', 'Modified'], type: 'datetime', role: 'modified' },
    { key: 'Created', headers: ['Vytvořeno', 'Created'], type: 'datetime', role: 'created' },
    { key: 'Amount', headers: ['Částka', 'Amount'], type: 'decimal', role: 'amount', currencyKey: 'Currency' },
    { key: 'Currency', headers: ['Měna', 'Currency'], type: 'currency', allowedValues: ['CZK', 'EUR'] },
    { key: 'Note', headers: ['Poznámka', 'Note'], type: 'text' },
  ], ...extra,
});
const payload = (rows = [[101, '15. 1. 2024 12:34:56.789', '10. 1. 2024 09:00:00', '1200.00', 'CZK', 'SYNTHETIC_PRIVATE_TEXT']], extra = {}) => ({
  entity: 'Payment', columns: ['Systémové ID', 'Změněno', 'Vytvořeno', 'Částka', 'Měna', 'Poznámka'], rows, ...extra,
});
const codes = result => result.issues.map(issue => issue.code);
const freezeDeep = value => {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freezeDeep); }
  return value;
};

test('preflight is deterministic, read only and does not disclose source cell values', async () => {
  const input = freezeDeep(payload()), contract = freezeDeep(schema());
  const before = JSON.stringify({ input, contract });
  const a = await preflightVistosExport(input, contract);
  const b = await preflightVistosExport(input, contract);
  assert.equal(a.ok, true);
  assert.equal(a.canStage, true);
  assert.equal(a.summary.validRows, 1);
  assert.equal(a.summary.versionedUpsertRows, 1);
  assert.equal(a.operationPolicy.mode, 'versioned_upsert');
  assert.equal(a.operationPolicy.productionWrite, false);
  assert.equal(a.operationPolicy.deleteAbsentRecords, false);
  assert.equal(a.operationPolicy.advanceApiCheckpoint, false);
  assert.equal(a.operationPolicy.markBootstrapComplete, false);
  assert.equal(a.operationPolicy.requireStoredVersionComparison, true);
  assert.match(a.auditHash, /^[a-f0-9]{64}$/);
  assert.match(a.identityHash, /^[a-f0-9]{64}$/);
  assert.equal(a.auditHash, b.auditHash);
  assert.equal(JSON.stringify(a).includes('SYNTHETIC_PRIVATE_TEXT'), false);
  assert.equal(JSON.stringify({ input, contract }), before);
});

test('a verified server schema and an explicit ID role are mandatory, with no guessed header aliases', async () => {
  for (const contract of [null, {}, schema({ verified: false }), schema({ revision: '' }), schema({ fields: [] })]) {
    const result = await preflightVistosExport(payload(), contract);
    assert.equal(result.ok, false);
    assert.equal(result.operationPolicy.mode, 'blocked');
  }
  const onlyKey = schema({ fields: [{ key: 'Id', headers: ['Id'], type: 'id', role: 'id' }] });
  const result = await preflightVistosExport(payload(), onlyKey);
  assert.ok(codes(result).includes('source_id_column_missing'));
});

test('ContractRow and ServiceListItem stay distinct and missing contract IDs cannot be replaced by captions', async () => {
  const fields = [{ key: 'Id', headers: ['Id', 'Systémové ID'], type: 'id', role: 'id' },
    { key: 'Contract_FK', headers: ['Smlouva'], type: 'reference_id' }];
  const missingId = await preflightVistosExport({ entity: 'ContractRow', columns: ['Smlouva'], rows: [['SYNTHETIC_CONTRACT']] },
    schema({ entity: 'ContractRow', fields }));
  assert.ok(codes(missingId).includes('source_id_column_missing'));
  assert.match(missingId.auditHash, /^[a-f0-9]{64}$/);
  assert.equal(missingId.identityHash, null);
  const wrongEntity = await preflightVistosExport({ entity: 'ContractRow', columns: ['Id'], rows: [[101]] },
    schema({ entity: 'ServiceListItem', fields }));
  assert.deepEqual(codes(wrongEntity), ['source_entity_contract_mismatch']);
  const wrongSheet = await preflightVistosExport(payload(undefined, { sheetName: 'ContractRow' }), schema());
  assert.ok(codes(wrongSheet).includes('source_sheet_entity_mismatch'));
});

test('only an unambiguous trailing export footer is removed; a real final row is retained', async () => {
  const base = payload().rows[0];
  const result = await preflightVistosExport(payload([base,
    ['Vyexportováno z Vistosu dne 15. 1. 2024 v 12:00'], [], [null, '']]), schema());
  assert.equal(result.ok, true);
  assert.equal(result.summary.dataRows, 1);
  assert.equal(result.summary.footerRowsSkipped, 1);
  assert.equal(result.summary.emptyRowsSkipped, 2);
  const interior = await preflightVistosExport(payload([
    ['Vyexportováno z Vistosu dne 15. 1. 2024 v 12:00'], base]), schema());
  assert.equal(interior.ok, false);
  assert.equal(interior.summary.footerRowsSkipped, 0);
  const realLast = await preflightVistosExport(payload([base, [102, ...base.slice(1)]]), schema());
  assert.equal(realLast.summary.dataRows, 2);
});

test('IDs must be positive exact safe numeric identities and duplicate identities block the entire batch', async () => {
  for (const id of [null, '', 0, -1, true, '001', '1e3', '1.2', 9007199254740992, '9007199254740992']) {
    const input = payload(); input.rows[0][0] = id;
    const result = await preflightVistosExport(input, schema());
    assert.equal(result.ok, false, `synthetic invalid ID type: ${typeof id}`);
  }
  const base = payload().rows[0];
  const result = await preflightVistosExport(payload([base, ['101', ...base.slice(1)]]), schema());
  assert.equal(result.summary.uniqueIdentities, 1);
  assert.equal(result.summary.duplicateIdentityRows, 2);
  assert.equal(result.summary.invalidRows, 2);
  assert.equal(result.summary.validRows, 0);
  assert.equal(result.operationPolicy.allowUpdateExisting, false);
  assert.deepEqual(result.issues.find(issue => issue.code === 'duplicate_source_identity'),
    { severity: 'error', code: 'duplicate_source_identity', rowNumber: 3, firstRowNumber: 2 });
});

test('duplicate column names and two aliases targeting one field are not silently overwritten', async () => {
  const first = await preflightVistosExport({ entity: 'Payment', columns: ['Id', 'Id'], rows: [[101, 102]] }, schema());
  assert.ok(codes(first).includes('duplicate_column_header'));
  const aliases = await preflightVistosExport({ entity: 'Payment', columns: ['Id', 'Systémové ID'], rows: [[101, 101]] }, schema());
  assert.ok(codes(aliases).includes('multiple_columns_for_api_field'));
  const whitespace = await preflightVistosExport({ entity: 'Payment', columns: ['Id', ' Id '], rows: [[101, 101]] }, schema());
  assert.ok(codes(whitespace).includes('duplicate_column_header'));
});

test('duplicate runtime captions are blocked only when selected; exact API keys remain usable', async () => {
  const contract = schema({ fields: [schema().fields[0], schema().fields[1],
    { key: 'IsPaid', headers: ['IsPaid', 'Uhrazeno'], type: 'boolean' },
    { key: 'AmountPaid', headers: ['AmountPaid', 'Uhrazeno'], type: 'decimal' }] });
  const ambiguous = await preflightVistosExport({ entity: 'Payment', columns: ['Id', 'Uhrazeno'], rows: [[101, '12.00']] }, contract);
  assert.ok(codes(ambiguous).includes('ambiguous_column_caption'));
  const exact = await preflightVistosExport({ entity: 'Payment', columns: ['Id', 'IsPaid', 'AmountPaid'], rows: [[101, 'False', '12.00']] }, contract);
  assert.equal(exact.ok, true);
  assert.equal(exact.operationPolicy.mode, 'insert_new_only');
});

test('source modified without a verified zone or sufficient precision permits new records only', async () => {
  for (const modified of [null, '2024-01-15', '15. 1. 2024 12:34']) {
    const input = payload(); input.rows[0][1] = modified;
    const result = await preflightVistosExport(input, schema());
    assert.equal(result.ok, true);
    assert.equal(result.summary.insertOnlyRows, 1);
    assert.equal(result.operationPolicy.allowInsertNew, true);
    assert.equal(result.operationPolicy.allowUpdateExisting, false);
  }
  const zoneUnknown = await preflightVistosExport(payload(), schema({ timeZoneVerified: false }));
  assert.ok(codes(zoneUnknown).includes('modified_source_timezone_unverified'));
  assert.equal(zoneUnknown.operationPolicy.mode, 'insert_new_only');
  const noColumn = await preflightVistosExport({ entity: 'Payment', columns: ['Id'], rows: [[101]] }, schema());
  assert.ok(codes(noColumn).includes('source_modified_column_missing'));
  assert.equal(noColumn.operationPolicy.allowUpdateExisting, false);
});

test('Prague wall clocks preserve seconds and milliseconds in winter and summer', () => {
  const contract = schema();
  assert.deepEqual(parseVistosExportDate('15. 1. 2024 12:34:56.789', { type: 'datetime' }, contract),
    { day: '2024-01-15', precision: 'millisecond', instant: '2024-01-15T11:34:56.789Z' });
  assert.equal(parseVistosExportDate('15. 7. 2024 12:34:56', { type: 'datetime' }, contract).instant,
    '2024-07-15T10:34:56.000Z');
  assert.equal(parseVistosExportDate('2024-07-15T12:34:56Z', { type: 'datetime' }, {}).instant,
    '2024-07-15T12:34:56.000Z');
  assert.equal(parseVistosExportDate('2024-01-15T23:30:00Z', { type: 'datetime' }, contract).day, '2024-01-16');
});

test('DST gaps and repeated local hours require correction or an explicit offset', async () => {
  assert.equal(parseVistosExportDate('31. 3. 2024 02:30:00', { type: 'datetime' }, schema()).error,
    'nonexistent_local_datetime');
  assert.equal(parseVistosExportDate('27. 10. 2024 02:30:00', { type: 'datetime' }, schema()).error,
    'ambiguous_local_datetime_requires_offset');
  assert.equal(parseVistosExportDate('2024-10-27T02:30:00+02:00', { type: 'datetime' }, schema()).instant,
    '2024-10-27T00:30:00.000Z');
  assert.equal(parseVistosExportDate('2024-10-27T02:30:00+01:00', { type: 'datetime' }, schema()).instant,
    '2024-10-27T01:30:00.000Z');
  const input = payload(); input.rows[0][1] = '31. 3. 2024 02:30:00';
  assert.equal((await preflightVistosExport(input, schema())).ok, false);
});

test('calendar dates do not shift by timezone and impossible dates or malformed offsets are rejected', () => {
  assert.deepEqual(parseVistosExportDate('29. 2. 2024', { type: 'date' }, schema()),
    { day: '2024-02-29', precision: 'day', instant: null });
  for (const value of ['29. 2. 2023', '2024-02-30', '2024-01-15T25:00:00Z', '2024-01-15T12:00:00+14:30']) {
    assert.ok(parseVistosExportDate(value, { type: 'datetime' }, schema()).error);
  }
  assert.equal(parseVistosExportDate('2024-01-15T12:00:00', { type: 'date' }, schema()).error, 'date_contains_time');
  assert.equal(parseVistosExportDate('False', { type: 'date' }, schema()).error, 'invalid_datetime_format');
});

test('Excel serial dates need an explicit date system and reject the fictitious 1900 leap day', () => {
  const serial = String((Date.UTC(2024, 0, 15, 12) - Date.UTC(1899, 11, 30)) / 86400000);
  assert.equal(parseVistosExportDate(serial, { type: 'datetime', encoding: 'excel1900' }, schema()).instant,
    '2024-01-15T11:00:00.000Z');
  assert.equal(parseVistosExportDate(serial, { type: 'datetime' }, schema()).error, 'invalid_datetime_format');
  assert.equal(parseVistosExportDate('60', { type: 'date', encoding: 'excel1900' }, schema()).error, 'invalid_excel_serial');
  assert.equal(parseVistosExportDate('0', { type: 'date', encoding: 'excel1904' }, schema()).day, '1904-01-01');
});

test('accounting amounts retain exact decimals and cannot be inferred from lossy floating point', () => {
  assert.deepEqual(parseVistosExportDecimal('00012.3400'), { canonical: '12.3400', scale: 4 });
  assert.deepEqual(parseVistosExportDecimal('1\u00a0234,5600', { decimalFormat: 'cs-CZ' }), { canonical: '1234.5600', scale: 4 });
  assert.deepEqual(parseVistosExportDecimal('0.00'), { canonical: '0.00', scale: 2 });
  assert.equal(parseVistosExportDecimal(1.25).error, 'decimal_requires_source_text');
  assert.equal(parseVistosExportDecimal(125).canonical, '125');
  assert.equal(parseVistosExportDecimal('12.001', { maxScale: 2 }).error, 'decimal_scale_exceeds_contract');
  for (const value of [true, false, {}, '1e3', '1,234.56', '1 23,45', 'CZK 12.00']) {
    assert.ok(parseVistosExportDecimal(value).error);
  }
  assert.deepEqual(parseVistosExportDecimal(null), { missing: true });
});

test('zero is not missing, currencies require a verified mapping and mixed currencies stay separate', async () => {
  const base = payload().rows[0];
  const input = payload([[101, ...base.slice(1, 3), '0.00', 'CZK', 'SYNTHETIC'],
    [102, ...base.slice(1, 3), '12.00', 'EUR', 'SYNTHETIC']]);
  const mixed = await preflightVistosExport(input, schema());
  assert.equal(mixed.ok, true);
  assert.deepEqual(mixed.currencies, { CZK: 1, EUR: 1 });
  input.rows[0][4] = null;
  const missing = await preflightVistosExport(input, schema());
  assert.ok(codes(missing).includes('amount_currency_missing_or_unverified'));
  const numeric = payload(); numeric.rows[0][4] = '77';
  assert.ok(codes(await preflightVistosExport(numeric, schema())).includes('currency_not_verified'));
  const mapped = schema(); mapped.fields[4].valueMap = { '77': 'CZK' };
  assert.equal((await preflightVistosExport(numeric, mapped)).ok, true);
});

test('financial fields cannot be contracted without a currency dependency', async () => {
  const contract = schema(); delete contract.fields[3].currencyKey;
  const result = await preflightVistosExport(payload(), contract);
  assert.ok(codes(result).includes('financial_currency_contract_missing'));
});

test('foreign captions never become IDs; explicitly retained labels require resolution before a write', async () => {
  const base = schema().fields.slice(0, 2);
  const input = { entity: 'Payment', columns: ['Id', 'Modified', 'Customer'], rows: [[101, '2024-01-15T12:00:00Z', 'SYNTHETIC_COMPANY_CAPTION']] };
  const idContract = schema({ fields: [...base, { key: 'Customer_FK', headers: ['Customer'], type: 'reference_id' }] });
  assert.ok(codes(await preflightVistosExport(input, idContract)).includes('reference_id_required'));
  const labelContract = schema({ fields: [...base, { key: 'Customer_FK', headers: ['Customer'], type: 'reference_label' }] });
  const labels = await preflightVistosExport(input, labelContract);
  assert.equal(labels.ok, true);
  assert.equal(labels.operationPolicy.mode, 'reference_resolution_required');
  assert.equal(labels.operationPolicy.allowInsertNew, false);
  assert.equal(labels.operationPolicy.allowUpdateExisting, false);
  assert.equal(labels.summary.referenceResolutionRows, 1);
});

test('short Created windows are only sample candidates, full declarations never prove completeness', async () => {
  const base = payload().rows[0];
  const input = payload([base, [102, base[1], '11. 1. 2024 09:00:00', ...base.slice(3)]]);
  const candidate = await preflightVistosExport(input, schema());
  assert.equal(candidate.classification.kind, 'sample_candidate');
  assert.equal(candidate.classification.basis.spanDays, 2);
  const full = await preflightVistosExport({ ...input, scope: { kind: 'full' } }, schema());
  assert.equal(full.classification.kind, 'declared_full_unverified');
  assert.equal(full.classification.completeSnapshotVerified, false);
  assert.equal(full.operationPolicy.markBootstrapComplete, false);
  const sample = await preflightVistosExport({ ...input, scope: { kind: 'sample' } }, schema());
  assert.equal(sample.classification.kind, 'declared_sample');
  const noCreated = payload(); noCreated.rows[0][2] = null;
  assert.equal((await preflightVistosExport(noCreated, schema())).classification.kind, 'unknown');
});

test('a narrow due-date or future validity window is not evidence of a sample', async () => {
  const fields = [...schema().fields.slice(0, 2), { key: 'DueDate', headers: ['DueDate'], type: 'date' }];
  const result = await preflightVistosExport({ entity: 'Payment', columns: ['Id', 'Modified', 'DueDate'],
    rows: [[101, '2024-01-15T12:00:00Z', '2035-01-15'], [102, '2024-01-16T12:00:00Z', '2035-01-16']] }, schema({ fields }));
  assert.equal(result.ok, true);
  assert.equal(result.classification.kind, 'unknown');
  assert.equal(result.classification.shortCreatedWindow, false);
});

test('unmapped columns remain unmapped and are described without returning their values', async () => {
  const input = { entity: 'Payment', columns: ['Id', 'Modified', 'UnknownCaption'],
    rows: [[101, '2024-01-15T12:00:00Z', 'SYNTHETIC_UNMAPPED_PRIVATE_VALUE']] };
  const result = await preflightVistosExport(input, schema());
  assert.equal(result.ok, true);
  assert.deepEqual(result.unmappedColumns, ['UnknownCaption']);
  assert.equal(result.operationPolicy.unmappedColumns, 'preserve_source_only');
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_UNMAPPED_PRIVATE_VALUE'), false);
});

test('object rows, extra cells, unsafe integer types and bounded diagnostics are handled explicitly', async () => {
  const object = await preflightVistosExport({ entity: 'Payment', columns: ['Id', 'Modified'],
    rows: [{ Id: 101, Modified: '2024-01-15T12:00:00Z' }] }, schema());
  assert.equal(object.ok, true);
  const extra = await preflightVistosExport({ entity: 'Payment', columns: ['Id'], rows: [[101, 'SYNTHETIC_EXTRA']] }, schema());
  assert.ok(codes(extra).includes('row_has_extra_cells'));
  const bad = await preflightVistosExport({ entity: 'Payment', columns: ['Id'], rows: Array.from({ length: 20 }, () => ['bad']) }, schema(), { maxIssues: 3 });
  assert.equal(bad.summary.invalidRows, 20);
  assert.equal(bad.issues.length, 3);
  assert.equal(bad.issueCounts.truncated, true);
  assert.equal(bad.issueCounts.byCode.invalid_source_id, 20);
  const limited = await preflightVistosExport(payload([payload().rows[0], payload().rows[0]]), schema(), { maxRows: 1 });
  assert.deepEqual(codes(limited), ['export_preview_limit_exceeded']);
});

test('identity fingerprints ignore row order while audit fingerprints retain content, order and contract revision', async () => {
  const base = payload().rows[0], second = [102, ...base.slice(1)];
  const first = await preflightVistosExport(payload([base, second]), schema());
  const reversed = await preflightVistosExport(payload([second, base]), schema());
  assert.equal(first.identityHash, reversed.identityHash);
  assert.notEqual(first.auditHash, reversed.auditHash);
  const revision = await preflightVistosExport(payload([base, second]), schema({ revision: 'synthetic-schema-v2' }));
  assert.equal(first.identityHash, revision.identityHash);
  assert.notEqual(first.auditHash, revision.auditHash);
  const changed = [...base]; changed[3] = '1200.000';
  const precision = await preflightVistosExport(payload([changed, second]), schema());
  assert.equal(first.identityHash, precision.identityHash);
  assert.notEqual(first.auditHash, precision.auditHash);
});
