import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleSmartMcp, executeSmartTool, SMART_TOOLS } from '../functions/_lib/smart-connector-mcp.js';
import { SMART_OPERATIONS } from '../functions/_lib/smart-connector-catalog.generated.js';
import { SMART_CONNECTOR_SCHEMA, SMART_CONNECTOR_RESOURCE } from '../functions/_lib/smart-connector-oauth.js';
import { currentUser, createSessionCookie } from '../functions/_lib/auth.js';
import { bindSmartConnectorActor } from '../functions/_lib/smart-connector-actor.js';
import { ACTIONS, PERMISSION_MODULES } from '../src/permissions.js';
import { CCS_SCHEMA } from '../functions/_lib/ccs-store.js';

const origin = 'https://smart-odpady.ai';
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of ['0001_create_users.sql', '0002_add_user_manager.sql', '0003_create_theme_settings.sql']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
  }
  for (const sql of SMART_CONNECTOR_SCHEMA) sqlite.exec(sql);
  sqlite.prepare(`INSERT INTO users (id,name,email,role,status,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run('connector-test-user', 'Connector test', 'connector-test@example.test', 'admin', 'active', 1, '2026-01-01', '2026-01-01');
  function statement(sql, values = []) {
    return { bind: (...args) => statement(sql, args),
      async first() { return sqlite.prepare(sql).get(...values) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...values) }; },
      async run() { return { success: true, meta: sqlite.prepare(sql).run(...values) }; },
      _run() { return { success: true, meta: sqlite.prepare(sql).run(...values) }; } };
  }
  const db = { prepare: sql => statement(sql), async batch(statements) {
    sqlite.exec('BEGIN');
    try { const results = statements.map(item => item._run()); sqlite.exec('COMMIT'); return results; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } };
  const env = { DB_CORE: db, APP_ENV: 'production', AUTH_SESSION_SECRET: 'test-secret-never-used-in-production-12345' };
  const actor = { userId: 'connector-test-user', scopes: ['smart:read', 'smart:write', 'offline_access'], clientId: 'test-client', grantId: 'test-grant' };
  return { sqlite, env, actor, context: { env, waitUntil: promise => promise.catch(() => {}) } };
}
function rpc(method, params = {}, headers = {}) {
  return new Request(`${origin}/smart-mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
}
async function actualToken(f, scopes = 'smart:read smart:write offline_access') {
  const token = 'soa_' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('base64url');
  const timestamp = Math.floor(Date.now() / 1000);
  f.sqlite.prepare(`INSERT INTO smart_connector_grants
    (grant_id,user_id,client_id,scope,resource,created_at,expires_at,revoked_at) VALUES (?,?,?,?,?,?,?,NULL)`)
    .run(f.actor.grantId, f.actor.userId, f.actor.clientId, scopes, SMART_CONNECTOR_RESOURCE, timestamp, timestamp + 3600);
  f.sqlite.prepare(`INSERT INTO smart_connector_tokens (token_hash,kind,grant_id,created_at,expires_at) VALUES (?,'access',?,?,?)`).run(hash, f.actor.grantId, timestamp, timestamp + 1800);
  return token;
}

test('public MCP handshake/tool discovery are real; application calls require OAuth', async () => {
  const f = fixture();
  const initialized = await handleSmartMcp({ ...f.context, request: rpc('initialize', { protocolVersion: '2025-06-18' }) });
  const init = await initialized.json();
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'smart-odpady');
  assert.match(init.result.serverInfo.icons[0].src, /\/icons\/icon-192\.png$/);
  const list = await (await handleSmartMcp({ ...f.context, request: rpc('tools/list') })).json();
  assert.equal(list.result.tools.length, 7);
  for (const tool of list.result.tools) assert.equal(tool.securitySchemes[0].type, 'oauth2');
  const unauthorized = await handleSmartMcp({ ...f.context, request: rpc('tools/call', { name: 'smart_odpady_status' }) });
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('WWW-Authenticate'), /oauth-protected-resource\/smart-mcp/);
});

test('OAuth bearer -> real API handler -> persistent write and readback', async () => {
  const f = fixture(), token = await actualToken(f);
  const call = (name, args) => handleSmartMcp({ ...f.context, request: rpc('tools/call', { name, arguments: args }, { Authorization: `Bearer ${token}` }) });
  const write = await (await call('smart_odpady_write', { operationId: 'PATCH /api/theme-settings', requestId: 'test-write-001', body: { primaryColor: '#123456' } })).json();
  assert.equal(write.result.structuredContent.httpStatus, 200);
  assert.equal(write.result.structuredContent.data.settings.primaryColor, '#123456');
  const read = await (await call('smart_odpady_read', { operationId: 'GET /api/theme-settings' })).json();
  assert.equal(read.result.structuredContent.data.settings.primaryColor, '#123456');
  assert.equal(read.result.structuredContent.data.settings.updatedByUserId, f.actor.userId);
  const audit = f.sqlite.prepare('SELECT * FROM smart_connector_executions').get();
  assert.equal(audit.user_id, f.actor.userId);
  assert.equal(audit.state, 'completed');
  assert.equal(audit.http_status, 200);
  assert.equal(audit.fingerprint.length, 64);
  assert.equal(Object.keys(audit).includes('body'), false);
});

test('OAuth MCP persists communication and personal notification reviews with idempotent readback', async t => {
  const f = fixture();
  t.after(() => f.sqlite.close());
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Review operations must never contact a message provider.'); });
  f.env.DB_MESSAGES = f.env.DB_CORE;
  for (const migration of ['0001_messages_foundation.sql', '0003_notification_logs_legacy_compatibility.sql']) {
    f.sqlite.exec(readFileSync(new URL(`../migrations/modular/messages/${migration}`, import.meta.url), 'utf8'));
  }
  const timestamp = '2026-01-01T10:00:00.000Z';
  f.sqlite.prepare(`INSERT INTO communication_messages
    (id,channel,direction,subject,body_preview,raw_payload,created_at,updated_at)
    VALUES ('mcp-inbound','email','inbound','Synthetic review fixture','Synthetic body','{"providerSecret":"must-not-leak"}',?,?)`)
    .run(timestamp, timestamp);
  f.sqlite.prepare(`INSERT INTO communication_unmatched_replies
    (id,communication_message_id,channel,subject,body_preview,status,reason,raw_payload,received_at,created_at,updated_at)
    VALUES ('mcp-unmatched','mcp-inbound','email','Synthetic review fixture','Synthetic body','manual_queue','No matching token','{"providerSecret":"must-not-leak"}',?,?,?)`)
    .run(timestamp, timestamp, timestamp);
  f.sqlite.prepare(`INSERT INTO notification_logs
    (id,type,channel,recipient,status,subject,message_preview,provider,provider_message_id,attempts,created_at,updated_at)
    VALUES ('mcp-notification','test-fixture','email','fixture@example.test','sent','Synthetic delivery','Synthetic body','fixture','fixture-provider-id',1,?,?)`)
    .run(timestamp, timestamp);
  const originalMessage = f.sqlite.prepare('SELECT * FROM communication_messages').get();
  const originalDelivery = f.sqlite.prepare('SELECT * FROM notification_logs').get();
  const token = await actualToken(f);
  const call = async (name, args) => {
    const response = await handleSmartMcp({ ...f.context, request: rpc('tools/call', { name, arguments: args }, { Authorization: `Bearer ${token}` }) });
    assert.equal(response.status, 200);
    const result = (await response.json()).result;
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(result.structuredContent.httpStatus, 200, JSON.stringify(result));
    return result.structuredContent;
  };
  const before = await call('smart_odpady_read', { operationId: 'GET /api/communication/unmatched-replies/{id}', pathParams: { id: 'mcp-unmatched' } });
  assert.equal(before.data.item.updatedAt, timestamp);
  assert.equal(JSON.stringify(before).includes('providerSecret'), false);
  const communicationArgs = {
    operationId: 'PATCH /api/communication/unmatched-replies/{id}', pathParams: { id: 'mcp-unmatched' }, requestId: 'mcp-communication-review-001',
    body: { expectedUpdatedAt: before.data.item.updatedAt, assignedToUserId: f.actor.userId, status: 'reviewed', note: 'Reviewed synthetic reply.' }
  };
  const communicationWrite = await call('smart_odpady_write', communicationArgs);
  assert.equal(communicationWrite.data.item.status, 'reviewed');
  assert.equal(communicationWrite.data.item.assignedToUserId, f.actor.userId);
  const communicationReplay = await call('smart_odpady_write', communicationArgs);
  assert.equal(communicationReplay.replay, true);
  const communicationRead = await call('smart_odpady_read', { operationId: 'GET /api/communication/unmatched-replies/{id}', pathParams: { id: 'mcp-unmatched' } });
  assert.equal(communicationRead.data.item.lastReview.note, 'Reviewed synthetic reply.');
  assert.equal(communicationRead.data.item.lastReview.actorUserId, f.actor.userId);
  assert.equal(communicationRead.data.item.lastReview.auditId, communicationWrite.data.auditId);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM communication_events WHERE event_type='unmatched_reply_review_updated'").get().n, 1);

  const reviewArgs = { operationId: 'GET /api/notifications/{id}/review', pathParams: { id: 'mcp-notification' } };
  const notificationBefore = await call('smart_odpady_read', reviewArgs);
  assert.equal(notificationBefore.data.review.revision, 0);
  const notificationArgs = {
    operationId: 'PATCH /api/notifications/{id}/review', pathParams: reviewArgs.pathParams, requestId: 'mcp-notification-review-001',
    body: { expectedRevision: 0, reviewed: true, note: 'Checked synthetic delivery.' }
  };
  const notificationWrite = await call('smart_odpady_write', notificationArgs);
  assert.equal(notificationWrite.data.review.revision, 1);
  assert.equal(notificationWrite.data.review.userId, f.actor.userId);
  const notificationReplay = await call('smart_odpady_write', notificationArgs);
  assert.equal(notificationReplay.replay, true);
  const notificationRead = await call('smart_odpady_read', reviewArgs);
  assert.equal(notificationRead.data.review.reviewed, true);
  assert.equal(notificationRead.data.review.note, 'Checked synthetic delivery.');
  assert.equal(notificationRead.data.review.revision, 1);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM communication_messages').get(), originalMessage);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM notification_logs').get(), originalDelivery);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM smart_connector_executions WHERE state = ?').get('completed').n, 2);
});

test('active admin has full effective rights in status and the real identity API; other roles retain explicit grants', async () => {
  const f = fixture();
  const overrides = [{ moduleId: 'integrations', action: 'manage', allowed: true }];
  f.sqlite.prepare('UPDATE users SET permissions_json=? WHERE id=?').run(JSON.stringify(overrides), f.actor.userId);
  const status = (await executeSmartTool('smart_odpady_status', {}, f.actor, f.context)).structuredContent;
  assert.deepEqual(status.user.permissions, overrides, 'stored overrides are not the effective permissions');
  for (const moduleId of new Set([...PERMISSION_MODULES, ...SMART_OPERATIONS.map(operation => operation.module)])) {
    assert.deepEqual(status.effectivePermissions.find(item => item.moduleId === moduleId)?.actions, ACTIONS, moduleId);
  }
  const identity = (await executeSmartTool('smart_odpady_read', { operationId: 'GET /api/ai/user/me' }, f.actor, f.context)).structuredContent;
  assert.equal(identity.httpStatus, 200);
  for (const permission of identity.data.permissions) assert.deepEqual(permission.actions, ACTIONS, permission.moduleId);

  // The same live OAuth actor immediately sees a role downgrade. Management's
  // test-mode wildcard does not unlock finance, personal data or Vistos writes.
  f.sqlite.prepare('UPDATE users SET role=? WHERE id=?').run('management', f.actor.userId);
  const limited = (await executeSmartTool('smart_odpady_status', {}, f.actor, f.context)).structuredContent;
  assert.deepEqual(limited.effectivePermissions.find(item => item.moduleId === 'jobs').actions, ['view']);
  assert.deepEqual(limited.effectivePermissions.find(item => item.moduleId === 'integrations').actions, ['manage']);
  assert.equal(limited.effectivePermissions.find(item => item.moduleId === 'receivables').actions.includes('vistos_write'), false);
  f.sqlite.close();
});

test('idempotency handles simultaneous requests and conflicting reuse without duplicate writes', async () => {
  const f = fixture();
  const args = { operationId: 'PATCH /api/theme-settings', requestId: 'concurrent-write-1', body: { primaryColor: '#987654' } };
  const results = await Promise.all([1, 2].map(() => executeSmartTool('smart_odpady_write', args, f.actor, f.context)));
  assert.equal(results.filter(item => item.structuredContent.replay).length, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM smart_connector_executions').get().n, 1);
  await assert.rejects(() => executeSmartTool('smart_odpady_write', { ...args, body: { primaryColor: '#abcdef' } }, f.actor, f.context), /different operation/);
  const replay = await executeSmartTool('smart_odpady_write', args, f.actor, f.context);
  assert.equal(replay.structuredContent.replay, true);
  assert.equal(replay.structuredContent.readbackRequired, true);
});

test('live role changes, disabled users and failed directory are enforced by the original handler', async () => {
  const f = fixture();
  f.sqlite.prepare('UPDATE users SET role=? WHERE id=?').run('readonly', f.actor.userId);
  const denied = await executeSmartTool('smart_odpady_write', { operationId: 'PATCH /api/theme-settings', requestId: 'denied-write-001', body: { primaryColor: '#abcdef' } }, f.actor, f.context);
  assert.equal(denied.structuredContent.httpStatus, 403);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM theme_settings').get().n, 0);
  f.sqlite.prepare('UPDATE users SET active=0 WHERE id=?').run(f.actor.userId);
  await assert.rejects(() => executeSmartTool('smart_odpady_status', {}, f.actor, f.context), /aktivní/);
  f.sqlite.exec('DROP TABLE users');
  await assert.rejects(() => executeSmartTool('smart_odpady_status', {}, f.actor, f.context), /Adresář/);
});

test('provider failures with ambiguous side effects are persisted as uncertain and cannot be retried', async () => {
  const f = fixture();
  let providerCalls = 0;
  f.env.FORPSI_ADMIN_TOKEN = 'test-only-service-token-with-more-than-32-characters';
  f.env.FORPSI_CONNECTOR = { async fetch() { providerCalls++; throw new Error('Connection lost after provider commit'); } };
  const args = { operationId: 'POST /api/forpsi/mail', requestId: 'uncertain-draft-001', body: { operation: 'create_draft', payload: {} } };
  const tool = `smart_odpady_${SMART_OPERATIONS.find(operation => operation.id === args.operationId).action}`;
  const first = await executeSmartTool(tool, args, f.actor, f.context);
  assert.equal(first.structuredContent.httpStatus, 503);
  assert.equal(first.structuredContent.state, 'uncertain');
  assert.equal(first.structuredContent.readbackRequired, true);
  const second = await executeSmartTool(tool, args, f.actor, f.context);
  assert.equal(second.structuredContent.replay, true);
  assert.equal(second.structuredContent.state, 'uncertain');
  assert.equal(providerCalls, 1);
  assert.equal(f.sqlite.prepare('SELECT state FROM smart_connector_executions').get().state, 'uncertain');
});

test('user headers cannot forge the trusted Request identity; cloned Requests do not inherit it', async () => {
  const f = fixture();
  const request = new Request(`${origin}/api/me`, { headers: { 'x-user-id': f.actor.userId, 'x-soai-user-id': 'radim-oplustil' } });
  assert.equal(await currentUser(f.env, request), null);
  bindSmartConnectorActor(request, f.actor);
  assert.equal((await currentUser(f.env, request)).id, f.actor.userId);
  assert.equal(await currentUser(f.env, request.clone()), null);
  assert.throws(() => bindSmartConnectorActor(request, { ...f.actor, userId: 'radim-oplustil' }), /already bound/);
  const cookie = await createSessionCookie(f.env, { id: f.actor.userId, role: 'admin' });
  assert.equal((await currentUser(f.env, new Request(`${origin}/api/me`, { headers: { Cookie: cookie.split(';')[0] } }))).id, f.actor.userId);
});

test('read-only OAuth scopes, revoked grants and disabled accounts fail through the real transport', async () => {
  const f = fixture(), token = await actualToken(f, 'smart:read');
  const call = args => handleSmartMcp({ ...f.context, request: rpc('tools/call', args, { Authorization: `Bearer ${token}` }) });
  const write = await call({ name: 'smart_odpady_write', arguments: { operationId: 'PATCH /api/theme-settings', requestId: 'scope-denied-1', body: {} } });
  assert.equal(write.status, 403);
  assert.match(write.headers.get('WWW-Authenticate'), /insufficient_scope/);
  const status = await (await call({ name: 'smart_odpady_status' })).json();
  assert.equal(status.result.structuredContent.user.id, f.actor.userId);
  f.sqlite.prepare('UPDATE smart_connector_grants SET revoked_at=1').run();
  assert.equal((await call({ name: 'smart_odpady_status' })).status, 401);
});

test('operation discovery paginates exact routes and retains classified side effects', async () => {
  const f = fixture();
  const first = (await executeSmartTool('smart_odpady_list_operations', { limit: 5 }, f.actor, f.context)).structuredContent;
  const second = (await executeSmartTool('smart_odpady_list_operations', { limit: 5, cursor: first.nextCursor }, f.actor, f.context)).structuredContent;
  assert.equal(first.total, SMART_OPERATIONS.length);
  assert.equal(first.operations.length, 5);
  assert.equal(second.operations.length, 5);
  assert.equal(new Set([...first.operations, ...second.operations].map(item => item.id)).size, 10);
  const detail = (await executeSmartTool('smart_odpady_get_operation', { operationId: 'PATCH /api/theme-settings' }, f.actor, f.context)).structuredContent.operation;
  assert.equal(detail.method, 'PATCH');
  assert.equal(detail.action, 'write');
  assert.equal('handler' in detail, false);
  await assert.rejects(() => executeSmartTool('smart_odpady_read', { operationId: 'PATCH /api/theme-settings' }, f.actor, f.context), /smart_odpady_write/);
  const send = SMART_OPERATIONS.find(item => item.action === 'send');
  await assert.rejects(() => executeSmartTool('smart_odpady_write', { operationId: send.id, requestId: 'wrong-tool-1' }, f.actor, f.context), /smart_odpady_send/);
});

test('MCP forwards delegated CCS filters to real SQL and retains account isolation and pagination', async () => {
  const f = fixture();
  f.env.DB_ARCHIVE = f.env.DB_CORE;
  f.env.CCS_ACCOUNT_ID = 'D000001';
  for (const sql of CCS_SCHEMA) f.sqlite.exec(sql);
  f.sqlite.prepare('INSERT INTO ccs_exports VALUES (?,?,?,?,?,?,?,?)').run('filter-test', 'D000001', 'fixture', '2026-10-01', 4, '{}', '2026-10-01', '2026-10-31');
  const payload = JSON.stringify({ time: { local: '2026-10-15 12:00', timezoneVerified: false }, netMinor: 100, vatMinor: 21 });
  const insert = f.sqlite.prepare(`INSERT INTO ccs_observations (id,account,export_hash,source_row,day,card,plate,product,driver_id,currency,gross_minor,payload_json,state,reason,updated_at)
    VALUES (?,?,'filter-test',?,'2026-10-15','1234567890123456789',?,'NAFTA','test-driver','CZK',121,?,'accepted','fixture','2026-10-15')`);
  insert.run('match-1', 'D000001', 1, 'TEST123', payload);
  insert.run('match-2', 'D000001', 2, 'TEST123', payload);
  insert.run('other-plate', 'D000001', 3, 'OTHER99', payload);
  insert.run('other-account', 'D000002', 4, 'TEST123', payload);
  const query = { view: 'report', from: '2026-10-01', to: '2026-10-31', plate: 'TEST123', product: 'NAFTA', driver: 'test-driver', card: '6789', state: 'accepted', offset: 1 };
  const report = (await executeSmartTool('smart_odpady_read', { operationId: 'GET /api/ccs', query }, f.actor, f.context)).structuredContent;
  assert.equal(report.httpStatus, 200);
  assert.equal(report.data.total, 2);
  assert.deepEqual(report.data.rows.map(row => row.id), ['match-2']);
  assert.equal(report.data.totals[0].grossMinor, 242);
  const empty = (await executeSmartTool('smart_odpady_read', { operationId: 'GET /api/ccs', query: { ...query, from: '2026-10-16' } }, f.actor, f.context)).structuredContent;
  assert.equal(empty.httpStatus, 200);
  assert.equal(empty.data.total, 0);
  f.sqlite.close();
});

test('invalid methods, origins, RPC, operation IDs and path injection cannot call an application handler', async () => {
  const f = fixture();
  assert.equal((await handleSmartMcp({ ...f.context, request: rpc('initialize', {}, { Origin: 'https://evil.example' }) })).status, 403);
  assert.equal((await handleSmartMcp({ ...f.context, request: new Request(`${origin}/smart-mcp`) })).status, 405);
  assert.equal((await handleSmartMcp({ ...f.context, request: rpc('initialize', {}, { 'MCP-Protocol-Version': 'invalid' }) })).status, 400);
  await assert.rejects(() => executeSmartTool('smart_odpady_read', { operationId: 'GET https://evil.example/' }, f.actor, f.context), /Unknown operation/);
  const dynamic = SMART_OPERATIONS.find(item => item.action === 'read' && item.path.includes('{id}'));
  for (const value of ['../users', '%2e%2e', 'foo/bar', 'foo?bar', 'foo#bar', '..', '']) {
    await assert.rejects(() => executeSmartTool('smart_odpady_read', { operationId: dynamic.id, pathParams: { id: value } }, f.actor, f.context), /path parameter/);
  }
  await assert.rejects(() => executeSmartTool('smart_odpady_write', { operationId: 'PATCH /api/theme-settings', requestId: 'request-123', headers: { Cookie: 'forged' } }, f.actor, f.context), /Unsupported argument/);
  await assert.rejects(() => executeSmartTool('smart_odpady_write', { operationId: 'PATCH /api/theme-settings', requestId: 'request-123', body: {}, form: { value: 'bad' } }, f.actor, f.context), /either JSON/);
});

test('mutation tool annotations and descriptions expose write/delete/send effects', () => {
  for (const tool of SMART_TOOLS.filter(item => !item.annotations.readOnlyHint)) {
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
    assert.ok(tool.inputSchema.required.includes('requestId'));
    assert.ok(tool.securitySchemes[0].scopes.includes('smart:write'));
  }
  assert.match(SMART_TOOLS.find(item => item.name === 'smart_odpady_send').description, /Explicit authorization/);
});
