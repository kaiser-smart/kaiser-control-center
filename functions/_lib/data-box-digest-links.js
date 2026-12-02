import { getMessagesDatabase } from "./databases.js";

export const DATA_BOX_DIGEST_LINK_TTL_DAYS = 30;
export const DATA_BOX_DIGEST_LINK_ROUTE = "/datove-schranky-plus/prehled";
const MAX_TTL_DAYS = 90;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DAY_MS = 86_400_000;
const encoder = new TextEncoder();

export class DataBoxDigestLinkError extends Error {
  constructor(message, status = 400, code = "data_box_digest_link_invalid") {
    super(message);
    this.name = "DataBoxDigestLinkError";
    this.status = status;
    this.code = code;
  }
}

function linksEnabled(env) {
  return String(env?.DATA_BOX_DIGEST_LINKS_ENABLED || "").toLowerCase() === "true";
}

function clock(value) {
  const date = value === undefined ? new Date() : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new DataBoxDigestLinkError("Neplatný čas odkazu.");
  }
  return date;
}

function identifier(value, label) {
  if (typeof value !== "string" || !value.trim() || value.length > 240) {
    throw new DataBoxDigestLinkError(`Chybí platné ${label}.`);
  }
  return value.trim();
}

function publicOrigin(env) {
  let url;
  try {
    url = new URL(env?.APP_BASE_URL || "https://smart-odpady.ai");
  } catch {
    throw new DataBoxDigestLinkError("Adresa aplikace není nastavená správně.", 503, "data_box_digest_origin_invalid");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !["", "/"].includes(url.pathname)) {
    throw new DataBoxDigestLinkError("Adresa aplikace musí být samostatná HTTPS doména.", 503, "data_box_digest_origin_invalid");
  }
  return url.origin;
}

async function tokenHash(token) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function linkPath(token) {
  return `${DATA_BOX_DIGEST_LINK_ROUTE}/${encodeURIComponent(token)}`;
}

function attachmentPath(token, id) {
  return `${linkPath(token)}/prilohy/${encodeURIComponent(id)}`;
}

function safeMime(value) {
  const mime = String(value || "").trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : "application/octet-stream";
}

function attachmentMetadata(row, token, origin = "", available = false) {
  const mimeType = safeMime(row.mime_type);
  const url = `${origin}${attachmentPath(token, row.id)}`;
  return {
    id: row.id,
    fileName: String(row.file_name || "Příloha"),
    mimeType,
    sizeBytes: Math.max(0, Number(row.size_bytes) || 0),
    available,
    url: available ? url : null,
    ...(available && mimeType === "application/pdf" ? { previewUrl: `${url}?preview=1` } : {})
  };
}

async function verifiedAttachmentMetadata(env, rows, token, origin = "") {
  const result = [];
  for (let offset = 0; offset < rows.length; offset += 8) {
    result.push(...await Promise.all(rows.slice(offset, offset + 8).map(async (row) => {
      let available = false;
      if (row.storage_key && row.storage_status === "Stažená" && typeof env.SMART_ODPADY_DOCUMENTS?.head === "function") {
        try {
          available = Boolean(await env.SMART_ODPADY_DOCUMENTS.head(row.storage_key));
        } catch {
          // A failed object check remains an explicitly unavailable attachment.
        }
      }
      return attachmentMetadata(row, token, origin, available);
    })));
  }
  return result;
}

async function messageRow(db, messageId) {
  return db.prepare(`
    SELECT id, mailbox_id, isds_message_id, direction, sender_name, sender_box_id,
           recipient_name, recipient_box_id, subject, delivered_at, received_at
    FROM data_box_plus_messages WHERE id = ? AND direction = 'received' LIMIT 1
  `).bind(messageId).first();
}

async function attachmentRows(db, messageId) {
  const result = await db.prepare(`
    SELECT id, message_id, file_name, mime_type, size_bytes, storage_key, storage_status
    FROM data_box_plus_attachments WHERE message_id = ? ORDER BY file_name, id
  `).bind(messageId).all();
  return result.results || [];
}

/**
 * Creates one read-only capability for one received message and the attachment
 * IDs present now. The raw capability is returned once and is never persisted.
 * This function is server-only; callers must claim their digest run first.
 */
export async function issueDataBoxDigestLink(env, { messageId, runId, now, ttlDays = DATA_BOX_DIGEST_LINK_TTL_DAYS } = {}) {
  if (!linksEnabled(env)) {
    throw new DataBoxDigestLinkError("Sdílené odkazy denního přehledu nejsou zapnuté.", 503, "data_box_digest_links_disabled");
  }
  const id = identifier(messageId, "ID zprávy");
  const digestRunId = identifier(runId, "ID běhu");
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > MAX_TTL_DAYS) {
    throw new DataBoxDigestLinkError(`Platnost odkazu musí být 1 až ${MAX_TTL_DAYS} dní.`);
  }
  const createdAt = clock(now);
  const expiresAt = new Date(createdAt.getTime() + ttlDays * DAY_MS).toISOString();
  const origin = publicOrigin(env);
  const db = getMessagesDatabase(env);
  const message = await messageRow(db, id);
  if (!message) {
    throw new DataBoxDigestLinkError("Přijatá zpráva nebyla nalezena.", 404, "data_box_digest_message_not_found");
  }
  const attachments = await attachmentRows(db, id);
  const token = randomToken();
  const hash = await tokenHash(token);
  const grantId = `dslink-${crypto.randomUUID()}`;
  const attachmentLinks = await verifiedAttachmentMetadata(env, attachments, token, origin);
  await db.prepare(`
    INSERT INTO data_box_digest_links
      (id, token_hash, message_id, digest_run_id, attachment_ids_json, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(grantId, hash, id, digestRunId, JSON.stringify(attachments.map((row) => row.id)), createdAt.toISOString(), expiresAt).run();
  return {
    id: grantId,
    messageId: id,
    url: `${origin}${linkPath(token)}`,
    expiresAt,
    attachments: attachmentLinks
  };
}

export async function revokeDataBoxDigestLink(env, id, { now, actorId } = {}) {
  const result = await getMessagesDatabase(env).prepare(`
    UPDATE data_box_digest_links SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL
  `).bind(clock(now).toISOString(), actorId === undefined ? null : identifier(actorId, "ID správce"), identifier(id, "ID odkazu")).run();
  return { revoked: Number(result.meta?.changes || 0) };
}

export async function revokeDataBoxDigestLinksForRun(env, runId, { now, actorId } = {}) {
  const result = await getMessagesDatabase(env).prepare(`
    UPDATE data_box_digest_links SET revoked_at = ?, revoked_by = ? WHERE digest_run_id = ? AND revoked_at IS NULL
  `).bind(clock(now).toISOString(), actorId === undefined ? null : identifier(actorId, "ID správce"), identifier(runId, "ID běhu")).run();
  return { revoked: Number(result.meta?.changes || 0) };
}

/** Administration revokes a whole logical digest day; retry cleanup above stays attempt-scoped. */
export async function revokeDataBoxDigestLinksForDailyRun(env, runId, { now, actorId } = {}) {
  if (typeof runId !== "string" || !/^ds-digest-\d{4}-\d{2}-\d{2}$/.test(runId)) {
    throw new DataBoxDigestLinkError("Chybí platné ID denního běhu.");
  }
  const attemptPrefix = `${runId}:`;
  const result = await getMessagesDatabase(env).prepare(`
    UPDATE data_box_digest_links SET revoked_at = ?, revoked_by = ?
    WHERE revoked_at IS NULL AND (digest_run_id = ? OR substr(digest_run_id, 1, ?) = ?)
  `).bind(clock(now).toISOString(), actorId === undefined ? null : identifier(actorId, "ID správce"),
    runId, attemptPrefix.length, attemptPrefix).run();
  return { revoked: Number(result.meta?.changes || 0) };
}

async function resolveGrant(env, token, now) {
  if (!linksEnabled(env) || typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
  const db = getMessagesDatabase(env);
  const row = await db.prepare(`
    SELECT id, message_id, attachment_ids_json, expires_at
    FROM data_box_digest_links
    WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1
  `).bind(await tokenHash(token), clock(now).toISOString()).first();
  if (!row) return null;
  let attachmentIds;
  try {
    attachmentIds = JSON.parse(row.attachment_ids_json);
  } catch {
    return null;
  }
  if (!Array.isArray(attachmentIds) || attachmentIds.some((id) => typeof id !== "string" || !id)) return null;
  const message = await messageRow(db, row.message_id);
  if (!message) return null;
  return { db, grant: row, message, attachmentIds: new Set(attachmentIds) };
}

function responseHeaders(contentType) {
  return {
    "Content-Type": contentType,
    "Cache-Control": "private, no-store, max-age=0",
    Pragma: "no-cache",
    Expires: "0",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
  };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
}

function formatTime(value) {
  if (!value) return "Neuvedeno";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Neuvedeno";
  return new Intl.DateTimeFormat("cs-CZ", { timeZone: "Europe/Prague", dateStyle: "medium", timeStyle: "short" }).format(date);
}

function formatSize(bytes) {
  if (!bytes) return "";
  return bytes >= 1_048_576
    ? `${(bytes / 1_048_576).toLocaleString("cs-CZ", { maximumFractionDigits: 1 })} MB`
    : `${Math.max(1, Math.round(bytes / 1024)).toLocaleString("cs-CZ")} kB`;
}

function page(title, contents) {
  return `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow,noarchive"><title>${escapeHtml(title)} | Smart odpady</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f5f2;color:#253027;font-family:Quicksand,system-ui,Arial,sans-serif;font-size:16px;line-height:1.55}.shell{width:min(760px,100%);margin:32px auto;padding:0 16px}.brand{margin:0 0 16px;color:#59625b;font-size:14px}.card{background:#fff;border-top:5px solid #a3ca30;border-radius:12px;padding:32px;overflow-wrap:anywhere}h1{font-size:26px;line-height:1.25;margin:0 0 24px;font-weight:650}h2{font-size:19px;margin:28px 0 12px;font-weight:600}dl{margin:0;display:grid;grid-template-columns:130px minmax(0,1fr);gap:10px 20px}dt{color:#626b63}dd{margin:0}.files{padding:0;margin:0;list-style:none}.file{border-top:1px solid #e6e9e2;padding:16px 0}.file-name{margin:0 0 8px;font-weight:500}.size,.muted{color:#626b63;font-size:14px}.actions{display:flex;flex-wrap:wrap;gap:8px 18px}a{color:#3f6411;text-underline-offset:3px}a:focus-visible{outline:3px solid #a3ca30;outline-offset:4px}.foot{margin:24px 0 0;font-size:13px;color:#626b63}.empty{color:#626b63;margin:0}@media(max-width:480px){.shell{margin:16px auto;padding:0 12px}.card{padding:22px 18px}h1{font-size:23px}dl{grid-template-columns:minmax(0,1fr);gap:2px}dd{margin-bottom:12px}.actions a{padding:7px 0}}
</style></head><body><main class="shell"><p class="brand">Smart odpady · Datové schránky</p><section class="card">${contents}</section></main></body></html>`;
}

function publicError(request, status = 404) {
  const title = status === 503 ? "Zprávu se nyní nepodařilo načíst" : "Odkaz již není dostupný";
  const description = status === 503
    ? "Načtení se nepodařilo. Zkuste odkaz otevřít později."
    : "Odkaz vypršel, byl zrušen nebo není platný. Požádejte o nový odkaz na tuto zprávu.";
  return new Response(request.method === "HEAD" ? null : page(title, `<h1>${title}</h1><p>${description}</p>`), { status, headers: responseHeaders("text/html; charset=utf-8") });
}

function methodError(request) {
  return new Response(request.method === "HEAD" ? null : "Povoleno je pouze čtení.", { status: 405, headers: { ...responseHeaders("text/plain; charset=utf-8"), Allow: "GET, HEAD" } });
}

/** Public route: no sessions, no inbox access, no ISDS calls and no state writes. */
export async function dataBoxDigestMessageResponse({ request, env, params }, { now } = {}) {
  if (!["GET", "HEAD"].includes(request.method)) return methodError(request);
  try {
    const token = params?.token;
    const resolved = await resolveGrant(env, token, now);
    if (!resolved) return publicError(request);
    const rows = await attachmentRows(resolved.db, resolved.message.id);
    const files = await verifiedAttachmentMetadata(env, rows.filter((row) => resolved.attachmentIds.has(row.id)), token);
    const message = resolved.message;
    const attachmentsHtml = files.length ? `<ul class="files">${files.map((file) => `<li class="file"><p class="file-name">${escapeHtml(file.fileName)}${file.sizeBytes ? ` <span class="size">(${formatSize(file.sizeBytes)})</span>` : ""}</p>${file.available
      ? `<div class="actions">${file.previewUrl ? `<a href="${escapeHtml(file.previewUrl)}" rel="noreferrer">Otevřít náhled PDF</a>` : ""}<a href="${escapeHtml(file.url)}" rel="noreferrer" download>Stáhnout přílohu</a></div>`
      : '<p class="muted">Příloha zatím není dostupná. Zkuste ji otevřít později.</p>'}</li>`).join("")}</ul>` : '<p class="empty">Tato zpráva nemá zpřístupněné přílohy.</p>';
    const subject = message.subject || "Datová zpráva";
    const content = `<h1>${escapeHtml(subject)}</h1><dl><dt>Odesílatel</dt><dd>${escapeHtml(message.sender_name || "Neuvedeno")}${message.sender_box_id ? ` <span class="muted">(DS ${escapeHtml(message.sender_box_id)})</span>` : ""}</dd><dt>Příjemce</dt><dd>${escapeHtml(message.recipient_name || "Neuvedeno")}${message.recipient_box_id ? ` <span class="muted">(DS ${escapeHtml(message.recipient_box_id)})</span>` : ""}</dd><dt>Přijato</dt><dd>${escapeHtml(formatTime(message.delivered_at || message.received_at))}</dd><dt>ID datové zprávy</dt><dd>${escapeHtml(message.isds_message_id || "Neuvedeno")}</dd></dl><h2>Přílohy (${files.length})</h2>${attachmentsHtml}<p class="foot">Odkaz je platný do ${escapeHtml(formatTime(resolved.grant.expires_at))} českého času. Zpřístupňuje pouze tuto zprávu a její přílohy.</p>`;
    return new Response(request.method === "HEAD" ? null : page(subject, content), { headers: responseHeaders("text/html; charset=utf-8") });
  } catch {
    // Do not log request URLs, bearer tokens, SQL, metadata or storage keys.
    return publicError(request, 503);
  }
}

function contentDisposition(fileName, inline) {
  const safe = String(fileName || "priloha").replace(/[\x00-\x1f\x7f/\\]/g, "_").slice(0, 180) || "priloha";
  const ascii = safe.normalize("NFKD").replace(/[^\x20-\x7e]/g, "_").replace(/[";]/g, "_");
  const utf8 = encodeURIComponent(safe).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** Streams only an attachment belonging to the exact message and token snapshot. */
export async function dataBoxDigestAttachmentResponse({ request, env, params }, { now } = {}) {
  if (!["GET", "HEAD"].includes(request.method)) return methodError(request);
  try {
    const resolved = await resolveGrant(env, params?.token, now);
    const attachmentId = params?.attachmentId;
    if (!resolved || typeof attachmentId !== "string" || !resolved.attachmentIds.has(attachmentId)) return publicError(request);
    const row = await resolved.db.prepare(`
      SELECT id, message_id, file_name, mime_type, size_bytes, storage_key, storage_status
      FROM data_box_plus_attachments WHERE id = ? AND message_id = ? LIMIT 1
    `).bind(attachmentId, resolved.message.id).first();
    if (!row) return publicError(request);
    if (!row.storage_key || row.storage_status !== "Stažená" || !env.SMART_ODPADY_DOCUMENTS) return publicError(request, 503);
    const bucket = env.SMART_ODPADY_DOCUMENTS;
    const object = request.method === "HEAD" ? await bucket.head(row.storage_key) : await bucket.get(row.storage_key);
    if (!object) return publicError(request, 503);
    const mime = safeMime(row.mime_type);
    const preview = new URL(request.url).searchParams.get("preview") === "1" && mime === "application/pdf";
    const activeContent = /(?:html|svg|xml|javascript|ecmascript)/i.test(mime);
    const headers = responseHeaders(activeContent ? "application/octet-stream" : mime);
    headers["Content-Disposition"] = contentDisposition(row.file_name, preview);
    headers["Content-Security-Policy"] = "default-src 'none'; sandbox allow-downloads; base-uri 'none'; frame-ancestors 'none'";
    if (Number.isSafeInteger(object.size) && object.size >= 0) headers["Content-Length"] = String(object.size);
    return new Response(request.method === "HEAD" ? null : object.body, { headers });
  } catch {
    return publicError(request, 503);
  }
}
