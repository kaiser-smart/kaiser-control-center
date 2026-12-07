import { currentUser, getUsers, checkRateLimit } from './auth.js';
import { isUserActive } from '../../src/permissions.js';

export const SMART_CONNECTOR_ISSUER = 'https://smart-odpady.ai/smart-oauth';
export const SMART_CONNECTOR_RESOURCE = 'https://smart-odpady.ai/smart-mcp';
export const SMART_CONNECTOR_SCOPES = Object.freeze(['smart:read', 'smart:write', 'offline_access']);
const ORIGIN = 'https://smart-odpady.ai';
const PORTAL_CALLBACKS = new Set([
  'https://mcp-portal.smart-odpady.ai/servers-callback',
  'https://dash.cloudflare.com/3b25838c1e15dbfe5f3ac0c273826576/one/access-controls/ai-controls/mcp-server/oauth-callback/smart-odpady-api'
]);
const ACCESS_TTL = 3600;
const GRANT_TTL = 30 * 24 * 3600;
const TRANSIENT_TTL = 600;
const encoder = new TextEncoder();
const initialized = new WeakMap();

// Dedicated additive tables in DB_CORE. No application table, user or permission
// is modified. D1 batch is transactional; token consumption and issuance share
// a batch and a random claim ID, rather than relying on an isolate-local lock.
export const SMART_CONNECTOR_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS smart_connector_clients (
    client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS smart_connector_consents (
    handle_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, user_id TEXT NOT NULL,
    client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL,
    scope TEXT NOT NULL, state TEXT NOT NULL, resource TEXT NOT NULL,
    expires_at INTEGER NOT NULL, used_at INTEGER, claim_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS smart_connector_codes (
    code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, scope TEXT NOT NULL,
    resource TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, grant_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS smart_connector_grants (
    grant_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL,
    scope TEXT NOT NULL, resource TEXT NOT NULL, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, revoked_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS smart_connector_tokens (
    token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('access', 'refresh')),
    grant_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    used_at INTEGER, claim_id TEXT,
    FOREIGN KEY(grant_id) REFERENCES smart_connector_grants(grant_id)
  )`,
  'CREATE INDEX IF NOT EXISTS smart_connector_grants_user ON smart_connector_grants(user_id, expires_at)',
  'CREATE INDEX IF NOT EXISTS smart_connector_tokens_grant ON smart_connector_tokens(grant_id)',
  'CREATE INDEX IF NOT EXISTS smart_connector_consents_expiry ON smart_connector_consents(expires_at)',
  'CREATE INDEX IF NOT EXISTS smart_connector_codes_expiry ON smart_connector_codes(expires_at)',
  'CREATE INDEX IF NOT EXISTS smart_connector_tokens_expiry ON smart_connector_tokens(expires_at)'
]);

class OAuthError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
const requireValue = (condition, code = 'invalid_request', status = 400) => {
  if (!condition) throw new OAuthError(code, status);
};
const now = () => Math.floor(Date.now() / 1000);
const escape = value => String(value).replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const digest = async value => base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
const changes = result => Number(result?.meta?.changes || 0);

function commonHeaders(request) {
  const headers = new Headers({
    'Cache-Control': 'no-store', 'Pragma': 'no-cache', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'Vary': 'Origin'
  });
  const origin = request?.headers.get('origin');
  if (origin === ORIGIN || origin === 'https://chatgpt.com') headers.set('Access-Control-Allow-Origin', origin);
  return headers;
}
function json(request, value, status = 200, extraHeaders = {}) {
  const headers = commonHeaders(request);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  return new Response(JSON.stringify(value), { status, headers });
}
function html(request, title, body, extraHeaders = {}, formDestination = '') {
  const headers = commonHeaders(request);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  // A no-referrer document makes non-CORS form POSTs send Origin: null.
  // Keep the real origin for this same-origin consent POST without sending
  // referrers to other origins. Token, JSON and redirect responses stay private.
  headers.set('Referrer-Policy', 'same-origin');
  // The consent POST redirects to the exact URI already checked against both allowlists.
  headers.set('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'${formDestination ? ' ' + formDestination : ''}; base-uri 'none'; frame-ancestors 'none'`);
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  return new Response(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><link rel="icon" type="image/png" href="/icons/icon-192.png"><style>body{font:16px system-ui;max-width:42rem;margin:3rem auto;padding:1.2rem;line-height:1.6;color:#18232c}button{font:inherit;padding:.8rem 1.2rem;margin:.5rem .5rem .5rem 0;border:1px solid #b8c2c9;border-radius:.5rem;cursor:pointer}button[value=approve]{background:#a3ca30;color:#152000;border-color:#a3ca30}a{color:#345c06}img{max-width:16rem;max-height:5rem;object-fit:contain}</style></head><body><img src="/smart-odpady-logo.png" alt="Smart-odpady"><h1>${escape(title)}</h1>${body}</body></html>`, { status: 200, headers });
}
function enforceOrigin(request) {
  requireValue(new URL(request.url).origin === ORIGIN, 'invalid_request', 403);
  const origin = request.headers.get('origin');
  requireValue(!origin || origin === ORIGIN || origin === 'https://chatgpt.com', 'invalid_request', 403);
}
async function endpoint(request, callback, methods) {
  try {
    enforceOrigin(request);
    if (request.method === 'OPTIONS') return json(request, {}, 200, {
      'Access-Control-Allow-Methods': methods.join(', '),
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    requireValue(methods.includes(request.method), 'invalid_request', 405);
    return await callback();
  } catch (error) {
    return json(request, { error: error instanceof OAuthError ? error.code : 'temporarily_unavailable' },
      error instanceof OAuthError ? error.status : 503);
  }
}
function one(params, key, required = false) {
  const values = params.getAll(key);
  requireValue(values.length <= 1 && (!required || (values.length === 1 && values[0] !== '')));
  return values[0] || '';
}
async function body(request, type) {
  requireValue(Number(request.headers.get('content-length') || 0) <= 16384, 'invalid_request', 413);
  requireValue((request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() === type);
  // Content-Length is optional and untrusted. Bound the stream before buffering
  // it; request.text() would allocate the entire public request first.
  const reader = request.body?.getReader();
  const chunks = [];
  let length = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        requireValue(length <= 16384, 'invalid_request', 413);
        chunks.push(value);
      }
    } catch (error) {
      try { await reader.cancel(); } catch { /* Preserve the original failure. */ }
      throw error;
    } finally { reader.releaseLock(); }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new OAuthError('invalid_request'); }
  if (type === 'application/json') {
    try { return JSON.parse(text); } catch { throw new OAuthError('invalid_request'); }
  }
  return new URLSearchParams(text);
}
async function database(env) {
  const db = env?.DB_CORE;
  requireValue(db?.prepare && db?.batch, 'temporarily_unavailable', 503);
  if (!initialized.has(db)) {
    const pending = db.batch(SMART_CONNECTOR_SCHEMA.map(sql => db.prepare(sql))).catch(error => {
      initialized.delete(db); throw error;
    });
    initialized.set(db, pending);
  }
  await initialized.get(db);
  return db;
}
async function activeUser(env, id) {
  const users = await getUsers(env, { strict: true });
  const user = users.find(user => user.id === id);
  return isUserActive(user) ? user : null;
}
function scopes(value) {
  // OAuth scopes form a set. ChatGPT can concatenate base, default and tool
  // scopes, so normalize repeats while still rejecting every unknown scope.
  const values = [...new Set(String(value).split(' ').filter(Boolean))];
  requireValue(values.length > 0 && values.length <= SMART_CONNECTOR_SCOPES.length &&
    values.includes('smart:read') &&
    values.every(scope => SMART_CONNECTOR_SCOPES.includes(scope)), 'invalid_scope');
  return values.join(' ');
}
export function isSmartConnectorRedirect(value) {
  return PORTAL_CALLBACKS.has(value) || value === 'https://chatgpt.com/connector_platform_oauth_redirect' ||
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(value);
}
async function client(db, clientId) {
  requireValue(/^smart_[A-Za-z0-9_-]{43}$/.test(clientId), 'invalid_client');
  const record = await db.prepare('SELECT * FROM smart_connector_clients WHERE client_id = ?').bind(clientId).first();
  requireValue(record, 'invalid_client');
  return record;
}
function redirect(request, uri, parameters, consentCookie) {
  const url = new URL(uri);
  for (const [key, value] of Object.entries({ ...parameters, iss: SMART_CONNECTOR_ISSUER })) {
    if (value !== '') url.searchParams.set(key, value);
  }
  const headers = commonHeaders(request);
  headers.set('Location', url.href);
  if (consentCookie) headers.set('Set-Cookie', `${consentCookie}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  return new Response(null, { status: 302, headers });
}

export function smartAuthorizationMetadata() {
  return {
    issuer: SMART_CONNECTOR_ISSUER,
    authorization_endpoint: `${SMART_CONNECTOR_ISSUER}/authorize`,
    token_endpoint: `${SMART_CONNECTOR_ISSUER}/token`,
    registration_endpoint: `${SMART_CONNECTOR_ISSUER}/register`,
    revocation_endpoint: `${SMART_CONNECTOR_ISSUER}/revoke`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'], scopes_supported: SMART_CONNECTOR_SCOPES,
    authorization_response_iss_parameter_supported: true
  };
}
export function smartProtectedResourceMetadata() {
  return {
    resource: SMART_CONNECTOR_RESOURCE, authorization_servers: [SMART_CONNECTOR_ISSUER],
    scopes_supported: SMART_CONNECTOR_SCOPES, bearer_methods_supported: ['header'],
    resource_name: 'Smart-odpady – celá aplikace',
    resource_documentation: 'https://smart-odpady.ai/'
  };
}
export function handleSmartAuthorizationMetadata(request) {
  return endpoint(request, () => json(request, smartAuthorizationMetadata()), ['GET']);
}
export function handleSmartProtectedResourceMetadata(request) {
  return endpoint(request, () => json(request, smartProtectedResourceMetadata()), ['GET']);
}

export async function handleSmartRegister(request, env) {
  return endpoint(request, async () => {
    const address = request.headers.get('CF-Connecting-IP') || 'unknown';
    requireValue(checkRateLimit(`smart-oauth-register:${address}`, 30, 60 * 60 * 1000), 'temporarily_unavailable', 429);
    const input = await body(request, 'application/json');
    requireValue(input && typeof input === 'object' && !Array.isArray(input));
    requireValue(Array.isArray(input.redirect_uris) && input.redirect_uris.length >= 1 && input.redirect_uris.length <= 5 &&
      new Set(input.redirect_uris).size === input.redirect_uris.length && input.redirect_uris.every(isSmartConnectorRedirect), 'invalid_redirect_uri');
    requireValue(input.token_endpoint_auth_method === undefined || input.token_endpoint_auth_method === 'none', 'invalid_client_metadata');
    requireValue(input.grant_types === undefined || (Array.isArray(input.grant_types) &&
      input.grant_types.length > 0 && input.grant_types.every(type => ['authorization_code', 'refresh_token'].includes(type))), 'invalid_client_metadata');
    requireValue(input.response_types === undefined || (Array.isArray(input.response_types) &&
      input.response_types.length === 1 && input.response_types[0] === 'code'), 'invalid_client_metadata');
    const clientId = `smart_${random()}`;
    const clientName = typeof input.client_name === 'string' ? input.client_name.trim().slice(0, 100) : 'ChatGPT';
    requireValue(clientName.length > 0, 'invalid_client_metadata');
    const db = await database(env);
    await db.prepare('INSERT INTO smart_connector_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)')
      .bind(clientId, clientName, JSON.stringify(input.redirect_uris), now()).run();
    return json(request, {
      client_id: clientId, client_id_issued_at: now(), client_name: clientName, redirect_uris: input.redirect_uris,
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
    }, 201);
  }, ['POST']);
}

export async function handleSmartAuthorize(request, env) {
  return endpoint(request, async () => {
    if (request.method === 'POST') requireValue(request.headers.get('origin') === ORIGIN &&
      request.headers.get('sec-fetch-site') !== 'cross-site', 'access_denied', 403);
    // This is the ordinary application cookie session, never a caller-supplied
    // user ID or an OAuth access token used to approve another connection.
    const user = await currentUser(env, request, { strict: true });
    if (!user) {
      requireValue(request.method === 'GET', 'access_denied', 401);
      return html(request, 'Přihlášení Smart-odpady', `<p>Připojení používá váš účet Smart-odpady.</p><p><a href="/" target="_blank" rel="noopener">Přihlásit se do Smart-odpady</a></p><p>Po přihlášení se vraťte sem a <a href="${escape(request.url)}">pokračujte v připojení</a>.</p>`);
    }
    const db = await database(env);
    if (request.method === 'GET') {
      requireValue(request.url.length <= 8192);
      const params = new URL(request.url).searchParams;
      requireValue(one(params, 'response_type', true) === 'code', 'unsupported_response_type');
      const clientId = one(params, 'client_id', true);
      const registered = await client(db, clientId);
      const redirectUri = one(params, 'redirect_uri', true);
      requireValue(isSmartConnectorRedirect(redirectUri) && JSON.parse(registered.redirect_uris).includes(redirectUri), 'invalid_redirect_uri');
      const resource = one(params, 'resource', true);
      requireValue(resource === SMART_CONNECTOR_RESOURCE, 'invalid_target');
      requireValue(one(params, 'code_challenge_method', true) === 'S256');
      const challenge = one(params, 'code_challenge', true);
      requireValue(/^[A-Za-z0-9_-]{43}$/.test(challenge));
      const scope = scopes(one(params, 'scope', true));
      const state = one(params, 'state');
      requireValue(state.length <= 2048);
      const handle = random();
      const browser = random();
      const cookie = `__Host-smart-oauth-${handle.slice(0, 12)}`;
      await db.prepare(`INSERT INTO smart_connector_consents
        (handle_hash,browser_hash,user_id,client_id,redirect_uri,challenge,scope,state,resource,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(await digest(handle), await digest(browser), user.id, clientId,
        redirectUri, challenge, scope, state, resource, now() + TRANSIENT_TTL).run();
      const descriptions = {
        'smart:read': 'Číst údaje napříč moduly aplikace.',
        'smart:write': 'Vytvářet, upravovat a odstraňovat údaje a provádět dostupné akce.',
        'offline_access': 'Udržet připojení pomocí obnovovacího tokenu po dobu nejvýše 30 dní.'
      };
      const viaPortal = PORTAL_CALLBACKS.has(redirectUri);
      const title = viaPortal ? 'Připojit účet k portálu Smart-odpady?' : 'Připojit Smart-odpady k ChatGPT?';
      return html(request, title, `<p>Připojuje se <strong>${escape(registered.client_name)}</strong> k účtu <strong>${escape(user.name || user.email || user.id)}</strong>.</p><ul>${scope.split(' ').map(item => `<li>${escape(descriptions[item])}</li>`).join('')}</ul><p>Přístup odpovídá aktuálním právům vašeho účtu Smart-odpady. Každá operace stále prochází kontrolami příslušného modulu.</p><form method="post"><input type="hidden" name="handle" value="${handle}"><button name="decision" value="approve">Připojit a povolit přístup</button><button name="decision" value="deny">Zrušit</button></form>`,
        { 'Set-Cookie': `${cookie}=${browser}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${TRANSIENT_TTL}` }, viaPortal ? redirectUri : 'https://chatgpt.com');
    }
    const params = await body(request, 'application/x-www-form-urlencoded');
    const handle = one(params, 'handle', true);
    const decision = one(params, 'decision', true);
    requireValue(/^[A-Za-z0-9_-]{43}$/.test(handle) && ['approve', 'deny'].includes(decision));
    const cookie = `__Host-smart-oauth-${handle.slice(0, 12)}`;
    const browsers = (request.headers.get('cookie') || '').split(';').map(part => part.trim())
      .filter(part => part.startsWith(`${cookie}=`));
    requireValue(browsers.length === 1, 'access_denied', 403);
    const browser = browsers[0].slice(cookie.length + 1);
    requireValue(/^[A-Za-z0-9_-]{43}$/.test(browser), 'access_denied', 403);
    const handleHash = await digest(handle);
    const row = await db.prepare('SELECT * FROM smart_connector_consents WHERE handle_hash = ?').bind(handleHash).first();
    requireValue(row && row.used_at === null && row.expires_at > now() && row.user_id === user.id &&
      row.browser_hash === await digest(browser), 'access_denied', 403);
    const code = random();
    const claimId = random();
    const timestamp = now();
    const statements = [db.prepare(`UPDATE smart_connector_consents SET used_at = ?, claim_id = ?
      WHERE handle_hash = ? AND used_at IS NULL AND expires_at > ?`).bind(timestamp, claimId, handleHash, timestamp)];
    if (decision === 'approve') statements.push(db.prepare(`INSERT INTO smart_connector_codes
      (code_hash,user_id,client_id,redirect_uri,challenge,scope,resource,expires_at)
      SELECT ?,user_id,client_id,redirect_uri,challenge,scope,resource,?
      FROM smart_connector_consents WHERE handle_hash = ? AND claim_id = ?`)
      .bind(await digest(code), timestamp + 120, handleHash, claimId));
    const results = await db.batch(statements);
    requireValue(changes(results[0]) === 1, 'access_denied', 403);
    return redirect(request, row.redirect_uri, decision === 'approve' ? { code, state: row.state } :
      { error: 'access_denied', state: row.state }, cookie);
  }, ['GET', 'POST']);
}

function tokenResult(request, access, refresh, scope, expiresIn) {
  return json(request, { access_token: access, token_type: 'Bearer', expires_in: expiresIn,
    scope, ...(refresh ? { refresh_token: refresh } : {}) });
}
async function revokeGrant(db, grantId) {
  await db.prepare('UPDATE smart_connector_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE grant_id = ?')
    .bind(now(), grantId).run();
}
export async function handleSmartToken(request, env) {
  return endpoint(request, async () => {
    const params = await body(request, 'application/x-www-form-urlencoded');
    requireValue(!request.headers.has('authorization'), 'invalid_client');
    const db = await database(env);
    const clientId = one(params, 'client_id', true);
    await client(db, clientId);
    const resource = one(params, 'resource');
    requireValue(!resource || resource === SMART_CONNECTOR_RESOURCE, 'invalid_target');
    const grantType = one(params, 'grant_type', true);
    if (grantType === 'authorization_code') {
      const code = one(params, 'code', true);
      requireValue(/^[A-Za-z0-9_-]{43}$/.test(code), 'invalid_grant');
      const codeHash = await digest(code);
      const row = await db.prepare('SELECT * FROM smart_connector_codes WHERE code_hash = ?').bind(codeHash).first();
      const verifier = one(params, 'code_verifier', true);
      const redirectUri = one(params, 'redirect_uri', true);
      requireValue(row && row.client_id === clientId && row.redirect_uri === redirectUri &&
        row.resource === SMART_CONNECTOR_RESOURCE && /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) &&
        row.challenge === await digest(verifier), 'invalid_grant');
      if (row.used_at !== null) {
        if (row.grant_id) await revokeGrant(db, row.grant_id);
        throw new OAuthError('invalid_grant');
      }
      requireValue(row.expires_at > now() && await activeUser(env, row.user_id), 'invalid_grant');
      const timestamp = now();
      const grantId = random();
      const access = `soa_${random()}`;
      const refresh = row.scope.split(' ').includes('offline_access') ? `sor_${random()}` : null;
      const grantExpires = timestamp + (refresh ? GRANT_TTL : ACCESS_TTL);
      const statements = [
        db.prepare(`UPDATE smart_connector_codes SET used_at = ?, grant_id = ?
          WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`).bind(timestamp, grantId, codeHash, timestamp),
        db.prepare(`INSERT INTO smart_connector_grants
          (grant_id,user_id,client_id,scope,resource,created_at,expires_at)
          SELECT ?,user_id,client_id,scope,resource,?,? FROM smart_connector_codes
          WHERE code_hash = ? AND grant_id = ?`).bind(grantId, timestamp, grantExpires, codeHash, grantId),
        db.prepare(`INSERT INTO smart_connector_tokens (token_hash,kind,grant_id,created_at,expires_at)
          SELECT ?,'access',grant_id,?,? FROM smart_connector_grants WHERE grant_id = ?`)
          .bind(await digest(access), timestamp, timestamp + ACCESS_TTL, grantId)
      ];
      if (refresh) statements.push(db.prepare(`INSERT INTO smart_connector_tokens (token_hash,kind,grant_id,created_at,expires_at)
        SELECT ?,'refresh',grant_id,?,? FROM smart_connector_grants WHERE grant_id = ?`)
        .bind(await digest(refresh), timestamp, grantExpires, grantId));
      const results = await db.batch(statements);
      if (changes(results[0]) !== 1) {
        // A concurrent exchange may have claimed this code after the first
        // SELECT. Treat that race exactly like replay of an already used code.
        const winner = await db.prepare('SELECT grant_id FROM smart_connector_codes WHERE code_hash = ?').bind(codeHash).first();
        if (winner?.grant_id) await revokeGrant(db, winner.grant_id);
        throw new OAuthError('invalid_grant');
      }
      return tokenResult(request, access, refresh, row.scope, ACCESS_TTL);
    }
    requireValue(grantType === 'refresh_token', 'unsupported_grant_type');
    const refresh = one(params, 'refresh_token', true);
    requireValue(/^sor_[A-Za-z0-9_-]{43}$/.test(refresh), 'invalid_grant');
    const refreshHash = await digest(refresh);
    const row = await db.prepare(`SELECT t.*,g.user_id,g.client_id,g.scope,g.resource,g.revoked_at,g.expires_at AS grant_expires_at
      FROM smart_connector_tokens t JOIN smart_connector_grants g ON g.grant_id=t.grant_id
      WHERE t.token_hash=? AND t.kind='refresh'`).bind(refreshHash).first();
    requireValue(row && row.client_id === clientId && row.resource === SMART_CONNECTOR_RESOURCE, 'invalid_grant');
    if (row.used_at !== null) { await revokeGrant(db, row.grant_id); throw new OAuthError('invalid_grant'); }
    requireValue(row.revoked_at === null && row.expires_at > now() && row.grant_expires_at > now() &&
      await activeUser(env, row.user_id), 'invalid_grant');
    const requestedScope = one(params, 'scope');
    requireValue(!requestedScope || scopes(requestedScope).split(' ').sort().join(' ') === row.scope.split(' ').sort().join(' '), 'invalid_scope');
    const timestamp = now();
    const claimId = random();
    const access = `soa_${random()}`;
    const nextRefresh = `sor_${random()}`;
    const accessExpires = Math.min(timestamp + ACCESS_TTL, row.grant_expires_at);
    const statements = [
      db.prepare(`UPDATE smart_connector_tokens SET used_at=?,claim_id=?
        WHERE token_hash=? AND used_at IS NULL AND expires_at>? AND EXISTS
        (SELECT 1 FROM smart_connector_grants WHERE grant_id=? AND revoked_at IS NULL AND expires_at>?)`)
        .bind(timestamp, claimId, refreshHash, timestamp, row.grant_id, timestamp),
      ...[[access, 'access', accessExpires], [nextRefresh, 'refresh', row.grant_expires_at]].map(([token, kind, expiry]) => ({ token, kind, expiry }))
    ];
    for (let index = 1; index < statements.length; index++) {
      const { token, kind, expiry } = statements[index];
      statements[index] = db.prepare(`INSERT INTO smart_connector_tokens (token_hash,kind,grant_id,created_at,expires_at)
        SELECT ?,?,grant_id,?,? FROM smart_connector_tokens WHERE token_hash=? AND claim_id=?`)
        .bind(await digest(token), kind, timestamp, expiry, refreshHash, claimId);
    }
    const results = await db.batch(statements);
    if (changes(results[0]) !== 1) { await revokeGrant(db, row.grant_id); throw new OAuthError('invalid_grant'); }
    return tokenResult(request, access, nextRefresh, row.scope, accessExpires - timestamp);
  }, ['POST']);
}

export async function authenticateSmartConnectorRequest(env, request) {
  const origin = new URL(request.url).origin;
  if (origin !== ORIGIN) return null;
  const authorization = request.headers.get('authorization') || '';
  const match = /^Bearer (soa_[A-Za-z0-9_-]{43})$/i.exec(authorization);
  if (!match) return null;
  const db = await database(env);
  const row = await db.prepare(`SELECT t.expires_at,g.grant_id,g.user_id,g.client_id,g.scope,g.resource,g.revoked_at,g.expires_at AS grant_expires_at
    FROM smart_connector_tokens t JOIN smart_connector_grants g ON g.grant_id=t.grant_id
    WHERE t.token_hash=? AND t.kind='access'`).bind(await digest(match[1])).first();
  if (!row || row.revoked_at !== null || row.expires_at <= now() || row.grant_expires_at <= now() ||
      row.resource !== SMART_CONNECTOR_RESOURCE || !await activeUser(env, row.user_id)) return null;
  return { userId: row.user_id, scopes: row.scope.split(' '), clientId: row.client_id, grantId: row.grant_id };
}

export async function handleSmartRevoke(request, env) {
  return endpoint(request, async () => {
    const params = await body(request, 'application/x-www-form-urlencoded');
    requireValue(!request.headers.has('authorization'), 'invalid_client');
    const db = await database(env);
    const clientId = one(params, 'client_id', true);
    await client(db, clientId);
    const token = one(params, 'token', true);
    requireValue(token.length <= 256);
    const row = await db.prepare(`SELECT t.grant_id FROM smart_connector_tokens t JOIN smart_connector_grants g
      ON g.grant_id=t.grant_id WHERE t.token_hash=? AND g.client_id=?`).bind(await digest(token), clientId).first();
    if (row) await revokeGrant(db, row.grant_id);
    return json(request, {});
  }, ['POST']);
}
