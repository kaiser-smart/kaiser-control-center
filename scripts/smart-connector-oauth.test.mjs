import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createSessionCookie } from '../functions/_lib/auth.js';
import {
  SMART_CONNECTOR_ISSUER, SMART_CONNECTOR_RESOURCE, handleSmartRegister,
  handleSmartAuthorize, handleSmartToken, handleSmartRevoke, authenticateSmartConnectorRequest,
  smartAuthorizationMetadata, smartProtectedResourceMetadata, isSmartConnectorRedirect,
  handleSmartAuthorizationMetadata, handleSmartProtectedResourceMetadata
} from '../functions/_lib/smart-connector-oauth.js';

const origin = 'https://smart-odpady.ai';
const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
const verifier = 'synthetic-PKCE-verifier-with-forty-three-or-more-chars_1234';
const challenge = createHash('sha256').update(verifier).digest('base64url');
const allScopes = 'smart:read smart:write offline_access';
let ipNumber = 0;

function d1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, role TEXT,
    status TEXT, active INTEGER, department TEXT, position TEXT, manager_id TEXT, manager_name TEXT,
    permissions_json TEXT, modules_json TEXT, allowed_modules_json TEXT, denied_modules_json TEXT,
    created_at TEXT, updated_at TEXT, last_login_at TEXT)`);
  const adapter = {
    prepare(sql) {
      const statement = {
        sql, values: [],
        bind(...values) { return { ...statement, values }; },
        async first() { return sqlite.prepare(this.sql).get(...this.values) || null; },
        async all() { return { results: sqlite.prepare(this.sql).all(...this.values) }; },
        async run() {
          const result = sqlite.prepare(this.sql).run(...this.values);
          return { success: true, meta: { changes: Number(result.changes) } };
        }
      };
      return statement;
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(statement => {
          const result = sqlite.prepare(statement.sql).run(...statement.values);
          return { success: true, meta: { changes: Number(result.changes) } };
        });
        sqlite.exec('COMMIT');
        return results;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    }
  };
  return { sqlite, adapter };
}
async function setup(t) {
  const { sqlite, adapter } = d1();
  t.after(() => sqlite.close());
  const user = { id: 'smart-connector-test-owner', name: 'Test Owner', email: 'owner@example.test', role: 'admin', status: 'active', active: true };
  const env = { DB_CORE: adapter, APP_ENV: 'production', AUTH_SESSION_SECRET: 'synthetic-test-secret-for-sessions-only', AUTH_USERS_JSON: JSON.stringify([user]) };
  const cookie = (await createSessionCookie(env, user)).split(';')[0];
  const ip = `192.0.2.${++ipNumber}`;
  return { env, user, sqlite, cookie, ip };
}
function req(path, data, headers = {}, method = 'POST') {
  const isJson = path === 'register';
  return new Request(`${SMART_CONNECTOR_ISSUER}/${path}`, {
    method,
    headers: { 'content-type': isJson ? 'application/json' : 'application/x-www-form-urlencoded', ...headers },
    ...(method === 'GET' ? {} : { body: isJson ? JSON.stringify(data) : new URLSearchParams(data).toString() })
  });
}
async function register(ctx, override = {}) {
  const response = await handleSmartRegister(req('register', { redirect_uris: [callback], client_name: 'ChatGPT', ...override }, { 'CF-Connecting-IP': ctx.ip }), ctx.env);
  const data = await response.json();
  assert.equal(response.status, 201, JSON.stringify(data));
  return data.client_id;
}
function authorizationUrl(clientId, override = {}) {
  const url = new URL(`${SMART_CONNECTOR_ISSUER}/authorize`);
  url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: callback,
    code_challenge_method: 'S256', code_challenge: challenge, scope: allScopes,
    resource: SMART_CONNECTOR_RESOURCE, state: 'test-state', ...override });
  return url.href;
}
async function consent(ctx, clientId, override = {}) {
  const response = await handleSmartAuthorize(new Request(authorizationUrl(clientId, override), { headers: { cookie: ctx.cookie } }), ctx.env);
  assert.equal(response.status, 200);
  const html = await response.text();
  const handle = /name="handle" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1];
  assert.ok(handle, html);
  const browserCookie = response.headers.get('set-cookie').split(';')[0];
  return { handle, browserCookie, html, headers: response.headers };
}
async function approve(ctx, pending, decision = 'approve') {
  return handleSmartAuthorize(req('authorize', { handle: pending.handle, decision }, {
    origin, cookie: `${ctx.cookie}; ${pending.browserCookie}`
  }), ctx.env);
}
async function code(ctx, clientId, override = {}) {
  const response = await approve(ctx, await consent(ctx, clientId, override));
  assert.equal(response.status, 302);
  const target = new URL(response.headers.get('location'));
  assert.equal(target.searchParams.get('iss'), SMART_CONNECTOR_ISSUER);
  assert.equal(target.searchParams.get('state'), 'test-state');
  return target.searchParams.get('code');
}
function exchange(ctx, clientId, authorizationCode, override = {}) {
  return handleSmartToken(req('token', { grant_type: 'authorization_code', client_id: clientId,
    code: authorizationCode, code_verifier: verifier, redirect_uri: callback, resource: SMART_CONNECTOR_RESOURCE, ...override }), ctx.env);
}
function refresh(ctx, clientId, token, override = {}) {
  return handleSmartToken(req('token', { grant_type: 'refresh_token', client_id: clientId,
    refresh_token: token, resource: SMART_CONNECTOR_RESOURCE, ...override }), ctx.env);
}
function authenticate(ctx, token) {
  return authenticateSmartConnectorRequest(ctx.env, new Request(SMART_CONNECTOR_RESOURCE, { headers: { authorization: `Bearer ${token}` } }));
}
async function grant(ctx, scope = allScopes) {
  const clientId = await register(ctx);
  const response = await exchange(ctx, clientId, await code(ctx, clientId, { scope }));
  const tokens = await response.json();
  assert.equal(response.status, 200, JSON.stringify(tokens));
  return { clientId, ...tokens };
}

test('namespaced metadata advertises exact resource, public PKCE, issuer response and DCR', () => {
  const metadata = smartAuthorizationMetadata();
  assert.equal(metadata.issuer, SMART_CONNECTOR_ISSUER);
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(metadata.registration_endpoint, `${SMART_CONNECTOR_ISSUER}/register`);
  assert.equal(smartProtectedResourceMetadata().resource, SMART_CONNECTOR_RESOURCE);
  assert.deepEqual(smartProtectedResourceMetadata().authorization_servers, [SMART_CONNECTOR_ISSUER]);
});

test('DCR accepts official ChatGPT callback patterns and rejects arbitrary redirects', async t => {
  const ctx = await setup(t);
  for (const uri of ['https://evil.test/callback', `${callback}?attacker=1`, `${callback}#frag`,
    'https://chatgpt.com.evil.test/connector/oauth/xyz', 'https://chatgpt.com@evil.test/connector/oauth/xyz',
    'http://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/../evil']) {
    assert.equal(isSmartConnectorRedirect(uri), false);
    const response = await handleSmartRegister(req('register', { redirect_uris: [uri] }, { 'CF-Connecting-IP': ctx.ip }), ctx.env);
    assert.equal(response.status, 400);
  }
  assert.equal(isSmartConnectorRedirect('https://chatgpt.com/connector/oauth/callback_123-abc'), true);
  const clientId = await register(ctx);
  assert.match(clientId, /^smart_[A-Za-z0-9_-]{43}$/);
  const response = await handleSmartRegister(req('register', { redirect_uris: [callback], token_endpoint_auth_method: 'client_secret_post' }, { 'CF-Connecting-IP': ctx.ip }), ctx.env);
  assert.equal(response.status, 400);
});

test('portal DCR keeps dashboard and user callbacks bound to the registered URI', async t => {
  const ctx = await setup(t);
  const dashboard = 'https://dash.cloudflare.com/3b25838c1e15dbfe5f3ac0c273826576/one/access-controls/ai-controls/mcp-server/oauth-callback/smart-odpady-api';
  const portal = 'https://mcp-portal.smart-odpady.ai/servers-callback';
  for (const uri of [portal + '/', portal + '?next=other', dashboard.replace('smart-odpady-api', 'other-server'),
    dashboard.replace('3b25838c1e15dbfe5f3ac0c273826576', '0'.repeat(32))]) {
    const registration = await handleSmartRegister(req('register', { redirect_uris: [uri] }), ctx.env);
    assert.equal(registration.status, 400);
  }
  for (const uri of [dashboard, portal]) {
    const clientId = await register(ctx, { client_name: 'Kaiser MCP Portal', redirect_uris: [uri] });
    const unregistered = await handleSmartAuthorize(new Request(authorizationUrl(clientId, {
      redirect_uri: uri === dashboard ? portal : dashboard
    }), { headers: { cookie: ctx.cookie } }), ctx.env);
    assert.equal(unregistered.status, 400);
    const pending = await consent(ctx, clientId, { redirect_uri: uri });
    assert.ok(pending.headers.get('content-security-policy').includes(`form-action 'self' ${uri};`));
    const approved = await approve(ctx, pending);
    assert.equal(approved.status, 302);
    const target = new URL(approved.headers.get('location'));
    assert.equal(target.origin + target.pathname, uri);
    assert.equal(target.searchParams.get('state'), 'test-state');
    const result = await exchange(ctx, clientId, target.searchParams.get('code'), { redirect_uri: uri });
    assert.equal(result.status, 200);
    const tokens = await result.json();
    assert.equal((await authenticate(ctx, tokens.access_token)).userId, ctx.user.id);
  }
});

test('authorization requires a real app session and an exact resource/redirect/PKCE/scope', async t => {
  const ctx = await setup(t);
  const clientId = await register(ctx);
  const anonymous = await handleSmartAuthorize(new Request(authorizationUrl(clientId)), ctx.env);
  assert.equal(anonymous.status, 200);
  assert.match(await anonymous.text(), /Přihlásit se/);
  assert.equal(ctx.sqlite.prepare('SELECT COUNT(*) AS n FROM smart_connector_consents').get().n, 0);
  for (const override of [{ resource: 'https://other.example/mcp' }, { redirect_uri: 'https://chatgpt.com/connector/oauth/unregistered' },
    { code_challenge_method: 'plain' }, { code_challenge: 'short' }, { scope: 'smart:read admin' },
    { scope: 'smart:read smart:read admin' }, { scope: 'smart:write offline_access smart:write' }]) {
    const response = await handleSmartAuthorize(new Request(authorizationUrl(clientId, override), { headers: { cookie: ctx.cookie } }), ctx.env);
    assert.equal(response.status, 400, JSON.stringify(override));
    assert.equal(response.headers.get('location'), null);
  }
});

test('consent is single-use, session-bound, browser-bound and rejects cross-origin POST', async t => {
  const ctx = await setup(t);
  const clientId = await register(ctx);
  const pending = await consent(ctx, clientId);
  const request = (headers = {}) => req('authorize', { handle: pending.handle, decision: 'approve' }, { origin,
    cookie: `${ctx.cookie}; ${pending.browserCookie}`, ...headers });
  for (const headers of [{ origin: 'null' }, { origin: 'https://evil.test' }, { origin: 'https://chatgpt.com' },
    { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await handleSmartAuthorize(request(headers), ctx.env)).status, 403);
    assert.equal(ctx.sqlite.prepare('SELECT COUNT(*) AS n FROM smart_connector_codes').get().n, 0);
    assert.equal(ctx.sqlite.prepare('SELECT COUNT(*) AS n FROM smart_connector_grants').get().n, 0);
    assert.equal(ctx.sqlite.prepare('SELECT used_at FROM smart_connector_consents').get().used_at, null);
  }
  assert.equal((await handleSmartAuthorize(request({ cookie: ctx.cookie }), ctx.env)).status, 403);
  assert.equal((await handleSmartAuthorize(request({ cookie: pending.browserCookie }), ctx.env)).status, 401);
  const otherUser = { ...ctx.user, id: 'other-smart-test-owner', email: 'other@example.test' };
  ctx.env.AUTH_USERS_JSON = JSON.stringify([ctx.user, otherUser]);
  const otherCookie = (await createSessionCookie(ctx.env, otherUser)).split(';')[0];
  assert.equal((await handleSmartAuthorize(request({ cookie: `${otherCookie}; ${pending.browserCookie}` }), ctx.env)).status, 403);
  assert.equal((await handleSmartAuthorize(request(), ctx.env)).status, 302);
  assert.equal((await handleSmartAuthorize(request(), ctx.env)).status, 403);
});

test('consent HTML preserves same-origin form Origin while OAuth JSON, redirects and tokens use no-referrer', async t => {
  const ctx = await setup(t);
  const clientId = await register(ctx);
  const anonymous = await handleSmartAuthorize(new Request(authorizationUrl(clientId)), ctx.env);
  assert.equal(anonymous.headers.get('referrer-policy'), 'same-origin');
  const pending = await consent(ctx, clientId);
  assert.equal(pending.headers.get('referrer-policy'), 'same-origin');
  const formAction = pending.headers.get('content-security-policy').split(';')
    .map(directive => directive.trim()).filter(directive => directive.startsWith('form-action '));
  assert.deepEqual(formAction, ["form-action 'self' https://chatgpt.com"],
    'Allow only the app and exact ChatGPT HTTPS origin, including the OAuth redirect');
  const approved = await approve(ctx, pending);
  assert.equal(approved.status, 302);
  assert.equal(approved.headers.get('referrer-policy'), 'no-referrer');
  const authorizationCode = new URL(approved.headers.get('location')).searchParams.get('code');
  const tokens = await exchange(ctx, clientId, authorizationCode);
  assert.equal(tokens.status, 200);
  assert.equal(tokens.headers.get('referrer-policy'), 'no-referrer');
  const metadataRequest = new Request(`${origin}/.well-known/oauth-authorization-server/smart-oauth`);
  assert.equal((await handleSmartAuthorizationMetadata(metadataRequest)).headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await handleSmartProtectedResourceMetadata(metadataRequest)).headers.get('referrer-policy'), 'no-referrer');
  const denied = await approve(ctx, await consent(ctx, clientId), 'deny');
  assert.equal(denied.headers.get('referrer-policy'), 'no-referrer');
});

test('denial includes exact issuer and state and creates no authorization code', async t => {
  const ctx = await setup(t);
  const clientId = await register(ctx);
  const response = await approve(ctx, await consent(ctx, clientId), 'deny');
  const target = new URL(response.headers.get('location'));
  assert.equal(target.searchParams.get('iss'), SMART_CONNECTOR_ISSUER);
  assert.equal(target.searchParams.get('error'), 'access_denied');
  assert.equal(target.searchParams.get('state'), 'test-state');
  assert.equal(ctx.sqlite.prepare('SELECT COUNT(*) AS n FROM smart_connector_codes').get().n, 0);
});

test('authorization code is bound to client, redirect, resource and PKCE without consuming on mismatch', async t => {
  const ctx = await setup(t);
  const clientId = await register(ctx);
  const otherClient = await register(ctx);
  const authorizationCode = await code(ctx, clientId);
  for (const override of [{ client_id: otherClient }, { redirect_uri: 'https://chatgpt.com/connector/oauth/other' },
    { code_verifier: 'x'.repeat(43) }, { resource: 'https://other.test/mcp' }]) {
    assert.equal((await exchange(ctx, clientId, authorizationCode, override)).status, 400);
  }
  assert.equal((await exchange(ctx, clientId, authorizationCode)).status, 200);
});

test('live bearer authenticates current app user and DB stores only token hashes', async t => {
  const ctx = await setup(t);
  const tokens = await grant(ctx);
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.scope, allScopes);
  const actor = await authenticate(ctx, tokens.access_token);
  assert.equal(actor.userId, ctx.user.id);
  assert.equal(actor.clientId, tokens.clientId);
  assert.deepEqual(actor.scopes, allScopes.split(' '));
  const serialized = JSON.stringify(ctx.sqlite.prepare('SELECT * FROM smart_connector_tokens').all());
  assert.equal(serialized.includes(tokens.access_token), false);
  assert.equal(serialized.includes(tokens.refresh_token), false);
  assert.equal(await authenticate(ctx, tokens.refresh_token), null);
  assert.equal(await authenticate(ctx, 'soa_' + 'x'.repeat(43)), null);
  assert.equal(await authenticateSmartConnectorRequest(ctx.env, new Request('https://other.test/smart-mcp', {
    headers: { authorization: `Bearer ${tokens.access_token}` }
  })), null);
});

test('without offline consent access works and no refresh token is issued', async t => {
  const ctx = await setup(t);
  const tokens = await grant(ctx, 'smart:read');
  assert.equal(tokens.refresh_token, undefined);
  assert.deepEqual((await authenticate(ctx, tokens.access_token)).scopes, ['smart:read']);
});

test('native ChatGPT repeated base/default/tool scopes normalize through consent, code exchange and refresh', async t => {
  const ctx = await setup(t);
  const tokens = await grant(ctx, `${allScopes} ${allScopes} smart:read`);
  assert.equal(tokens.scope, allScopes);
  assert.deepEqual((await authenticate(ctx, tokens.access_token)).scopes, allScopes.split(' '));
  assert.equal(ctx.sqlite.prepare('SELECT scope FROM smart_connector_consents').get().scope, allScopes);
  assert.equal(ctx.sqlite.prepare('SELECT scope FROM smart_connector_grants').get().scope, allScopes);
  const response = await refresh(ctx, tokens.clientId, tokens.refresh_token, {
    scope: `${allScopes} ${allScopes}`
  });
  assert.equal(response.status, 200);
  const renewed = await response.json();
  assert.equal(renewed.scope, allScopes);
  assert.deepEqual((await authenticate(ctx, renewed.access_token)).scopes, allScopes.split(' '));
});

test('scope deduplication never broadens read access or accepts unknown scopes during refresh', async t => {
  const ctx = await setup(t);
  const readOnly = await grant(ctx, 'smart:read smart:read');
  assert.equal(readOnly.scope, 'smart:read');
  assert.equal(readOnly.refresh_token, undefined);
  assert.deepEqual((await authenticate(ctx, readOnly.access_token)).scopes, ['smart:read']);
  const tokens = await grant(ctx, 'smart:read offline_access smart:read offline_access');
  for (const scope of [
    'smart:read offline_access smart:write smart:write',
    'smart:read offline_access smart:read admin',
    'offline_access offline_access'
  ]) {
    const response = await refresh(ctx, tokens.clientId, tokens.refresh_token, { scope });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_scope' });
  }
  const response = await refresh(ctx, tokens.clientId, tokens.refresh_token, {
    scope: 'smart:read offline_access smart:read'
  });
  assert.equal(response.status, 200, 'Rejected scope changes must not consume the valid refresh token');
  assert.equal((await response.json()).scope, 'smart:read offline_access');
});

test('refresh rotates and replay revokes the whole token family', async t => {
  const ctx = await setup(t);
  const first = await grant(ctx);
  const response = await refresh(ctx, first.clientId, first.refresh_token);
  assert.equal(response.status, 200);
  const second = await response.json();
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.ok(await authenticate(ctx, second.access_token));
  assert.equal((await refresh(ctx, first.clientId, first.refresh_token)).status, 400);
  assert.equal(await authenticate(ctx, first.access_token), null);
  assert.equal(await authenticate(ctx, second.access_token), null);
  assert.equal((await refresh(ctx, first.clientId, second.refresh_token)).status, 400);
});

test('code replay revokes issued tokens and concurrent refresh cannot issue two successors', async t => {
  const ctx = await setup(t);
  const clientId = await register(ctx);
  const authorizationCode = await code(ctx, clientId);
  const first = await (await exchange(ctx, clientId, authorizationCode)).json();
  assert.equal((await exchange(ctx, clientId, authorizationCode)).status, 400);
  assert.equal(await authenticate(ctx, first.access_token), null);
  const active = await grant(ctx);
  const attempts = await Promise.all([refresh(ctx, active.clientId, active.refresh_token), refresh(ctx, active.clientId, active.refresh_token)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 400]);
  const successful = await attempts.find(response => response.status === 200).json();
  assert.equal(await authenticate(ctx, successful.access_token), null, 'Replay/race must revoke family');
});

test('revocation is client-bound and disables access plus refresh', async t => {
  const ctx = await setup(t);
  const tokens = await grant(ctx);
  const otherClient = await register(ctx);
  assert.equal((await handleSmartRevoke(req('revoke', { client_id: otherClient, token: tokens.access_token }), ctx.env)).status, 200);
  assert.ok(await authenticate(ctx, tokens.access_token));
  assert.equal((await handleSmartRevoke(req('revoke', { client_id: tokens.clientId, token: tokens.refresh_token }), ctx.env)).status, 200);
  assert.equal(await authenticate(ctx, tokens.access_token), null);
  assert.equal((await refresh(ctx, tokens.clientId, tokens.refresh_token)).status, 400);
});

test('disabled users and unavailable authoritative user directory fail closed', async t => {
  const ctx = await setup(t);
  const tokens = await grant(ctx);
  ctx.env.AUTH_USERS_JSON = JSON.stringify([{ ...ctx.user, active: false, status: 'disabled' }]);
  assert.equal(await authenticate(ctx, tokens.access_token), null);
  assert.equal((await refresh(ctx, tokens.clientId, tokens.refresh_token)).status, 400);
  ctx.env.AUTH_USERS_JSON = JSON.stringify([ctx.user]);
  ctx.sqlite.exec('DROP TABLE users');
  await assert.rejects(() => authenticate(ctx, tokens.access_token));
  const response = await refresh(ctx, tokens.clientId, tokens.refresh_token);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'temporarily_unavailable' });
});

test('expired access, refresh grants and consent cannot be used', async t => {
  const ctx = await setup(t);
  const tokens = await grant(ctx);
  ctx.sqlite.exec("UPDATE smart_connector_tokens SET expires_at=1 WHERE kind='access'");
  assert.equal(await authenticate(ctx, tokens.access_token), null);
  assert.equal((await refresh(ctx, tokens.clientId, tokens.refresh_token)).status, 200);
  ctx.sqlite.exec('UPDATE smart_connector_grants SET expires_at=1');
  const pending = await consent(ctx, tokens.clientId);
  ctx.sqlite.exec('UPDATE smart_connector_consents SET expires_at=1');
  assert.equal((await approve(ctx, pending)).status, 403);
});

test('untrusted client names are escaped and responses do not leak backend failure details', async t => {
  const ctx = await setup(t);
  const clientId = await register(ctx, { client_name: '<script>steal()</script>' });
  const pending = await consent(ctx, clientId);
  assert.equal(pending.html.includes('<script>steal()'), false);
  assert.match(pending.html, /&#60;script&#62;/);
  const badEnv = { ...ctx.env, DB_CORE: { prepare() { throw new Error('sensitive backend details'); }, batch() {} } };
  const response = await handleSmartRegister(req('register', { redirect_uris: [callback] }, { 'CF-Connecting-IP': ctx.ip }), badEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'temporarily_unavailable' });
});

test('atomic D1 issuance rolls back token consumption on a failed insert', async t => {
  const ctx = await setup(t);
  const clientId = await register(ctx);
  const authorizationCode = await code(ctx, clientId);
  ctx.sqlite.exec("CREATE TRIGGER reject_test_token BEFORE INSERT ON smart_connector_tokens BEGIN SELECT RAISE(FAIL, 'synthetic failure'); END");
  const response = await exchange(ctx, clientId, authorizationCode);
  assert.equal(response.status, 503);
  assert.equal(ctx.sqlite.prepare('SELECT used_at FROM smart_connector_codes').get().used_at, null);
  assert.equal(ctx.sqlite.prepare('SELECT COUNT(*) AS n FROM smart_connector_grants').get().n, 0);
  ctx.sqlite.exec('DROP TRIGGER reject_test_token');
  assert.equal((await exchange(ctx, clientId, authorizationCode)).status, 200);
});

test('public OAuth rejects and cancels oversized streams without Content-Length before reading the rest', async t => {
  const ctx = await setup(t);
  for (const [path, contentType, handler] of [
    ['register', 'application/json', handleSmartRegister],
    ['token', 'application/x-www-form-urlencoded', handleSmartToken]
  ]) {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(8192).fill(32));
      },
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 });
    const request = new Request(`${SMART_CONNECTOR_ISSUER}/${path}`, {
      method: 'POST', headers: { 'content-type': contentType, 'CF-Connecting-IP': ctx.ip },
      body: stream, duplex: 'half'
    });
    assert.equal(request.headers.get('content-length'), null);
    const response = await handler(request, ctx.env);
    assert.equal(response.status, 413);
    assert.equal(cancelled, true);
    assert.equal(pulls, 3, 'Stop after first chunk exceeding the 16 KiB bound');
  }
});
