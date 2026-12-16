import { DEFAULT_USERS } from "./default-users.js";
import { CONTACT_USERS } from "./contact-users.js";
import { listStoredUsers, UserStoreError } from "./users-store.js";
import { canManageUserAccess, hasPermission, isUserActive } from "../../src/permissions.js";
import { smartConnectorActor } from "./smart-connector-actor.js";
import { getCoreDatabase } from "./databases.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const rateBuckets = globalThis.__SMART_ODPADY_AUTH_RATE_BUCKETS__ || new Map();
globalThis.__SMART_ODPADY_AUTH_RATE_BUCKETS__ = rateBuckets;

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

export async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

export function normalizeIdentifier(identifier) {
  const value = String(identifier || "").trim();
  if (value.includes("@")) {
    return value.toLowerCase();
  }

  const compact = value.replace(/[\s().-]+/g, "");
  const digits = compact.replace(/\D/g, "");

  if (compact.startsWith("+") && digits) {
    return `+${digits}`;
  }

  if (compact.startsWith("00") && digits.length > 2) {
    return `+${digits.slice(2)}`;
  }

  if (digits.length === 9) {
    return `+420${digits}`;
  }

  if (digits.length === 12 && digits.startsWith("420")) {
    return `+${digits}`;
  }

  return digits ? `+${digits}` : "";
}

export function publicUser(user) {
  if (!user) {
    return null;
  }

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    status: user.status,
    active: user.active,
    department: user.department,
    position: user.position,
    managerId: user.managerId,
    managerName: user.managerName,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    accessScopeVersion: user.accessScopeVersion,
    lastLoginAt: user.lastLoginAt,
    modules: user.modules,
    allowedModules: user.allowedModules,
    deniedModules: user.deniedModules,
    permissions: user.permissions
  };
}

export function isProduction(env) {
  return env.APP_ENV === "production" || env.CF_PAGES_BRANCH === "main";
}

export function isMockEnabled(env) {
  return env.AUTH_MODE === "mock" && !isProduction(env);
}

export function cookieName(env) {
  return env.AUTH_COOKIE_NAME || "__Host-smart_odpady_session";
}

export function clearSessionCookie(env) {
  return `${cookieName(env)}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function userKey(user) {
  const email = normalizeIdentifier(user.email);
  return email || String(user.id || "").trim().toLowerCase();
}

function userIdKey(user) {
  return String(user?.id || "").trim().toLowerCase();
}

function mergeUser(baseUser, configuredUser) {
  const mergedUser = { ...baseUser };
  const authorityFields = new Set(["role", "managerId", "managerName", "department", "position", "active", "status", "permissions", "modules", "allowedModules", "deniedModules"]);

  for (const [key, value] of Object.entries(configuredUser || {})) {
    if (authorityFields.has(key)) {
      mergedUser[key] = value;
      continue;
    }
    if (value === undefined || value === null) {
      continue;
    }

    if (value === "" && mergedUser[key]) {
      continue;
    }

    mergedUser[key] = value;
  }

  return mergedUser;
}

function mergeConfiguredUsers(configuredUsers) {
  const mergedUsers = new Map();
  const idToKey = new Map();

  function upsertUser(user) {
    const key = userKey(user);
    const id = userIdKey(user);

    if (!key && !id) {
      return;
    }

    const existingKey = (key && mergedUsers.has(key) ? key : "") || (id ? idToKey.get(id) : "");

    if (existingKey) {
      const mergedUser = mergeUser(mergedUsers.get(existingKey), user);
      const nextKey = userKey(mergedUser) || existingKey;

      if (nextKey !== existingKey) {
        mergedUsers.delete(existingKey);
      }

      mergedUsers.set(nextKey, mergedUser);
      if (id) {
        idToKey.set(id, nextKey);
      }
      return;
    }

    const nextKey = key || id;
    mergedUsers.set(nextKey, user);
    if (id) {
      idToKey.set(id, nextKey);
    }
  }

  for (const user of DEFAULT_USERS) {
    upsertUser(user);
  }

  for (const user of CONTACT_USERS) {
    upsertUser(user);
  }

  for (const user of configuredUsers) {
    upsertUser(user);
  }

  return [...mergedUsers.values()];
}

export async function getUsers(env, options = {}) {
  const configuredUsers = [];
  // Live browser and connector authorization must not recover deleted grants
  // from seed/configuration data when D1 is unavailable.
  const directoryOptions = { ...options, strict: !isMockEnabled(env) || options.strict === true };

  if (env.AUTH_USERS_JSON) {
    try {
      const users = JSON.parse(env.AUTH_USERS_JSON);
      if (Array.isArray(users)) {
        configuredUsers.push(...users);
      } else if(directoryOptions.strict) throw new UserStoreError("Adresář uživatelů není dostupný.", 503, "users_unavailable");
    } catch (error) {
      if(directoryOptions.strict) throw new UserStoreError("Adresář uživatelů není dostupný.", 503, "users_unavailable");
      console.error("auth.users_json_invalid", { message: error.message });
    }
  }

  const storedUsers = await listStoredUsers(env, directoryOptions);
  return mergeConfiguredUsers([...configuredUsers, ...storedUsers]);
}

export async function findAllowedUser(env, identifier) {
  const normalized = normalizeIdentifier(identifier);
  const users = await getUsers(env);
  const user = users.find((item) => {
    const email = normalizeIdentifier(item.email);
    const phone = normalizeIdentifier(item.phone);
    return email === normalized || (phone && phone === normalized);
  }) || null;

  return isUserActive(user) ? { ...user, accessScopeVersion: (await liveAccessScopeContext(env, users)).version } : null;
}

export function checkRateLimit(key, limit = 8, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const bucket = rateBuckets.get(key) || [];
  const fresh = bucket.filter((timestamp) => now - timestamp < windowMs);

  if (fresh.length >= limit) {
    rateBuckets.set(key, fresh);
    return false;
  }

  fresh.push(now);
  rateBuckets.set(key, fresh);
  return true;
}

export function rateLimitKey(request, action, identifier) {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
  return `${action}:${ip}:${normalizeIdentifier(identifier)}`;
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlToBytes(value) {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function base64UrlEncodeText(value) {
  return bytesToBase64Url(encoder.encode(value));
}

function base64UrlDecodeText(value) {
  return decoder.decode(base64UrlToBytes(value));
}

async function hmac(env, value) {
  const secret = env.AUTH_SESSION_SECRET || (isMockEnabled(env) ? "dev-only-session-secret" : "");

  if (!secret) {
    throw new Error("AUTH_SESSION_SECRET is missing");
  }

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return bytesToBase64Url(new Uint8Array(signature));
}

export async function createSession(env, user, rememberMe = false) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: user.id,
    role: user.role,
    iat: now,
    exp: now + (rememberMe === true ? 30 * 24 * 60 * 60 : Number(env.AUTH_SESSION_TTL_SECONDS || SESSION_TTL_SECONDS))
  };
  const encodedPayload = base64UrlEncodeText(JSON.stringify(payload));
  const signature = await hmac(env, encodedPayload);
  const maxAge = payload.exp - now;

  return {
    cookie: `${cookieName(env)}=${encodedPayload}.${signature}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`,
    expiresAt: payload.exp * 1000
  };
}

export async function createSessionCookie(env, user, rememberMe = false) {
  return (await createSession(env, user, rememberMe)).cookie;
}

export async function verifySession(env, request) {
  const cookies = request.headers.get("Cookie") || "";
  const name = cookieName(env);
  const raw = cookies
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);

  if (!raw) {
    return null;
  }

  const [encodedPayload, signature, extra] = raw.split(".");
  if (!encodedPayload || !signature || extra !== undefined) {
    return null;
  }

  const expected = await hmac(env, encodedPayload);
  if (expected !== signature) {
    return null;
  }

  let payload;
  try { payload = JSON.parse(base64UrlDecodeText(encodedPayload)); }
  catch { return null; }
  const now = Math.floor(Date.now() / 1000);
  if (!payload || !Number.isFinite(payload.exp) || payload.exp <= now) {
    return null;
  }

  return payload;
}

export async function currentUser(env, request, options = {}) {
  return (await currentUserContext(env, request, options))?.user || null;
}

// Request-local server context. Never include the directory in a public DTO.
async function currentUserContext(env, request, options = {}) {
  const connectorIdentity = smartConnectorActor(request);
  const session = connectorIdentity || await verifySession(env, request);
  if (!session) {
    return null;
  }

  // Both entry points re-read the directory; the cookie/token never owns the role.
  const users = await getUsers(env, { ...options, strict: true });
  const user = users.find((item) => item.id === session.sub);

  if (!isUserActive(user)) {
    return null;
  }

  const scope = await liveAccessScopeContext(env, users);
  return { user: { ...user, accessScopeVersion: scope.version }, users, employeeScopeRows: scope.rows };
}

async function liveAccessScopeContext(env, users) {
  const db = getCoreDatabase(env, { required: false });
  let personnelScope = [];
  let rows = [];
  if (db) {
    try {
      const result = await db.prepare("SELECT id, user_id, manager_id FROM employee_cards ORDER BY id").all();
      if (result.success === false || !Array.isArray(result.results)) throw new Error("Personnel scope query did not complete");
      rows = result.results;
      const directoryIds = new Set(users.map(user => String(user.id || "").trim().toLowerCase()));
      // A personnel card can be relinked during an import/repair. Include that
      // identity mapping in the session revision even when both accounts exist.
      // For linked accounts only the current directory manager controls scope.
      personnelScope = result.results.map(row => {
        const accountId = String(String(row.user_id || "").trim() || row.id || "").trim().toLowerCase();
        return [row.id, accountId, directoryIds.has(accountId) ? "" : row.manager_id];
      });
    } catch (error) {
      // Older/test installations may have no personnel module yet. Other D1
      // failures must lock the session, never preserve an unverified team scope.
      if (!/no such table:\s*employee_cards\b/i.test(String(error.message))) throw new UserStoreError("Rozsah zaměstnaneckých údajů není dostupný.", 503, "employee_scope_unavailable");
    }
  }
  return { version: await accessScopeVersion(users, personnelScope), rows };
}

export async function accessScopeVersion(users, personnelScope = []) {
  const sortedList = values => Array.isArray(values) ? [...values].sort() : [];
  const directory = users.map(user => [
    user.id, user.role, user.active, user.status, user.department, user.managerId,
    user.companyId, sortedList(user.companyIds), sortedList(user.modules),
    sortedList(user.allowedModules), sortedList(user.deniedModules),
    (user.permissions || []).map(p => [p.moduleId, p.action, p.allowed]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  ]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([directory, [...personnelScope].sort((a, b) => String(a[0]).localeCompare(String(b[0])))])));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function requireAdmin(env, request) {
  const access = await requireUserPermission(env, request, "users", "edit");
  if (!access.response && !canManageUserAccess(access.user)) return { user: access.user, response: json({ error: "Přístupy spravuje pouze Admin." }, 403) };
  return access;
}

export async function requireUserPermission(env, request, moduleId, action = "view", options = {}) {
  let user, context;
  try { context = await currentUserContext(env, request); user = context?.user; }
  catch (error) {
    if (!(error instanceof UserStoreError)) throw error;
    return { user: null, response: json({ error: "Ověření přístupu není dostupné. Zkuste to znovu." }, 503) };
  }

  if (!user) {
    return { user: null, response: json({ error: "Nepřihlášeno." }, 401) };
  }

  if (!hasPermission(user, moduleId, action)) {
    return { user, response: json({ error: "Nemáte oprávnění." }, 403) };
  }

  return { user, response: null, ...(options.includeDirectory === true ? { users: context.users, employeeScopeRows: context.employeeScopeRows } : {}) };
}

function twilioConfig(env) {
  return {
    accountSid: env.TWILIO_ACCOUNT_SID,
    authToken: env.TWILIO_AUTH_TOKEN,
    serviceSid: env.TWILIO_VERIFY_SERVICE_SID
  };
}

function twilioAuthHeader(env) {
  const { accountSid, authToken } = twilioConfig(env);
  return `Basic ${btoa(`${accountSid}:${authToken}`)}`;
}

function otpChannel(identifier) {
  return normalizeIdentifier(identifier).includes("@") ? "email" : "sms";
}

export async function startTwilioVerification(env, identifier) {
  const { accountSid, authToken, serviceSid } = twilioConfig(env);

  if (!accountSid || !authToken || !serviceSid) {
    throw new Error("Twilio Verify is not configured");
  }

  const body = new URLSearchParams({
    To: normalizeIdentifier(identifier),
    Channel: otpChannel(identifier)
  });

  const response = await fetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
    method: "POST",
    headers: {
      Authorization: twilioAuthHeader(env),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });

  if (!response.ok) {
    throw new Error(`Twilio start failed: ${response.status}`);
  }
}

export async function verifyTwilioCode(env, identifier, code) {
  const { accountSid, authToken, serviceSid } = twilioConfig(env);

  if (!accountSid || !authToken || !serviceSid) {
    throw new Error("Twilio Verify is not configured");
  }

  const body = new URLSearchParams({
    To: normalizeIdentifier(identifier),
    Code: String(code || "").trim()
  });

  const response = await fetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
    method: "POST",
    headers: {
      Authorization: twilioAuthHeader(env),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });

  if (!response.ok) {
    return false;
  }

  const result = await response.json();
  return result.status === "approved";
}
