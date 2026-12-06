import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { buildCatalog, generateCatalog, listApiFiles } from './generate-smart-connector-catalog.mjs';
import { SMART_OPERATIONS, SMART_EXCLUDED_ROUTES, SMART_API_SOURCE_FILE_COUNT } from '../functions/_lib/smart-connector-catalog.generated.js';
import { ccsQuery } from '../functions/_lib/ccs-report.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const byId = new Map(SMART_OPERATIONS.map(operation => [operation.id, operation]));
const methodNames = { GET: 'Get', POST: 'Post', PUT: 'Put', PATCH: 'Patch', DELETE: 'Delete', HEAD: 'Head', OPTIONS: 'Options' };

test('generated catalog is current and accounts for every API source file', async () => {
  await generateCatalog({ check: true });
  const files = await listApiFiles();
  assert.equal(SMART_API_SOURCE_FILE_COUNT, files.length);
  const accounted = new Set([...SMART_OPERATIONS, ...SMART_EXCLUDED_ROUTES].map(item => item.source));
  assert.deepEqual([...accounted].sort(), files);
  assert.equal(byId.size, SMART_OPERATIONS.length, 'method/path pairs must be unique');
  assert.ok(SMART_OPERATIONS.length > 350, 'the connector must cover the existing application, not only a selected pilot');
});

test('catalog delegates to the real Cloudflare exports, including generic handlers and aliases', async () => {
  const modules = new Map();
  for (const operation of SMART_OPERATIONS) {
    if (!modules.has(operation.source)) modules.set(operation.source, await import(pathToFileURL(resolve(ROOT, operation.source))));
    const module = modules.get(operation.source);
    assert.equal(typeof operation.handler, 'function', operation.id);
    assert.equal(operation.handler, module[`onRequest${methodNames[operation.method]}`] || module.onRequest, operation.id);
  }
  assert.ok(byId.has('GET /api/data-box-plus/daily-digest-resend'));
  assert.ok(byId.has('POST /api/data-box-plus/daily-digest-resend'));
  assert.ok(byId.has('POST /api/data-box-plus/digest-links/revoke'));
  assert.equal(byId.get('POST /api/sarlota-promo').handler, byId.get('POST /api/ai/sarlota-promo').handler);

  // Inspect actual module exports, independently of the generator's source
  // scanner: no newly exported method can silently disappear from the catalog.
  for (const [source, module] of modules) {
    for (const name of Object.keys(module).filter(name => /^onRequest(?:Get|Post|Put|Patch|Delete|Head|Options)$/.test(name))) {
      const method = name.slice('onRequest'.length).toUpperCase();
      assert.ok(SMART_OPERATIONS.some(operation => operation.source === source && operation.method === method) ||
        SMART_EXCLUDED_ROUTES.some(exclusion => exclusion.source === source && exclusion.method === method), `${source} ${method} must be accounted for`);
    }
  }
});

test('service credentials, callbacks and provider-webhook transports cannot be invoked through the catalog', () => {
  for (const path of [
    '/api/me', '/api/auth/start', '/api/auth/verify', '/api/auth/logout', '/api/forpsi/analysis',
    '/api/repair/runner', '/api/vehicle-tracking/driver-rating-evidence',
    '/api/data-box-plus/internal-daily-digest', '/api/data-box-plus/internal-sync',
    '/api/receivables/vistos/invoice-sync-internal', '/api/receivables/kb/oauth/callback',
    '/api/communication/inbound-email', '/api/twilio/inbound', '/api/voice/sarlota'
  ]) {
    assert.ok(!SMART_OPERATIONS.some(operation => operation.path === path), path);
    assert.ok(SMART_EXCLUDED_ROUTES.some(exclusion => exclusion.path === path && exclusion.reason), path);
  }
  assert.ok(byId.has('POST /api/data-box-plus/sync'), 'the authenticated user-facing sync remains available');
  assert.ok(byId.has('POST /api/forpsi/oauth/access'), 'user-controlled connector access remains available');
  assert.ok(byId.has('GET /api/ai/user/me'), 'the non-cookie identity and effective-permissions endpoint remains available');
});

test('message sends, mixed destructive commands and capability-creating GET requests have conservative effects', () => {
  for (const id of [
    'POST /api/data-box-plus/messages/{id}/reply', 'POST /api/data-box-plus/messages/{id}/email',
    'POST /api/data-box-plus/messages/{id}/instruction', 'POST /api/data-box-plus/drafts/{id}/send',
    'POST /api/data-box-plus/daily-digest-resend', 'POST /api/forpsi/brain', 'POST /api/forpsi/send',
    'POST /api/rcs/messages',
    'POST /api/driver-reports', 'POST /api/feedback-cases/{id}/codex',
    'POST /api/receivables/vistos/payment-transfers/submit', 'POST /api/absence-requests'
  ]) assert.equal(byId.get(id)?.action, 'send', id);
  for (const id of [
    'POST /api/data-box-plus/digest-links/revoke', 'POST /api/forpsi/mail',
    'POST /api/rcs-sms-autopilot/{id}', 'POST /api/collection-routes/tablet-test-session'
  ]) assert.equal(byId.get(id)?.action, 'delete', id);
  assert.equal(byId.get('GET /api/ai/elevenlabs/signed-url').action, 'write');
  assert.equal(byId.get('GET /api/vehicles').action, 'read');
  assert.equal(byId.get('DELETE /api/data-box-plus/drafts/{id}').action, 'delete');
});

test('metadata preserves route parameters, upload encodings and application-owned authorization', () => {
  const attachment = byId.get('GET /api/data-box-plus/messages/{id}/attachments/{attachmentId}');
  assert.deepEqual(attachment.pathParams, ['id', 'attachmentId']);
  assert.equal(byId.get('POST /api/data-box-plus/drafts/{id}/attachments').bodyEncoding, 'multipart');
  assert.ok(byId.get('POST /api/data-box-plus/messages/{id}/instruction').bodyFields.includes('instruction'));
  assert.ok(byId.get('POST /api/data-box-plus/messages/bulk').bodyFields.includes('messageIds'));
  const jobs = byId.get('GET /api/jobs');
  assert.ok(jobs.queryParams.includes('company'));
  assert.ok(jobs.queryParams.includes('pageSize'));
  assert.ok(jobs.permissions.some(permission => permission.module === 'jobs' && permission.action === 'view'));
  assert.equal(jobs.permissionsMode, 'handler-enforced');
  assert.match(jobs.metadataNote, /effective finance/);
  assert.ok(byId.get('POST /api/forpsi/brain').commandValues.operation.includes('message_send'));
});

test('delegated handlers preserve their original denial of unauthenticated requests', async () => {
  for (const id of ['GET /api/vehicles', 'POST /api/users', 'DELETE /api/data-box-plus/drafts/{id}', 'GET /api/jobs']) {
    const operation = byId.get(id);
    const request = new Request(`https://smart-odpady.ai${operation.path.replace('{id}', 'catalog-denied-test')}`, {
      method: operation.method,
      headers: { origin: 'https://smart-odpady.ai', 'content-type': 'application/json' },
      ...(['GET', 'HEAD'].includes(operation.method) ? {} : { body: '{}' })
    });
    const response = await operation.handler({ request, env: {}, params: { id: 'catalog-denied-test' }, waitUntil() { throw new Error('Unauthenticated operation must not enqueue work.'); } });
    assert.equal(response.status, 401, id);
  }
});

test('CCS discovery includes every filter read by the delegated query builder', () => {
  const queried = new Set(), params = new URLSearchParams();
  const get = params.get.bind(params);
  params.get = name => { queried.add(name); return get(name); };
  ccsQuery(params, 'D000001');
  const operation = byId.get('GET /api/ccs');
  for (const name of queried) assert.ok(operation.queryParams.includes(name), `missing delegated CCS query: ${name}`);
  assert.ok(operation.queryParams.includes('view'));
  assert.ok(operation.queryParams.includes('id'));
});

test('customer directory discovery keeps the existing customer permission and read-only scope', async () => {
  for (const [id, queryParams] of [
    ['GET /api/customers/companies', ['id', 'page', 'pageSize']],
    ['GET /api/customers/contacts', ['companyId', 'id', 'page', 'pageSize']]
  ]) {
    const operation = byId.get(id);
    assert.ok(operation, id);
    assert.equal(operation.module, 'vistos');
    assert.equal(operation.action, 'read');
    assert.match(operation.summary, /Zákazníci/);
    assert.deepEqual(operation.permissions, [{ module: 'vistos', action: 'view' }]);
    assert.deepEqual(operation.queryParams, queryParams);
    assert.deepEqual(operation.bodyFields, []);
    assert.match(operation.metadataNote, /No global text search/);
    const response = await operation.handler({ request: new Request(`https://smart-odpady.ai${operation.path}`), env: {}, params: {} });
    assert.equal(response.status, 401, id);
  }
  assert.ok(!SMART_OPERATIONS.some(operation => operation.path.startsWith('/api/customers/') && operation.action !== 'read'));
});

test('communication and notification reviews expose exact write contracts and permissions', () => {
  const communication = byId.get('PATCH /api/communication/unmatched-replies/{id}');
  assert.equal(communication.action, 'write');
  assert.equal(communication.module, 'communication');
  assert.deepEqual(communication.pathParams, ['id']);
  assert.deepEqual(communication.bodyFields, ['assignedToUserId', 'expectedUpdatedAt', 'note', 'status']);
  assert.deepEqual(communication.permissions, [{ module: 'settings', action: 'view' }, { module: 'settings', action: 'manage' }]);
  assert.match(communication.metadataNote, /428.*409/);
  assert.match(communication.metadataNote, /atomic audit/);
  const notifications = byId.get('PATCH /api/notifications/{id}/review');
  assert.equal(notifications.action, 'write');
  assert.equal(notifications.module, 'notifications');
  assert.deepEqual(notifications.bodyFields, ['expectedRevision', 'note', 'reviewed']);
  assert.deepEqual(notifications.permissions, [{ module: 'reports', action: 'view' }, { module: 'reports', action: 'edit' }]);
  assert.match(notifications.metadataNote, /authenticated user's review/);
  assert.match(notifications.metadataNote, /does not send or retry/);
  for (const id of ['GET /api/communication/unmatched-replies', 'GET /api/communication/unmatched-replies/{id}', 'GET /api/notifications/{id}/review']) {
    assert.equal(byId.get(id).action, 'read', id);
    assert.deepEqual(byId.get(id).bodyFields, [], id);
    assert.equal(byId.get(id).permissions.length, 1, id);
    assert.equal(byId.get(id).permissions[0].action, 'view', id);
  }
  assert.deepEqual(byId.get('GET /api/communication/unmatched-replies').queryParams, ['limit', 'offset', 'status']);
  assert.deepEqual(byId.get('GET /api/notifications').queryParams, ['channel', 'dateFrom', 'dateTo', 'employeeId', 'managerId', 'page', 'pageSize', 'search', 'status', 'type']);
  // The summary intentionally clears list filters. Do not promise filters that
  // are ignored by its handler.
  assert.deepEqual(byId.get('GET /api/notifications/summary').queryParams, ['dateFrom', 'dateTo']);
});

test('new API methods make --check stale and unreviewed generic handlers fail closed', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'smart-catalog-'));
  try {
    await mkdir(resolve(root, 'functions/api'), { recursive: true });
    await mkdir(resolve(root, 'functions/_lib'), { recursive: true });
    const fixture = resolve(root, 'functions/api/example.js');
    await writeFile(fixture, 'export const onRequestGet = () => Response.json({ok:true});\n');
    await generateCatalog({ root });
    await generateCatalog({ root, check: true });
    const before = await readFile(resolve(root, 'functions/_lib/smart-connector-catalog.generated.js'), 'utf8');
    await writeFile(fixture, 'export const onRequestGet = () => Response.json({ok:true});\nexport const onRequestPost = () => Response.json({ok:true});\n');
    await assert.rejects(generateCatalog({ root, check: true }), /catalog is stale/);
    assert.equal(await readFile(resolve(root, 'functions/_lib/smart-connector-catalog.generated.js'), 'utf8'), before, '--check must never rewrite the catalog');
    await writeFile(fixture, 'export const onRequest = () => Response.json({ok:true});\n');
    await assert.rejects(buildCatalog(root), /Review HTTP methods/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
