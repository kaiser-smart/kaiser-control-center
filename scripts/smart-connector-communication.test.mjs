import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createSessionCookie } from '../functions/_lib/auth.js';
import { bindSmartConnectorActor } from '../functions/_lib/smart-connector-actor.js';
import { onRequestGet as list } from '../functions/api/communication/unmatched-replies/index.js';
import { onRequestGet as detail, onRequestPatch as patch } from '../functions/api/communication/unmatched-replies/[id].js';

const origin = 'https://smart-odpady.ai';
const initialRevision = '2026-01-01T10:00:00.000Z';

function fixture(t) {
  const core = new DatabaseSync(':memory:'), messages = new DatabaseSync(':memory:');
  t.after(() => { core.close(); messages.close(); });
  for (const migration of ['0001_create_users.sql', '0002_add_user_manager.sql']) {
    core.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
  }
  messages.exec(readFileSync(new URL('../migrations/modular/messages/0005_remaining_messages_schema.sql', import.meta.url), 'utf8'));
  messages.exec('PRAGMA foreign_keys = ON');
  const insertUser = core.prepare('INSERT INTO users (id,name,email,role,status,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)');
  insertUser.run('reviewer-test', 'Kontrolor TEST', 'reviewer@example.test', 'admin', 'active', 1, initialRevision, initialRevision);
  insertUser.run('assignee-test', 'Kolega TEST', 'assignee@example.test', 'readonly', 'active', 1, initialRevision, initialRevision);
  insertUser.run('inactive-test', 'Neaktivní TEST', 'inactive@example.test', 'readonly', 'disabled', 0, initialRevision, initialRevision);
  messages.prepare(`INSERT INTO communication_messages
    (id,channel,direction,status,body_preview,raw_payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run('message-test', 'email', 'inbound', 'unmatched_reply', 'Původní zpráva', '{"private":"provider-only"}', initialRevision, initialRevision);
  const insertReply = (id, status = 'manual_queue', receivedAt = initialRevision) => messages.prepare(`INSERT INTO communication_unmatched_replies
    (id,communication_message_id,channel,from_address,to_address,subject,body_preview,status,reason,raw_payload,received_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'message-test', 'email', 'test@example.test', 'inbox@example.test', 'Testovací předmět', 'Testovací náhled', status, 'Původní důvod', '{"private":"provider-only"}', receivedAt, initialRevision, initialRevision);
  insertReply('reply-test');
  const queries = [], hooks = {};
  function adapter(sqlite, domain) {
    function statement(sql, values = []) {
      const record = method => { queries.push({ domain, sql, method }); hooks.onQuery?.({ domain, sql, method }); };
      return {
        bind: (...args) => statement(sql, args),
        async first() { record('first'); return sqlite.prepare(sql).get(...values) || null; },
        async all() { record('all'); return { results: sqlite.prepare(sql).all(...values) }; },
        async run() { return this._run(); },
        _run() { record('run'); return { success: true, meta: sqlite.prepare(sql).run(...values) }; }
      };
    }
    return { prepare: sql => statement(sql), async batch(statements) {
      hooks.beforeBatch?.();
      sqlite.exec('BEGIN');
      try { const results = statements.map(item => item._run()); sqlite.exec('COMMIT'); return results; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    } };
  }
  const env = { DB_CORE: adapter(core, 'core'), DB_MESSAGES: adapter(messages, 'messages'), APP_ENV: 'production',
    AUTH_SESSION_SECRET: 'test-secret-never-used-outside-tests-12345' };
  const actor = { userId: 'reviewer-test', scopes: ['smart:read', 'smart:write'] };
  function request(method = 'GET', body, options = {}) {
    const headers = { Origin: origin, 'Content-Type': 'application/json', ...options.headers };
    for (const [key, value] of Object.entries(headers)) if (value === null) delete headers[key];
    const request = new Request(`${origin}/api/communication/unmatched-replies${options.query || ''}`, {
      method, headers, ...(method !== 'GET' ? { body: options.rawBody ?? JSON.stringify(body) } : {})
    });
    if (options.auth !== false) bindSmartConnectorActor(request, actor);
    return request;
  }
  async function call(handler, body, options = {}) {
    const req = request(handler === patch ? 'PATCH' : 'GET', body, options);
    const response = await handler({ request: req, env, params: { id: options.id ?? 'reply-test' } });
    return { status: response.status, data: await response.json() };
  }
  return { core, messages, env, actor, request, call, insertReply, queries, hooks,
    countEvents: () => messages.prepare('SELECT COUNT(*) AS n FROM communication_events').get().n };
}

test('communication list/detail read real messages data with bounded projections and strict pagination', async t => {
  const f = fixture(t);
  f.insertReply('reply-z'); f.insertReply('reply-reviewed', 'reviewed');
  f.messages.prepare('UPDATE communication_unmatched_replies SET subject=?,body_preview=?,from_address=? WHERE id=?')
    .run('s'.repeat(800), 'b'.repeat(4000), 'a'.repeat(500), 'reply-test');
  const first = await f.call(list, undefined, { query: '?limit=1' });
  assert.equal(first.status, 200); assert.equal(first.data.total, 2);
  assert.equal(first.data.items[0].id, 'reply-z'); assert.equal(first.data.nextOffset, 1);
  const next = await f.call(list, undefined, { query: '?limit=1&offset=1' });
  assert.equal(next.data.items[0].subject.length, 500);
  assert.equal(next.data.items[0].bodyPreview.length, 2000);
  assert.equal(next.data.items[0].fromAddress.length, 320);
  assert.equal(next.data.nextOffset, null);
  assert.equal((await f.call(list, undefined, { query: '?status=reviewed' })).data.total, 1);
  assert.equal((await f.call(list, undefined, { query: '?status=all' })).data.total, 3);
  assert.equal((await f.call(list, undefined, { query: '?offset=99' })).data.nextOffset, null);
  const read = await f.call(detail);
  assert.equal(read.status, 200); assert.equal(read.data.item.updatedAt, initialRevision);
  assert.equal(read.data.item.lastReview, null);
  assert.doesNotMatch(JSON.stringify(read.data), /raw_payload|provider-only|private/);
  assert.equal(f.countEvents(), 0);
  assert.equal(f.queries.some(q => q.domain === 'messages' && /^\s*(INSERT|UPDATE|CREATE|DELETE|ALTER)\b/i.test(q.sql)), false);
  for (const query of ['?limit=0', '?limit=101', '?offset=-1', '?offset=100001', '?limit=1.5', '?status=', '?status=unknown', '?status=all&status=reviewed', '?sort=id']) {
    assert.equal((await f.call(list, undefined, { query })).status, 400, query);
  }
});

test('communication assign, review, note and reopen persist with audit and keep original provider data', async t => {
  const f = fixture(t);
  const original = f.messages.prepare('SELECT * FROM communication_messages').get();
  const assigned = await f.call(patch, { expectedUpdatedAt: initialRevision, assignedToUserId: 'assignee-test' });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.data.item.assignedToName, 'Kolega TEST');
  assert.equal(assigned.data.item.lastReview.auditId, assigned.data.auditId);
  const reviewed = await f.call(patch, { expectedUpdatedAt: assigned.data.item.updatedAt, status: 'reviewed', note: 'Posouzeno kolegou.' });
  assert.equal(reviewed.status, 200); assert.equal(reviewed.data.item.status, 'reviewed');
  assert.equal(reviewed.data.item.lastReview.note, 'Posouzeno kolegou.');
  assert.equal(reviewed.data.item.lastReview.actorUserId, 'reviewer-test');
  const read = await f.call(detail);
  assert.deepEqual(read.data.item, reviewed.data.item);
  const reopened = await f.call(patch, { expectedUpdatedAt: read.data.item.updatedAt, status: 'manual_queue', assignedToUserId: null, note: 'Doplnit podklady.' });
  assert.equal(reopened.status, 200); assert.equal(reopened.data.item.assignedToUserId, null);
  assert.equal(reopened.data.item.assignedToName, '');
  assert.equal(reopened.data.item.reason, 'Původní důvod');
  assert.ok(reopened.data.item.updatedAt > reviewed.data.item.updatedAt);
  assert.equal(f.countEvents(), 3);
  assert.deepEqual(f.messages.prepare('SELECT * FROM communication_messages').get(), original);
  const stored = JSON.parse(f.messages.prepare('SELECT raw_payload FROM communication_events WHERE id=?').get(reviewed.data.auditId).raw_payload);
  assert.equal(stored.before.status, 'manual_queue'); assert.equal(stored.after.status, 'reviewed');
});

test('communication rejects unknown fields, invalid IDs, missing/stale revision and invalid review/assignee', async t => {
  const f = fixture(t);
  const cases = [
    [null, 400], [[], 400], [{ note: 'missing revision' }, 428],
    [{ expectedUpdatedAt: initialRevision, status: 'reviewed' }, 400],
    [{ expectedUpdatedAt: initialRevision, status: 'reviewed', note: '  ' }, 400],
    [{ expectedUpdatedAt: initialRevision, status: 'sent' }, 400],
    [{ expectedUpdatedAt: initialRevision, note: 'x'.repeat(2001) }, 400],
    [{ expectedUpdatedAt: initialRevision, note: '\0' }, 400],
    [{ expectedUpdatedAt: initialRevision, note: 123 }, 400],
    [{ expectedUpdatedAt: initialRevision, assignedToUserId: 'missing' }, 400],
    [{ expectedUpdatedAt: initialRevision, assignedToUserId: 'inactive-test' }, 400],
    [{ expectedUpdatedAt: initialRevision, assignedToUserId: '' }, 400],
    [{ expectedUpdatedAt: initialRevision, assignedToName: 'Forged' }, 400],
    [{ expectedUpdatedAt: initialRevision, rawPayload: {} }, 400],
    [{ expectedUpdatedAt: initialRevision, status: 'manual_queue' }, 400],
    [{ expectedUpdatedAt: '2025-01-01', note: 'stale' }, 409],
    [{ expectedUpdatedAt: false, note: 'bad' }, 400]
  ];
  for (const [body, expected] of cases) assert.equal((await f.call(patch, body)).status, expected, JSON.stringify(body));
  for (const id of ['', '../id', 'id/child', 'with space', 'x'.repeat(201), 'x%2Fy', 'x\0y']) {
    assert.equal((await f.call(detail, undefined, { id })).status, 400, id);
  }
  assert.equal((await f.call(detail, undefined, { id: 'missing' })).status, 404);
  assert.equal((await f.call(patch, { expectedUpdatedAt: initialRevision, note: 'test' }, { id: 'missing' })).status, 404);
  assert.equal(f.countEvents(), 0);
  assert.equal(f.messages.prepare('SELECT updated_at FROM communication_unmatched_replies').get().updated_at, initialRevision);
});

test('communication PATCH requires same origin and bounded JSON, including ordinary cookie sessions', async t => {
  const f = fixture(t), body = { expectedUpdatedAt: initialRevision, note: 'test' };
  for (const headers of [{ Origin: null }, { Origin: 'null' }, { Origin: 'https://other.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await f.call(patch, body, { headers })).status, 403);
  }
  for (const type of [null, 'text/plain', 'application/x-www-form-urlencoded', 'application/jsonish']) {
    assert.equal((await f.call(patch, body, { headers: { 'Content-Type': type } })).status, 415);
  }
  assert.equal((await f.call(patch, body, { rawBody: '{broken' })).status, 400);
  assert.equal((await f.call(patch, body, { rawBody: JSON.stringify({ ...body, note: 'x'.repeat(17000) }) })).status, 413);
  assert.equal((await f.call(patch, body, { headers: { 'Content-Length': '17000' } })).status, 413);
  const cookie = (await createSessionCookie(f.env, { id: f.actor.userId, role: 'admin' })).split(';')[0];
  assert.equal((await f.call(patch, body, { auth: false, headers: { Cookie: cookie, 'Content-Type': 'application/json; charset=utf-8' } })).status, 200);
  assert.equal(f.countEvents(), 1);
});

test('communication requires live explicit permissions and never falls back when the directory fails', async t => {
  const f = fixture(t), body = { expectedUpdatedAt: initialRevision, note: 'test' };
  assert.equal((await f.call(detail, undefined, { auth: false })).status, 401);
  f.core.prepare('UPDATE users SET role=? WHERE id=?').run('kancelar', f.actor.userId);
  assert.equal((await f.call(detail)).status, 200);
  assert.equal((await f.call(patch, body)).status, 403);
  f.core.prepare('UPDATE users SET permissions_json=? WHERE id=?').run(JSON.stringify([{ moduleId: 'settings', action: 'manage', allowed: true }]), f.actor.userId);
  assert.equal((await f.call(patch, body)).status, 200);
  f.core.prepare('UPDATE users SET permissions_json=? WHERE id=?').run(JSON.stringify([{ moduleId: 'settings', action: 'view', allowed: false }, { moduleId: 'settings', action: 'manage', allowed: true }]), f.actor.userId);
  assert.equal((await f.call(detail)).status, 403);
  assert.equal((await f.call(patch, body)).status, 403);
  f.core.prepare('UPDATE users SET active=0 WHERE id=?').run(f.actor.userId);
  assert.equal((await f.call(detail)).status, 401);
  f.env.AUTH_USERS_JSON = JSON.stringify([{ id: f.actor.userId, name: 'Fallback', role: 'admin', active: true }]);
  const cookie = (await createSessionCookie(f.env, { id: f.actor.userId, role: 'admin' })).split(';')[0];
  f.core.exec('DROP TABLE users');
  assert.equal((await f.call(detail)).status, 503);
  assert.equal((await f.call(patch, body, { auth: false, headers: { Cookie: cookie } })).status, 503);
});

test('communication rechecks live permissions immediately before mutation', async t => {
  const f = fixture(t);
  let directoryReads = 0;
  f.hooks.onQuery = ({ domain, sql }) => {
    if (domain === 'core' && /FROM users/.test(sql) && ++directoryReads === 2) {
      f.core.prepare('UPDATE users SET role=? WHERE id=?').run('readonly', f.actor.userId);
    }
  };
  const response = await f.call(patch, { expectedUpdatedAt: initialRevision, note: 'No longer allowed' });
  assert.equal(response.status, 403); assert.equal(f.countEvents(), 0);
  assert.equal(f.messages.prepare('SELECT updated_at FROM communication_unmatched_replies').get().updated_at, initialRevision);
});

test('communication optimistic concurrency produces one update/audit and rolls back an audit failure', async t => {
  const f = fixture(t), body = { expectedUpdatedAt: initialRevision, status: 'reviewed', note: 'review' };
  const both = await Promise.all([f.call(patch, body), f.call(patch, body)]);
  assert.deepEqual(both.map(x => x.status).sort(), [200, 409]);
  assert.equal(f.countEvents(), 1);
  const saved = (await f.call(detail)).data.item;
  f.messages.exec("CREATE TRIGGER fail_review_audit BEFORE INSERT ON communication_events BEGIN SELECT RAISE(ABORT, 'TEST audit unavailable'); END");
  const failed = await f.call(patch, { expectedUpdatedAt: saved.updatedAt, status: 'manual_queue', note: 'reopen' });
  assert.equal(failed.status, 500); assert.equal(f.countEvents(), 1);
  assert.deepEqual((await f.call(detail)).data.item, saved);
});

test('communication detail selects only matching committed review audit and safely projects note/actor', async t => {
  const f = fixture(t);
  const saved = await f.call(patch, { expectedUpdatedAt: initialRevision, note: 'Visible review' });
  const inject = (id, eventType, moduleKey, entityType, entityId, createdAt, payload) => f.messages.prepare(`INSERT INTO communication_events
    (id,event_type,module_key,entity_type,entity_id,raw_payload,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(id, eventType, moduleKey, entityType, entityId, JSON.stringify(payload), createdAt);
  inject('future', 'unmatched_reply_review_updated', 'communication', 'unmatched_reply', 'reply-test', '9999-12-31', { note: 'future', secret: 'private' });
  inject('wrong-event', 'provider_event', 'communication', 'unmatched_reply', 'reply-test', saved.data.item.updatedAt, { note: 'provider' });
  inject('wrong-module', 'unmatched_reply_review_updated', 'other', 'unmatched_reply', 'reply-test', saved.data.item.updatedAt, { note: 'other' });
  const read = await f.call(detail);
  assert.equal(read.data.item.lastReview.note, 'Visible review');
  assert.deepEqual(Object.keys(read.data.item.lastReview).sort(), ['actorName', 'actorUserId', 'auditId', 'createdAt', 'note']);
  f.messages.prepare('UPDATE communication_events SET raw_payload=? WHERE id=?').run('{broken', saved.data.auditId);
  const malformed = await f.call(detail);
  assert.equal(malformed.status, 200); assert.equal(malformed.data.item.lastReview.note, '');
  assert.doesNotMatch(JSON.stringify(malformed.data), /raw_payload|private|future|provider-only/);
});
