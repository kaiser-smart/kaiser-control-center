import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionCookie } from '../functions/_lib/auth.js';
import { IMPORT_PREVIEW_LIMITS, readImportPreviewJson, schemaForImportPreview,
  previewVistosImport, importPreviewFailure } from '../functions/_lib/vistos-import-preview.js';
import { onRequestPost } from '../functions/api/vistos/import-preview.js';

const schema = { status: 'OK', data: { EntityName: 'Payment', Columns: [
  { ColumnName: 'Id', Caption: 'Systémové ID', DataType: 'int' },
  { ColumnName: 'Modified', Caption: 'Změněno', DataType: 'datetime' },
  { ColumnName: 'Created', Caption: 'Vytvořeno', DataType: 'datetime' },
  { ColumnName: 'SyntheticAmount', Caption: 'Částka', DataType: 'decimal(18,2)' },
  { ColumnName: 'Description', Caption: 'Popis', DataType: 'nvarchar' },
  { ColumnName: 'Password', Caption: 'Heslo', DataType: 'nvarchar' }
] } };
const payload = { entity: 'Payment', columns: ['Systémové ID', 'Změněno', 'Částka'],
  rows: [['17', '2026-02-01T10:00:00Z', '123.45']], scope: { kind: 'sample' } };
const request = (body, headers = {}) => new Request('https://app.example.test/api/vistos/import-preview', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body)
});

test('bounded preview rejects client schema claims, unknown entities and oversized or invalid input', async () => {
  assert.deepEqual(await readImportPreviewJson(request(payload)), payload);
  await assert.rejects(readImportPreviewJson(request({ ...payload, schemaContract: { verified: true } })), { code: 'vistos_import_client_contract_forbidden' });
  await assert.rejects(readImportPreviewJson(request({ ...payload, entity: 'User' })), { code: 'vistos_import_entity_invalid' });
  await assert.rejects(readImportPreviewJson(request({ ...payload, rows: Array(501).fill([]) })), { code: 'vistos_import_preview_limits' });
  await assert.rejects(readImportPreviewJson(request('x'.repeat(IMPORT_PREVIEW_LIMITS.bytes + 1))), { code: 'vistos_import_preview_too_large' });
  await assert.rejects(readImportPreviewJson(request('{ broken')), { code: 'vistos_import_json_invalid' });
  await assert.rejects(readImportPreviewJson(request(payload, { Origin: 'https://other.invalid' })), { code: 'vistos_import_invalid_origin' });
  await assert.rejects(readImportPreviewJson(request(payload, { 'Content-Type': 'application/octet-stream' })), { code: 'vistos_import_json_required' });
});

test('mapping uses source schema, omits secret fields and does not invent local time zone or aliases', async () => {
  const mapping = await schemaForImportPreview('Payment', schema);
  assert.equal(mapping.verified, true);
  assert.equal(mapping.timeZone, undefined);
  assert.equal(mapping.fields.find(field => field.key === 'SyntheticAmount').type, 'decimal');
  assert.deepEqual(mapping.fields.find(field => field.key === 'Id').headers, ['Id', 'Systémové ID']);
  assert.ok(!mapping.fields.some(field => /password/i.test(field.key)));
  assert.match(mapping.revision, /^[a-f0-9]{64}$/);
  assert.equal((await schemaForImportPreview('Payment', schema, { sourceTimeZone: 'Europe/Prague' })).timeZone, undefined);
  assert.equal((await schemaForImportPreview('Payment', schema, { sourceTimeZone: 'Europe/Prague', sourceTimeZoneVerified: true })).timeZone, 'Europe/Prague');
  await assert.rejects(schemaForImportPreview('Payment', { data: { EntityName: 'Contact', Columns: schema.data.Columns } }), { code: 'vistos_import_schema_entity_mismatch' });
  await assert.rejects(schemaForImportPreview('Payment', { data: { Columns: [{ Name: 'Id', Caption: 'System ID' }] } }), { code: 'vistos_import_schema_identity_unverified' });
});

test('read-only preview reports validation without rows, persistence or an import-complete claim', async () => {
  const installation = 'synthetic-installation';
  const env = { VISTOS_INSTALLATION_ID: installation, VISTOS_API_BASE_URL: 'https://source.example.test/api' };
  const scope = { installation, db: { prepare() { assert.fail('Unexpected database query'); } } };
  const calls = [];
  const result = await previewVistosImport(env, scope, payload, {
    loadContract: async () => ({ installation, apiOrigin: 'https://source.example.test', entities: {} }),
    login: async readEnv => { calls.push('login'); assert.equal(readEnv.VISTOS_REQUIRE_SHARED_BUDGET, true); return {}; },
    schema: async (_env, _session, entity) => { calls.push(entity); return schema; }
  });
  assert.deepEqual(calls, ['login', 'Payment']);
  assert.equal(result.readOnly, true);
  assert.equal(result.writesBusinessData, false);
  assert.equal(result.persisted, false);
  assert.equal(result.importExecuted, false);
  assert.equal(result.writeReady, false);
  assert.ok(!JSON.stringify(result).includes('123.45'), 'No source business values in response');
  assert.ok(!Object.hasOwn(result, 'rows'));
});

test('failure output never exposes arbitrary provider messages or diagnostic payloads', () => {
  const failure = importPreviewFailure({ status: 500, code: 'secret_source_error', message: 'raw-password customer@example.test' });
  assert.equal(failure.status, 503);
  assert.equal(failure.body.code, 'vistos_import_preview_unavailable');
  assert.ok(!JSON.stringify(failure).includes('raw-password'));
  assert.ok(!JSON.stringify(failure).includes('customer@example.test'));
  assert.equal(importPreviewFailure({ code: 'vistos_budget_storage_missing' }).status, 503);
  assert.equal(importPreviewFailure({ code: 'vistos_request_budget_unverified' }).status, 503);
  assert.equal(importPreviewFailure({ code: 'vistos_request_budget_exhausted' }).status, 429);
});

test('HTTP preview rejects unauthenticated, non-admin and disabled callers before schema access', async () => {
  const base = { AUTH_MODE: 'mock', APP_ENV: 'test', AUTH_SESSION_SECRET: 'synthetic-preview-secret' };
  const users = [[null, 401],
    [{ id: 'readonly-preview', role: 'readonly', active: true, status: 'active' }, 403],
    [{ id: 'disabled-preview', role: 'admin', active: false, status: 'disabled' }, 401]
  ];
  for (const [user, expectedStatus] of users) {
    const env = { ...base, AUTH_USERS_JSON: JSON.stringify(user ? [user] : []) };
    const headers = user ? { Cookie: (await createSessionCookie(env, user)).split(';')[0] } : {};
    const response = await onRequestPost({ env, request: request(payload, headers) });
    assert.equal(response.status, expectedStatus);
  }
});
