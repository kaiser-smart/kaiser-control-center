import { getMessagesDatabase } from "./databases.js";
import {
  DataBoxDailyDigestError, dataBoxDigestDeliveryConfig, dataBoxDigestRecipientsHash,
  readDataBoxDigestSnapshot, prepareDataBoxDigestDelivery, sendDataBoxDigestToProvider,
  recordDataBoxDigestDeliveryOutcome
} from "./data-box-daily-digest.js";
import { dataBoxDigestWindow, dataBoxDigestPeriodLabel } from "./data-box-digest-window.js";
import { revokeDataBoxDigestLinksForRun } from "./data-box-digest-links.js";
import { DATA_BOX_DIGEST_RESENDS_SCHEMA } from "./data-box-digest-resend-schema.js";

const LEASE_MS = 10 * 60_000;
const MAX_ATTEMPTS = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCE_ID = /^ds-digest-\d{4}-\d{2}-\d{2}$/;
const changes = (result) => Number(result?.meta?.changes || 0);
const attemptId = (run) => `${run.id}:${run.claim_owner}`;

function failure(code, message, status = 409) {
  return new DataBoxDailyDigestError(code, message, { status, retryable: false });
}

export function dataBoxDigestResendRequestId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw failure("digest_resend_request_invalid", "Neplatné ID požadavku.", 400);
  return value.toLowerCase();
}

function inputValue(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).length !== 3 || !Object.keys(input).every((key) => ["requestId", "sourceRunId", "confirmed"].includes(key))
    || input.confirmed !== true || typeof input.sourceRunId !== "string" || !SOURCE_ID.test(input.sourceRunId)) {
    throw failure("digest_resend_confirmation_invalid", "Potvrďte opětovné odeslání zobrazeného denního přehledu.", 400);
  }
  return { requestId: dataBoxDigestResendRequestId(input.requestId), sourceRunId: input.sourceRunId };
}

function missingOwnTable(error) {
  return [error?.message, error?.cause?.message].some((value) =>
    /\bno such table:\s*(?:main\.)?data_box_daily_digest_resends(?:\s|:|$)/i.test(String(value || ""))
  );
}

async function findRequest(db, { requestId, sourceRunId } = {}) {
  try {
    const byId = requestId ? await db.prepare("SELECT * FROM data_box_daily_digest_resends WHERE request_id = ?").bind(requestId).first() : null;
    const row = byId || (sourceRunId ? await db.prepare("SELECT * FROM data_box_daily_digest_resends WHERE source_run_id = ?").bind(sourceRunId).first() : null);
    return { row, schemaMissing: false };
  } catch (error) {
    if (missingOwnTable(error)) return { row: null, schemaMissing: true };
    throw error;
  }
}

function canRetry(run, now) {
  return !run.send_started_at && run.attempt_count < MAX_ATTEMPTS
    && ((run.status === "failed" && run.retryable === 1)
      || (run.status === "composing" && Date.parse(run.lease_until) <= now.getTime()));
}

function publicRequest(run, now, extra = {}) {
  if (!run) return null;
  return {
    requestId: run.request_id, runId: run.id, sourceRunId: run.source_run_id,
    status: run.status, attemptCount: run.attempt_count,
    providerAccepted: run.status === "accepted", deliveryConfirmed: false,
    canRetry: canRetry(run, now), requiresReview: run.status === "sending" || run.status === "unknown",
    mailboxCount: run.mailbox_count, messageCount: run.message_count, warningCount: run.warning_count,
    attachmentCount: run.attachment_count, unavailableAttachmentCount: run.unavailable_attachment_count,
    errorCode: run.error_code || null, createdAt: run.created_at, completedAt: run.completed_at || null,
    ...extra
  };
}

function sourceWindow(source, now) {
  const window = dataBoxDigestWindow(now);
  if (!source || source.status !== "accepted") throw failure("digest_resend_source_unavailable", "Dnešní původní přehled nemá potvrzené přijetí odesílací službou.");
  if (source.id !== `ds-digest-${window.runDate}` || source.run_date !== window.runDate || window.weekday < 1 || window.weekday > 5) {
    throw failure("digest_resend_source_not_today", "Opakovaně lze odeslat pouze dnešní přehled.");
  }
  if (source.period_start !== window.periodStart || source.period_end !== window.periodEnd) {
    throw failure("digest_resend_period_invalid", "Období původního přehledu nelze bezpečně ověřit.");
  }
  return { ...window, periodStart: source.period_start, periodEnd: source.period_end };
}

function settingsForResend(env) {
  if (String(env.DATA_BOX_DAILY_DIGEST_ENABLED || "").toLowerCase() !== "true") {
    throw failure("digest_resend_disabled", "Odesílání denního přehledu je vypnuté.");
  }
  return dataBoxDigestDeliveryConfig(env);
}

async function validateRecipients(settings, source) {
  const hash = await dataBoxDigestRecipientsHash(settings.to);
  if (source.recipients_hash !== hash || source.recipient_count !== 5) {
    throw failure("digest_resend_recipients_changed", "Seznam příjemců se liší od původního přehledu; opakované odeslání je zablokované.");
  }
  return hash;
}

/** Review/status only: never creates schema, grants, audit rows or provider calls. */
export async function dataBoxDigestResendReview(env, { now = new Date(), requestId } = {}) {
  now = new Date(now);
  if (requestId !== undefined) requestId = dataBoxDigestResendRequestId(requestId);
  const db = getMessagesDatabase(env, { required: true });
  const todayId = `ds-digest-${dataBoxDigestWindow(now).runDate}`;
  const found = await findRequest(db, { requestId, sourceRunId: todayId });
  const source = await db.prepare("SELECT * FROM data_box_daily_digest_runs WHERE id = ?").bind(found.row?.source_run_id || todayId).first();
  const request = publicRequest(found.row, now);
  let settings;
  let window;
  let blocked;
  try {
    window = sourceWindow(source, now);
    settings = settingsForResend(env);
    await validateRecipients(settings, source);
  } catch (error) {
    if (!(error instanceof DataBoxDailyDigestError)) throw error;
    blocked = error;
  }
  let review = null;
  if (!blocked && !requestId && (!request || request.canRetry)) {
    const snapshot = await readDataBoxDigestSnapshot(env, window, now, async () => {});
    review = { messageCount: snapshot.messages.length, mailboxCount: snapshot.groups.length, warnings: snapshot.warnings };
  }
  const periodLabel = window ? dataBoxDigestPeriodLabel(window) : null;
  const ready = !blocked && (!request || request.canRetry);
  return {
    ready,
    code: blocked?.code || (!ready ? "digest_resend_already_requested" : null),
    message: blocked?.message || (ready
      ? "Pro tento denní běh lze jednou ručně potvrdit opětovné odeslání stejným pěti příjemcům."
      : "Opakované odeslání už má vlastní záznam. Další odeslání je zablokované; lze ověřit jeho stav."),
    source: source ? {
      id: source.id, runDate: source.run_date, periodStart: source.period_start, periodEnd: source.period_end,
      periodLabel, subject: periodLabel ? `Datové schránky · ${periodLabel}${review?.warnings.length ? " · neúplný přehled" : ""}` : null,
      originalMessageCount: source.message_count
    } : null,
    sender: settings ? { email: settings.identity.fromEmail, name: settings.identity.fromName, replyTo: settings.identity.replyTo } : null,
    recipients: settings?.to || [], review, request
  };
}

async function claimRequest(db, input, source, recipientHash, actorId, now) {
  const owner = crypto.randomUUID();
  const id = `ds-digest-resend-${input.requestId}`;
  const lease = new Date(now.getTime() + LEASE_MS).toISOString();
  const inserted = await db.prepare(`
    INSERT INTO data_box_daily_digest_resends
      (id, request_id, source_run_id, run_date, period_start, period_end,
       requested_by_user_id, last_requested_by_user_id, status, claim_owner,
       lease_until, recipients_hash, recipient_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'composing', ?, ?, ?, 5, ?, ?)
    ON CONFLICT DO NOTHING
  `).bind(id, input.requestId, source.id, source.run_date, source.period_start, source.period_end,
    actorId, actorId, owner, lease, recipientHash, now.toISOString(), now.toISOString()).run();
  let { row: run } = await findRequest(db, input);
  if (!run) throw failure("digest_resend_claim_missing", "Požadavek se nepodařilo bezpečně uložit.", 503);
  if (run.source_run_id !== source.id) throw failure("digest_resend_request_conflict", "Toto ID požadavku už patří jinému přehledu.");
  if (changes(inserted) === 1) return { run, claimed: run.claim_owner === owner && run.request_id === input.requestId };
  if (run.request_id !== input.requestId || run.recipients_hash !== recipientHash || !canRetry(run, now)) return { run, claimed: false };
  const previousAttemptId = attemptId(run);
  const claimed = await db.prepare(`
    UPDATE data_box_daily_digest_resends
    SET status = 'composing', claim_owner = ?, lease_until = ?, attempt_count = attempt_count + 1,
        retryable = 0, error_code = NULL, audit_id = NULL, completed_at = NULL,
        last_requested_by_user_id = ?, updated_at = ?
    WHERE id = ? AND request_id = ? AND claim_owner = ? AND send_started_at IS NULL AND attempt_count < ?
      AND ((status = 'failed' AND retryable = 1) OR (status = 'composing' AND lease_until <= ?))
  `).bind(owner, lease, actorId, now.toISOString(), run.id, input.requestId, run.claim_owner, MAX_ATTEMPTS, now.toISOString()).run();
  if (changes(claimed) !== 1) return { run, claimed: false };
  run = await db.prepare("SELECT * FROM data_box_daily_digest_resends WHERE id = ?").bind(id).first();
  return { run, claimed: Boolean(run && run.claim_owner === owner), previousAttemptId };
}

async function keepLease(db, run, now) {
  const saved = await db.prepare(`
    UPDATE data_box_daily_digest_resends SET lease_until = ?, updated_at = ?
    WHERE id = ? AND claim_owner = ? AND status = 'composing' AND lease_until > ?
  `).bind(new Date(now.getTime() + LEASE_MS).toISOString(), now.toISOString(), run.id, run.claim_owner, now.toISOString()).run();
  if (changes(saved) !== 1) throw failure("digest_resend_claim_lost", "Přípravu převzal jiný požadavek.");
}

/** Called only after same-origin, current manage permission and explicit confirmation. */
export async function runDataBoxDigestResend(env, actor, value, options = {}) {
  const input = inputValue(value);
  const actorId = typeof actor?.id === "string" ? actor.id.trim() : "";
  if (!actorId) throw failure("digest_resend_actor_missing", "Chybí ověřený uživatel.", 403);
  const clock = options.clock || (() => options.now === undefined ? new Date() : new Date(options.now));
  const now = clock();
  const settings = settingsForResend(env);
  const db = getMessagesDatabase(env, { required: true });
  const source = await db.prepare("SELECT * FROM data_box_daily_digest_runs WHERE id = ?").bind(input.sourceRunId).first();
  const window = sourceWindow(source, now);
  const recipientHash = await validateRecipients(settings, source);
  const found = await findRequest(db, input);
  if (found.schemaMissing) {
    // Existing module bootstrap convention, narrowed to this authorized POST,
    // this exact missing table, and the same CREATE as the checked-in migration.
    await db.prepare(DATA_BOX_DIGEST_RESENDS_SCHEMA).run();
  }
  const claimed = await claimRequest(db, input, source, recipientHash, actorId, now);
  if (!claimed.claimed) return publicRequest(claimed.run, now, { duplicatePrevented: true });
  const run = claimed.run;
  let audit;
  let sendMarked = false;
  try {
    if (claimed.previousAttemptId) await revokeDataBoxDigestLinksForRun(env, claimed.previousAttemptId, { now: clock(), actorId });
    const heartbeat = () => keepLease(db, run, clock());
    const prepared = await prepareDataBoxDigestDelivery(env, {
      window, settings, run, now, clock, heartbeat, entityType: "daily-digest-resend",
      metadata: { sourceRunId: source.id, requestId: input.requestId, requestedByUserId: actorId }
    });
    const { snapshot, email, attachmentCount, unavailableAttachmentCount } = prepared;
    audit = prepared.audit;
    const markedAt = clock();
    if (dataBoxDigestWindow(markedAt).runDate !== source.run_date) throw failure("digest_resend_day_elapsed", "Den původního přehledu mezitím skončil.");
    const marked = await db.prepare(`
      UPDATE data_box_daily_digest_resends
      SET status = 'sending', send_started_at = ?, updated_at = ?, lease_until = NULL,
          mailbox_count = ?, message_count = ?, warning_count = ?, attachment_count = ?, unavailable_attachment_count = ?, audit_id = ?
      WHERE id = ? AND claim_owner = ? AND status = 'composing' AND lease_until > ? AND send_started_at IS NULL
    `).bind(markedAt.toISOString(), markedAt.toISOString(), snapshot.groups.length, email.messageCount,
      snapshot.warnings.length, attachmentCount, unavailableAttachmentCount, audit.auditId,
      run.id, run.claim_owner, markedAt.toISOString()).run();
    if (changes(marked) !== 1) throw failure("digest_resend_claim_lost", "Požadavek už nemá oprávnění odeslat přehled.");
    sendMarked = true;
    Object.assign(run, { status: "sending", send_started_at: markedAt.toISOString(), mailbox_count: snapshot.groups.length,
      message_count: email.messageCount, warning_count: snapshot.warnings.length, attachment_count: attachmentCount,
      unavailable_attachment_count: unavailableAttachmentCount });
    const outcome = await sendDataBoxDigestToProvider(settings, email, audit, options.fetchImpl || fetch);
    const completedAt = clock().toISOString();
    let statePersisted = true;
    try {
      const saved = await db.prepare(`
        UPDATE data_box_daily_digest_resends
        SET status = ?, provider_http_status = ?, provider_message_id = ?, error_code = ?,
            accepted_at = ?, completed_at = ?, updated_at = ?, retryable = 0
        WHERE id = ? AND claim_owner = ? AND status = 'sending'
      `).bind(outcome.status, outcome.httpStatus || null, outcome.providerMessageId || null, outcome.errorCode || null,
        outcome.status === "accepted" ? completedAt : null, completedAt, completedAt, run.id, run.claim_owner).run();
      statePersisted = changes(saved) === 1;
    } catch { statePersisted = false; }
    let auditPersisted = true;
    try { await recordDataBoxDigestDeliveryOutcome(db, audit, run, outcome, clock()); } catch { auditPersisted = false; }
    if (outcome.status === "failed") {
      try { await revokeDataBoxDigestLinksForRun(env, attemptId(run), { now: clock(), actorId }); } catch { /* Grants still expire. */ }
    }
    return publicRequest({ ...run, status: statePersisted ? outcome.status : "sending", error_code: outcome.errorCode,
      completed_at: statePersisted ? completedAt : null }, clock(), {
      providerAccepted: outcome.status === "accepted", statePersisted, auditPersisted,
      requiresReview: !statePersisted || !auditPersisted || outcome.status === "unknown"
    });
  } catch (error) {
    if (sendMarked) return publicRequest({ ...run, status: "unknown" }, clock(), { requiresReview: true, errorCode: "digest_provider_uncertain" });
    const code = error instanceof DataBoxDailyDigestError ? error.code : "digest_resend_preparation_failed";
    const retryable = error instanceof DataBoxDailyDigestError ? error.retryable : true;
    let failedSaved = false;
    const failedAt = clock();
    try {
      const saved = await db.prepare(`
        UPDATE data_box_daily_digest_resends
        SET status = 'failed', error_code = ?, retryable = ?, lease_until = NULL, completed_at = ?, updated_at = ?
        WHERE id = ? AND claim_owner = ? AND status = 'composing' AND send_started_at IS NULL
      `).bind(code, retryable ? 1 : 0, failedAt.toISOString(), failedAt.toISOString(), run.id, run.claim_owner).run();
      failedSaved = changes(saved) === 1;
    } catch { /* A missing state acknowledgement cannot authorize another send. */ }
    try { await revokeDataBoxDigestLinksForRun(env, attemptId(run), { now: clock(), actorId }); } catch { /* Never log bearer URLs. */ }
    if (audit) {
      try { await recordDataBoxDigestDeliveryOutcome(db, audit, run, { status: "failed", errorCode: code }, clock()); } catch { /* Preserve original failure. */ }
    }
    return publicRequest({ ...run, status: failedSaved ? "failed" : "composing", retryable: failedSaved && retryable ? 1 : 0,
      error_code: code, completed_at: failedSaved ? failedAt.toISOString() : null }, clock(), { requiresReview: !failedSaved });
  }
}
