import { getMessagesDatabase } from "./databases.js";

export const NOTIFICATION_REVIEW_SCHEMA = `CREATE TABLE IF NOT EXISTS notification_reviews (
  notification_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  reviewed INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1)),
  note TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL CHECK (revision >= 1),
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (notification_id, user_id),
  FOREIGN KEY (notification_id) REFERENCES notification_logs(id) ON DELETE CASCADE
)`;

const MAX_BODY_BYTES = 16 * 1024;
const REVIEW_FIELDS = "notification_id, user_id, reviewed, note, revision, reviewed_at, created_at, updated_at";

export class NotificationReviewError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "NotificationReviewError";
    this.status = status;
  }
}

export function notificationReviewId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/.test(value)) {
    throw new NotificationReviewError("Neplatné ID oznámení.");
  }
  return value;
}

export function emptyNotificationReview(notificationId, userId) {
  return { notificationId, userId, reviewed: false, note: "", revision: 0, reviewedAt: "", createdAt: "", updatedAt: "" };
}

function reviewFromRow(row) {
  return {
    notificationId: row.notification_id,
    userId: row.user_id,
    reviewed: row.reviewed === 1,
    note: row.note,
    revision: Number(row.revision),
    reviewedAt: row.reviewed_at || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function missingReviewTable(error) {
  return /no such table:\s*(?:main\.)?notification_reviews\b/i.test(String(error?.message || ""));
}

async function requireNotification(db, id) {
  const notification = await db.prepare("SELECT id FROM notification_logs WHERE id = ?").bind(id).first();
  if (!notification) throw new NotificationReviewError("Oznámení nebylo nalezeno.", 404);
}

async function storedReview(db, id, userId) {
  try {
    const row = await db.prepare(`SELECT ${REVIEW_FIELDS} FROM notification_reviews WHERE notification_id = ? AND user_id = ?`)
      .bind(id, userId).first();
    return row ? reviewFromRow(row) : emptyNotificationReview(id, userId);
  } catch (error) {
    if (missingReviewTable(error)) return emptyNotificationReview(id, userId);
    throw error;
  }
}

export async function readNotificationReview(env, id, userId) {
  notificationReviewId(id);
  const db = getMessagesDatabase(env);
  await requireNotification(db, id);
  return storedReview(db, id, userId);
}

export async function notificationReviewsForUser(env, ids, userId) {
  const reviews = new Map();
  if (!userId || !ids.length) return reviews;
  const uniqueIds = [...new Set(ids)].slice(0, 100);
  const db = getMessagesDatabase(env);
  // D1 permits 100 bound values. Reserve one for the authenticated user.
  for (let start = 0; start < uniqueIds.length; start += 99) {
    const batch = uniqueIds.slice(start, start + 99);
    try {
      const result = await db.prepare(`SELECT ${REVIEW_FIELDS} FROM notification_reviews
        WHERE user_id = ? AND notification_id IN (${batch.map(() => "?").join(", ")})`)
        .bind(userId, ...batch).all();
      for (const row of result.results || []) reviews.set(row.notification_id, reviewFromRow(row));
    } catch (error) {
      if (missingReviewTable(error)) return reviews;
      throw error;
    }
  }
  return reviews;
}

export function validateNotificationReviewPatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new NotificationReviewError("Požadavek musí být JSON objekt.");
  }
  if (Object.keys(body).some((key) => !["expectedRevision", "reviewed", "note"].includes(key))) {
    throw new NotificationReviewError("Požadavek obsahuje nepovolené pole.");
  }
  if (!Object.hasOwn(body, "expectedRevision")) {
    throw new NotificationReviewError("Chybí expectedRevision. Nejdříve načtěte aktuální kontrolu.", 428);
  }
  if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || body.expectedRevision === Number.MAX_SAFE_INTEGER) {
    throw new NotificationReviewError("expectedRevision musí být nezáporné celé číslo v platném rozsahu.");
  }
  if (!Object.hasOwn(body, "reviewed") && !Object.hasOwn(body, "note")) {
    throw new NotificationReviewError("Uveďte reviewed nebo note.");
  }
  if (Object.hasOwn(body, "reviewed") && typeof body.reviewed !== "boolean") {
    throw new NotificationReviewError("reviewed musí být boolean.");
  }
  if (Object.hasOwn(body, "note") && (typeof body.note !== "string" || body.note.length > 2000 || body.note.includes("\0"))) {
    throw new NotificationReviewError("Poznámka musí být text do 2000 znaků bez nulového znaku.");
  }
  return body;
}

export async function readNotificationReviewPatch(request) {
  if (request.headers.get("Origin") !== new URL(request.url).origin || request.headers.get("Sec-Fetch-Site") === "cross-site") {
    throw new NotificationReviewError("Nepovolený původ požadavku.", 403);
  }
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("Content-Type") || "")) {
    throw new NotificationReviewError("Požadavek vyžaduje application/json.", 415);
  }
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > MAX_BODY_BYTES) throw new NotificationReviewError("Požadavek je příliš velký.", 413);
  if (!request.body) throw new NotificationReviewError("Chybí JSON požadavek.");
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new NotificationReviewError("Požadavek je příliš velký.", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  let body;
  try { body = JSON.parse(text); }
  catch { throw new NotificationReviewError("Neplatný JSON požadavek."); }
  return validateNotificationReviewPatch(body);
}

export async function updateNotificationReview(env, id, userId, body) {
  notificationReviewId(id);
  validateNotificationReviewPatch(body);
  const db = getMessagesDatabase(env);
  await requireNotification(db, id);
  const before = await storedReview(db, id, userId);
  if (before.revision !== body.expectedRevision) {
    throw new NotificationReviewError("Kontrola se mezitím změnila. Načtěte ji znovu.", 409);
  }
  const reviewed = Object.hasOwn(body, "reviewed") ? body.reviewed : before.reviewed;
  const note = Object.hasOwn(body, "note") ? body.note : before.note;
  const timestamp = new Date(Math.max(Date.now(), (Date.parse(before.updatedAt) || 0) + 1)).toISOString();
  const reviewedAt = reviewed ? before.reviewedAt || timestamp : null;
  // Reads never perform DDL. Create only for a validated, authorized write to an
  // existing notification. This schema is identical to migration 0011.
  await db.prepare(NOTIFICATION_REVIEW_SCHEMA).run();
  let row;
  if (body.expectedRevision === 0) {
    row = await db.prepare(`INSERT INTO notification_reviews (${REVIEW_FIELDS}) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT (notification_id, user_id) DO NOTHING RETURNING ${REVIEW_FIELDS}`)
      .bind(id, userId, reviewed ? 1 : 0, note, reviewedAt, timestamp, timestamp).first();
  } else {
    row = await db.prepare(`UPDATE notification_reviews SET reviewed = ?, note = ?, revision = revision + 1,
      reviewed_at = ?, updated_at = ? WHERE notification_id = ? AND user_id = ? AND revision = ?
      RETURNING ${REVIEW_FIELDS}`)
      .bind(reviewed ? 1 : 0, note, reviewedAt, timestamp, id, userId, body.expectedRevision).first();
  }
  if (!row) throw new NotificationReviewError("Kontrola se mezitím změnila. Načtěte ji znovu.", 409);
  return reviewFromRow(row);
}
