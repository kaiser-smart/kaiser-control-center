import { currentUser, getUsers, json } from "./auth.js";
import { getMessagesDatabase } from "./databases.js";
import { hasPermission, isUserActive } from "../../src/permissions.js";

const MAX_BODY_BYTES = 16 * 1024;
const REVIEW_EVENT = "unmatched_reply_review_updated";
const COLUMNS = `id, communication_message_id, channel,
  substr(from_address, 1, 320) AS from_address, substr(to_address, 1, 320) AS to_address,
  substr(subject, 1, 500) AS subject, substr(body_preview, 1, 2000) AS body_preview,
  received_at, status, assigned_to_user_id, assigned_to_name,
  substr(reason, 1, 500) AS reason, created_at, updated_at`;

class CommunicationReviewError extends Error {
  constructor(message, status = 400, code = "communication_review_invalid") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const fail = (message, status, code) => { throw new CommunicationReviewError(message, status, code); };

export function communicationReviewError(error) {
  const known = error instanceof CommunicationReviewError || error?.name === "DatabaseBindingError" || error?.name === "UserStoreError";
  return json({ error: known ? error.message : "Kontrolu odpovědi se nepodařilo načíst nebo uložit.",
    code: known ? error.code : "communication_review_failed" }, known ? error.status : 500);
}

export async function requireCommunicationReviewUser(env, request, write = false) {
  const user = await currentUser(env, request, { strict: true });
  if (!user) fail("Nepřihlášeno.", 401, "unauthorized");
  if (!hasPermission(user, "settings", "view") || (write && !hasPermission(user, "settings", "manage"))) {
    fail("Nemáte oprávnění ke kontrole komunikačních odpovědí.", 403, "forbidden");
  }
  return user;
}

function identifier(value) {
  if (typeof value !== "string" || !value || value.length > 200 || /[\s\x00-\x1f\x7f/\\?#%]/u.test(value)) {
    fail("Neplatné ID odpovědi.");
  }
  return value;
}

export async function readCommunicationReviewJson(request) {
  if (request.headers.get("Origin") !== new URL(request.url).origin || request.headers.get("Sec-Fetch-Site") === "cross-site") {
    fail("Požadavek musí pocházet ze stejné aplikace.", 403, "invalid_origin");
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") || "")) {
    fail("Požadavek musí obsahovat JSON.", 415, "unsupported_media_type");
  }
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY_BYTES) fail("Požadavek je příliš velký.", 413);
  const reader = request.body?.getReader();
  if (!reader) fail("Chybí tělo požadavku.");
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) { await reader.cancel(); fail("Požadavek je příliš velký.", 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { fail("Tělo požadavku není platný JSON."); }
}

function itemFromRow(row) {
  return {
    id: row.id, communicationMessageId: row.communication_message_id || "", channel: row.channel,
    fromAddress: row.from_address || "", toAddress: row.to_address || "", subject: row.subject || "",
    bodyPreview: row.body_preview || "", receivedAt: row.received_at, status: row.status,
    assignedToUserId: row.assigned_to_user_id || null, assignedToName: row.assigned_to_name || "",
    reason: row.reason || "", createdAt: row.created_at, updatedAt: row.updated_at
  };
}

async function replyRow(db, id) {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM communication_unmatched_replies WHERE id = ?`).bind(identifier(id)).first();
  if (!row) fail("Nespárovaná odpověď nebyla nalezena.", 404, "not_found");
  return row;
}

export async function listUnmatchedReplies(env, params) {
  const allowed = new Set(["status", "limit", "offset"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) fail("Neplatný filtr odpovědí.");
  const status = params.get("status") ?? "manual_queue";
  if (!["manual_queue", "reviewed", "all"].includes(status)) fail("Neplatný stav odpovědí.");
  const integer = (key, fallback, min, max) => {
    const raw = params.get(key);
    if (raw === null) return fallback;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min || Number(raw) > max) fail("Neplatné stránkování.");
    return Number(raw);
  };
  const limit = integer("limit", 50, 1, 100), offset = integer("offset", 0, 0, 100000);
  const db = getMessagesDatabase(env);
  const where = status === "all" ? "" : " WHERE status = ?";
  const values = status === "all" ? [] : [status];
  const [{ results = [] }, count] = await Promise.all([
    db.prepare(`SELECT ${COLUMNS} FROM communication_unmatched_replies${where} ORDER BY received_at DESC, id DESC LIMIT ? OFFSET ?`).bind(...values, limit, offset).all(),
    db.prepare(`SELECT COUNT(*) AS total FROM communication_unmatched_replies${where}`).bind(...values).first()
  ]);
  const total = Number(count?.total || 0);
  return { items: results.map(itemFromRow), total, limit, offset,
    nextOffset: results.length && offset + results.length < total ? offset + results.length : null };
}

export async function getUnmatchedReply(env, id) {
  const db = getMessagesDatabase(env), row = await replyRow(db, id);
  const event = await db.prepare(`SELECT id, raw_payload, created_at FROM communication_events
    WHERE event_type = ? AND module_key = 'communication' AND entity_type = 'unmatched_reply'
      AND entity_id = ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1`)
    .bind(REVIEW_EVENT, id, row.updated_at).first();
  let lastReview = null;
  if (event) {
    let payload = {};
    try { payload = JSON.parse(event.raw_payload || "{}"); } catch { /* Older malformed audit must not expose raw data. */ }
    const text = (value, max) => typeof value === "string" ? value.slice(0, max) : "";
    lastReview = { auditId: event.id, note: text(payload?.note, 2000), actorUserId: text(payload?.actorUserId, 200),
      actorName: text(payload?.actorName, 200), createdAt: event.created_at };
  }
  return { item: { ...itemFromRow(row), lastReview } };
}

function validatePatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("Požadavek musí být objekt.");
  const allowed = new Set(["expectedUpdatedAt", "assignedToUserId", "status", "note"]);
  if (Object.keys(body).some(key => !allowed.has(key))) fail("Požadavek obsahuje nepovolené pole.");
  if (!Object.hasOwn(body, "expectedUpdatedAt")) fail("Nejprve načtěte aktuální odpověď včetně updatedAt.", 428, "revision_required");
  if (typeof body.expectedUpdatedAt !== "string" || !body.expectedUpdatedAt || body.expectedUpdatedAt.length > 100) fail("Neplatná očekávaná verze.");
  if (Object.hasOwn(body, "status") && !["manual_queue", "reviewed"].includes(body.status)) fail("Neplatný stav kontroly.");
  if (Object.hasOwn(body, "assignedToUserId") && body.assignedToUserId !== null) identifier(body.assignedToUserId);
  if (Object.hasOwn(body, "note") && (typeof body.note !== "string" || body.note.length > 2000 || body.note.includes("\0"))) fail("Poznámka musí mít nejvýše 2000 znaků.");
}

export async function updateUnmatchedReply(env, request, id, body) {
  validatePatch(body);
  const db = getMessagesDatabase(env), row = await replyRow(db, id), before = itemFromRow(row);
  if (body.expectedUpdatedAt !== before.updatedAt) fail("Odpověď mezitím změnil jiný uživatel. Načtěte ji znovu.", 409, "revision_conflict");
  const status = body.status ?? before.status;
  const note = (body.note || "").trim();
  if (status === "reviewed" && before.status !== "reviewed" && !note) fail("Posouzení odpovědi vyžaduje poznámku.");
  let assignedToUserId = before.assignedToUserId, assignedToName = before.assignedToName;
  if (Object.hasOwn(body, "assignedToUserId")) {
    assignedToUserId = body.assignedToUserId;
    if (assignedToUserId === null) assignedToName = "";
    else {
      const users = await getUsers(env, { strict: true });
      const assignee = users.find(user => user.id === assignedToUserId && isUserActive(user));
      if (!assignee) fail("Vybraný kolega není aktivní uživatel.");
      assignedToName = String(assignee.name || "").slice(0, 200);
    }
  }
  if (status === before.status && assignedToUserId === before.assignedToUserId && assignedToName === before.assignedToName && !note) fail("Požadavek neobsahuje žádnou změnu.");
  // Recheck the live directory after body/record/assignee reads, immediately before mutation.
  const actor = await requireCommunicationReviewUser(env, request, true);
  const previousTime = Date.parse(before.updatedAt);
  if (!Number.isFinite(previousTime)) fail("Uložená verze odpovědi není platná.", 500, "invalid_stored_revision");
  const updatedAt = new Date(Math.max(Date.now(), previousTime + 1)).toISOString();
  const auditId = `comm-review-${crypto.randomUUID()}`;
  const audit = { actorUserId: actor.id, actorName: actor.name, note,
    before: { status: before.status, assignedToUserId: before.assignedToUserId, assignedToName: before.assignedToName, updatedAt: before.updatedAt },
    after: { status, assignedToUserId, assignedToName, updatedAt } };
  // D1 batch is atomic. changes() binds the audit insertion to the preceding successful CAS.
  const result = await db.batch([
    db.prepare(`UPDATE communication_unmatched_replies SET status = ?, assigned_to_user_id = ?, assigned_to_name = ?, updated_at = ?
      WHERE id = ? AND updated_at = ?`).bind(status, assignedToUserId, assignedToName || null, updatedAt, id, before.updatedAt),
    db.prepare(`INSERT INTO communication_events (id, event_type, channel, module_key, entity_type, entity_id,
      communication_message_id, status, detail, raw_payload, created_at)
      SELECT ?, ?, ?, 'communication', 'unmatched_reply', ?, ?, ?, ?, ?, ? WHERE changes() = 1`)
      .bind(auditId, REVIEW_EVENT, row.channel, id, row.communication_message_id, status,
        "Ruční kontrola nespárované odpovědi.", JSON.stringify(audit), updatedAt)
  ]);
  if (Number(result[0]?.meta?.changes || 0) !== 1) fail("Odpověď mezitím změnil jiný uživatel. Načtěte ji znovu.", 409, "revision_conflict");
  return { ...await getUnmatchedReply(env, id), auditId };
}
