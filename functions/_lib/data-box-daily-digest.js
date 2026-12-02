import { getCoreDatabase, getMessagesDatabase } from "./databases.js";
import { communicationEmailIdentity, createOutgoingCommunicationAudit, communicationHeaders } from "./communication-store.js";
import { issueDataBoxDigestLink, revokeDataBoxDigestLinksForRun } from "./data-box-digest-links.js";
import { DATA_BOX_DIGEST_FROM_NAME, renderDataBoxDigestEmail } from "./data-box-digest-email.js";
import { dataBoxDigestWindow, nextDataBoxDigestRun } from "./data-box-digest-window.js";

const PAGE_SIZE = 200;
const LEASE_MS = 10 * 60_000;
const RETRY_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;
const MAX_SYNC_AGE_MS = 45 * 60_000;
const MAX_EMAIL_BYTES = 8 * 1024 * 1024;
const RECEIPT_SQL = "COALESCE(NULLIF(delivered_at, ''), NULLIF(received_at, ''))";
const RECEIVED_WINDOW_SQL = `direction = 'received' AND julianday(${RECEIPT_SQL}) >= julianday(?) AND julianday(${RECEIPT_SQL}) < julianday(?)`;
const encoder = new TextEncoder();

export class DataBoxDailyDigestError extends Error {
  constructor(code, message, { status = 503, retryable = true } = {}) {
    super(message);
    this.name = "DataBoxDailyDigestError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function enabled(value) {
  return String(value || "").toLowerCase() === "true";
}

function timestamp(value) {
  const raw = String(value || "").trim();
  if (!raw) return NaN;
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(" ", "T")}Z` : raw);
}

function recipients(value) {
  const result = String(value || "").split(/[,;\n]/).map((item) => item.trim().toLowerCase()).filter(Boolean);
  const valid = result.every((item) => item.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@kaiserservis\.cz$/.test(item) && !item.startsWith(".") && !item.includes(".@") && !item.includes(".."));
  if (result.length !== 5 || new Set(result).size !== 5 || !valid) {
    throw new DataBoxDailyDigestError("digest_recipients_invalid", "Nastavte přesně pět různých schválených adres příjemců.", { retryable: false });
  }
  return result;
}

function config(env) {
  const to = recipients(env.DATA_BOX_DAILY_DIGEST_RECIPIENTS);
  const apiKey = String(env.SENDGRID_API_KEY || env.EMAIL_API_KEY || "").trim();
  const provider = String(env.EMAIL_PROVIDER || (apiKey ? "sendgrid" : "")).toLowerCase();
  if (!apiKey || provider !== "sendgrid") throw new DataBoxDailyDigestError("digest_provider_missing", "Odesílání denního přehledu není nastavené.", { retryable: false });
  if (!enabled(env.DATA_BOX_DIGEST_LINKS_ENABLED)) throw new DataBoxDailyDigestError("digest_links_disabled", "Přímé odkazy denního přehledu nejsou zapnuté.", { retryable: false });
  const ttlDays = env.DATA_BOX_DAILY_DIGEST_LINK_TTL_DAYS === undefined ? 30 : Number(env.DATA_BOX_DAILY_DIGEST_LINK_TTL_DAYS);
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 90) throw new DataBoxDailyDigestError("digest_link_ttl_invalid", "Platnost přímých odkazů musí být 1 až 90 dní.", { retryable: false });
  const identity = communicationEmailIdentity(env);
  return { to, apiKey, ttlDays, identity: { ...identity, fromName: DATA_BOX_DIGEST_FROM_NAME } };
}

async function hashRecipients(to) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode([...to].sort().join("\n")));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function changes(result) {
  return Number(result?.meta?.changes || 0);
}

function attemptId(run) {
  return `${run.id}:${run.claim_owner}`;
}

function resultFromRun(run, extra = {}) {
  return {
    runId: run.id,
    runDate: run.run_date,
    status: run.status,
    mailboxCount: run.mailbox_count,
    messageCount: run.message_count,
    warningCount: run.warning_count,
    attachmentCount: run.attachment_count,
    unavailableAttachmentCount: run.unavailable_attachment_count,
    providerAccepted: run.status === "accepted",
    deliveryConfirmed: false,
    requiresReview: run.status === "sending" || run.status === "unknown",
    ...extra
  };
}

async function claimRun(db, window, recipientHash, now) {
  const owner = crypto.randomUUID();
  const id = `ds-digest-${window.runDate}`;
  const lease = new Date(now.getTime() + LEASE_MS).toISOString();
  const inserted = await db.prepare(`
    INSERT INTO data_box_daily_digest_runs
      (id, run_date, period_start, period_end, status, claim_owner, lease_until,
       recipients_hash, recipient_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'composing', ?, ?, ?, 5, ?, ?)
    ON CONFLICT(run_date) DO NOTHING
  `).bind(id, window.runDate, window.periodStart, window.periodEnd, owner, lease, recipientHash, now.toISOString(), now.toISOString()).run();
  let run = await db.prepare("SELECT * FROM data_box_daily_digest_runs WHERE run_date = ?").bind(window.runDate).first();
  if (!run) throw new DataBoxDailyDigestError("digest_claim_missing", "Běh denního přehledu se nepodařilo uložit.");
  if (changes(inserted) === 1) return { run, claimed: run.claim_owner === owner };
  if (run.recipients_hash !== recipientHash) return { run, claimed: false, reason: "configuration_changed" };
  const previousAttemptId = attemptId(run);
  const reclaimed = await db.prepare(`
    UPDATE data_box_daily_digest_runs
    SET status = 'composing', claim_owner = ?, lease_until = ?, attempt_count = attempt_count + 1,
        retryable = 0, retry_after = NULL, error_code = NULL, audit_id = NULL, updated_at = ?
    WHERE id = ? AND claim_owner = ? AND attempt_count < ? AND send_started_at IS NULL
      AND ((status = 'composing' AND lease_until <= ?) OR
           (status = 'failed' AND retryable = 1 AND retry_after <= ?))
  `).bind(owner, lease, now.toISOString(), run.id, run.claim_owner, MAX_ATTEMPTS, now.toISOString(), now.toISOString()).run();
  if (changes(reclaimed) !== 1) return { run, claimed: false };
  run = await db.prepare("SELECT * FROM data_box_daily_digest_runs WHERE id = ?").bind(id).first();
  return { run, claimed: Boolean(run && run.claim_owner === owner), previousAttemptId };
}

async function keepLease(db, run, now) {
  const result = await db.prepare(`
    UPDATE data_box_daily_digest_runs SET lease_until = ?, updated_at = ?
    WHERE id = ? AND claim_owner = ? AND status = 'composing' AND lease_until > ?
  `).bind(new Date(now.getTime() + LEASE_MS).toISOString(), now.toISOString(), run.id, run.claim_owner, now.toISOString()).run();
  if (changes(result) !== 1) throw new DataBoxDailyDigestError("digest_claim_lost", "Běh denního přehledu převzalo jiné zpracování.", { retryable: false });
}

async function readSnapshot(env, window, now, heartbeat) {
  const core = getCoreDatabase(env, { required: true });
  const db = getMessagesDatabase(env, { required: true });
  const mailboxResult = await core.prepare(`
    SELECT id, name, company, isds_id, slot, connection_status, last_sync_at, last_sync_status
    FROM data_box_plus_mailboxes ORDER BY slot, name, id
  `).all();
  const mailboxes = mailboxResult.results || [];
  if (!mailboxes.length) throw new DataBoxDailyDigestError("digest_no_mailboxes", "Seznam datových schránek je prázdný; nulový počet zpráv nelze potvrdit.");
  const warnings = [];
  const groups = mailboxes.map((mailbox) => {
    const synced = timestamp(mailbox.last_sync_at);
    const verified = Boolean(mailbox.isds_id) && mailbox.connection_status === "ready" && mailbox.last_sync_status === "success"
      && Number.isFinite(synced) && synced >= Date.parse(window.periodEnd)
      && synced <= now.getTime() + 60_000 && now.getTime() - synced <= MAX_SYNC_AGE_MS;
    const name = mailbox.name || mailbox.company || mailbox.id;
    if (!verified) warnings.push(`${name}: chybí úspěšné načtení schránky v posledních 45 minutách.`);
    return { id: mailbox.id, name, verified, messages: [] };
  });
  const groupMap = new Map(groups.map((group) => [group.id, group]));
  const invalid = await db.prepare(`
    SELECT mailbox_id, COUNT(*) AS count FROM data_box_plus_messages
    WHERE direction = 'received' AND julianday(${RECEIPT_SQL}) IS NULL GROUP BY mailbox_id
  `).all();
  for (const row of invalid.results || []) {
    const group = groupMap.get(row.mailbox_id);
    if (!group) throw new DataBoxDailyDigestError("digest_unknown_mailbox", "Uložené zprávy odkazují na schránku, která není v seznamu.");
    group.verified = false;
    warnings.push(`${group.name}: u ${row.count} uložených zpráv chybí platné datum přijetí; nelze je zařadit do období.`);
  }
  const countQuery = () => db.prepare(`SELECT COUNT(*) AS count FROM data_box_plus_messages WHERE ${RECEIVED_WINDOW_SQL}`).bind(window.periodStart, window.periodEnd).first();
  const expected = Number((await countQuery()).count);
  const messages = [];
  let cursor = "";
  while (true) {
    const page = await db.prepare(`
      SELECT id, mailbox_id, isds_message_id, sender_name, subject, ${RECEIPT_SQL} AS receipt_at
      FROM data_box_plus_messages WHERE ${RECEIVED_WINDOW_SQL} AND id > ?
      ORDER BY id LIMIT ?
    `).bind(window.periodStart, window.periodEnd, cursor, PAGE_SIZE).all();
    const rows = page.results || [];
    for (const message of rows) {
      if (!groupMap.has(message.mailbox_id)) throw new DataBoxDailyDigestError("digest_unknown_mailbox", "Přijatá zpráva odkazuje na schránku, která není v seznamu.");
      messages.push(message);
    }
    if (rows.length < PAGE_SIZE) break;
    cursor = rows.at(-1).id;
    await heartbeat();
  }
  if (messages.length !== expected || Number((await countQuery()).count) !== expected) {
    throw new DataBoxDailyDigestError("digest_snapshot_changed", "Seznam zpráv se během sestavování změnil; přehled bude připraven znovu.");
  }
  return { groups, groupMap, messages, warnings };
}

async function auditOutcome(db, audit, run, outcome, now) {
  // The shared audit updater equates all non-'sent' states with failure. This
  // narrow writer preserves 'accepted' and 'unknown' without claiming delivery.
  const status = outcome.status;
  const detail = status === "accepted" ? "SendGrid přijal přehled; doručení do schránek není potvrzené."
    : status === "unknown" ? "Výsledek požadavku na SendGrid není jistý; automatické opakování je zablokované."
      : "Požadavek na odeslání přehledu nebyl přijat.";
  await db.batch([
    db.prepare(`UPDATE communication_messages SET status = ?, provider_status = ?, provider_message_id = ?, error_message = ?, updated_at = ? WHERE id = ?`)
      .bind(status, status, outcome.providerMessageId || null, outcome.errorCode || null, now.toISOString(), audit.id),
    db.prepare(`UPDATE communication_threads SET status = ?, last_event_at = ?, updated_at = ? WHERE thread_id = ?`)
      .bind(`outbound_${status}`, now.toISOString(), now.toISOString(), audit.threadId),
    db.prepare(`INSERT INTO communication_events (id, event_type, channel, module_key, entity_type, entity_id, thread_id, communication_message_id, status, detail, raw_payload, created_at) VALUES (?, ?, 'email', 'data-box-plus', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(`comm-event-${crypto.randomUUID()}`, `email_outbound_${status}`, audit.entityType || "daily-digest", run.id, audit.threadId, audit.id, status, detail, JSON.stringify({ providerHttpStatus: outcome.httpStatus || null, providerMessageId: outcome.providerMessageId || null }), now.toISOString())
  ]);
}

async function sendToProvider(settings, email, audit, fetchImpl) {
  const payload = {
    personalizations: [{ to: settings.to.map((address) => ({ email: address })) }],
    from: { email: settings.identity.fromEmail, name: settings.identity.fromName },
    reply_to: { email: settings.identity.replyTo, name: settings.identity.fromName },
    subject: email.subject,
    headers: communicationHeaders(audit),
    custom_args: { kso_audit_id: audit.auditId, kso_thread_id: audit.threadId, kso_module_key: "data-box-plus", kso_entity_type: audit.entityType || "daily-digest", kso_entity_id: audit.entityId },
    tracking_settings: { click_tracking: { enable: false, enable_text: false }, open_tracking: { enable: false }, subscription_tracking: { enable: false } },
    content: [{ type: "text/plain", value: email.text }, { type: "text/html", value: email.html }]
  };
  try {
    const response = await fetchImpl("https://api.sendgrid.com/v3/mail/send", {
      method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(25_000)
    });
    // Never log a provider response body: it may echo recipients or signed URLs.
    const httpStatus = response.status;
    const providerMessageId = String(response.headers.get("x-message-id") || "").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 240) || null;
    if (response.body) await response.body.cancel().catch(() => {});
    if (httpStatus === 202) return { status: "accepted", httpStatus, providerMessageId };
    const rejected = httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408;
    return { status: rejected ? "failed" : "unknown", httpStatus, providerMessageId, errorCode: rejected ? "digest_provider_rejected" : "digest_provider_uncertain" };
  } catch {
    return { status: "unknown", errorCode: "digest_provider_uncertain" };
  }
}

async function prepareDelivery(env, { window, settings, run, now, clock, heartbeat, entityType = "daily-digest", metadata = {} }) {
  const snapshot = await readSnapshot(env, window, now, heartbeat);
  let attachmentCount = 0;
  let unavailableAttachmentCount = 0;
  for (let offset = 0; offset < snapshot.messages.length; offset += 8) {
    await heartbeat();
    const batch = snapshot.messages.slice(offset, offset + 8);
    const issued = await Promise.allSettled(batch.map((message) => issueDataBoxDigestLink(env, { messageId: message.id, runId: attemptId(run), now: clock(), ttlDays: settings.ttlDays })));
    if (issued.some((item) => item.status === "rejected")) throw new DataBoxDailyDigestError("digest_link_creation_failed", "Přímé odkazy se nepodařilo připravit.");
    for (let index = 0; index < batch.length; index += 1) {
      const message = { ...batch[index], link: issued[index].value };
      snapshot.groupMap.get(message.mailbox_id).messages.push(message);
      attachmentCount += message.link.attachments.length;
      unavailableAttachmentCount += message.link.attachments.filter((file) => !file.available).length;
    }
  }
  for (const group of snapshot.groups) group.messages.sort((a, b) => timestamp(b.receipt_at) - timestamp(a.receipt_at) || a.id.localeCompare(b.id));
  if (unavailableAttachmentCount) snapshot.warnings.push(`Počet aktuálně nedostupných příloh: ${unavailableAttachmentCount}. Jejich názvy jsou uvedeny u zpráv.`);
  const email = renderDataBoxDigestEmail({ window, groups: snapshot.groups, warnings: snapshot.warnings, fromEmail: settings.identity.fromEmail, linkTtlDays: settings.ttlDays });
  if (encoder.encode(email.html).byteLength + encoder.encode(email.text).byteLength > MAX_EMAIL_BYTES) throw new DataBoxDailyDigestError("digest_email_too_large", "Přehled je příliš rozsáhlý pro jeden e-mail; nebyl zkrácen ani odeslán.", { retryable: false });
  await heartbeat();
  const audit = await createOutgoingCommunicationAudit(env, {
    moduleKey: "data-box-plus", entityType, entityId: run.id, channel: "email", provider: "SendGrid",
    threadId: `kso:data-box-plus:${entityType}:${attemptId(run)}`,
    fromName: settings.identity.fromName, fromAddress: settings.identity.fromEmail, replyTo: settings.identity.replyTo,
    toAddress: settings.to.join(", "), subject: email.subject, status: "composing",
    bodyPreview: `Denní přehled: ${email.messageCount} zpráv, ${snapshot.groups.length} schránek. Přímé odkazy jsou pouze v e-mailu.`,
    metadata: { periodStart: window.periodStart, periodEnd: window.periodEnd, messageCount: email.messageCount, warningCount: snapshot.warnings.length, ...metadata },
    rawPayload: { runId: run.id, recipientCount: settings.to.length, ...metadata }
  });
  return { snapshot, email, audit, attachmentCount, unavailableAttachmentCount };
}

export async function runDataBoxDailyDigest(env, options = {}) {
  const clock = options.clock || (() => options.now === undefined ? new Date() : new Date(options.now));
  const now = clock();
  if (!enabled(env.DATA_BOX_DAILY_DIGEST_ENABLED)) return { status: "disabled", providerAccepted: false, deliveryConfirmed: false };
  const window = dataBoxDigestWindow(now);
  if (!window.due) return { status: "not_due", nextRunAt: nextDataBoxDigestRun(now), providerAccepted: false, deliveryConfirmed: false };
  const settings = config(env);
  const db = getMessagesDatabase(env, { required: true });
  const claimed = await claimRun(db, window, await hashRecipients(settings.to), now);
  if (!claimed.claimed) return resultFromRun(claimed.run, { duplicatePrevented: true, ...(claimed.reason ? { reason: claimed.reason } : {}) });
  const run = claimed.run;
  let audit;
  let sendMarked = false;
  try {
    if (claimed.previousAttemptId) await revokeDataBoxDigestLinksForRun(env, claimed.previousAttemptId, { now: clock() });
    const heartbeat = () => keepLease(db, run, clock());
    const prepared = await prepareDelivery(env, { window, settings, run, now, clock, heartbeat });
    const { snapshot, email, attachmentCount, unavailableAttachmentCount } = prepared;
    audit = prepared.audit;
    const markedAt = clock();
    if (!dataBoxDigestWindow(markedAt).due || dataBoxDigestWindow(markedAt).runDate !== window.runDate) throw new DataBoxDailyDigestError("digest_send_window_elapsed", "Časové okno pro denní přehled skončilo.", { retryable: false });
    const marked = await db.prepare(`
      UPDATE data_box_daily_digest_runs SET status = 'sending', send_started_at = ?, updated_at = ?, lease_until = NULL,
        mailbox_count = ?, message_count = ?, warning_count = ?, attachment_count = ?, unavailable_attachment_count = ?, audit_id = ?
      WHERE id = ? AND claim_owner = ? AND status = 'composing' AND lease_until > ?
    `).bind(markedAt.toISOString(), markedAt.toISOString(), snapshot.groups.length, email.messageCount, snapshot.warnings.length, attachmentCount, unavailableAttachmentCount, audit.auditId, run.id, run.claim_owner, markedAt.toISOString()).run();
    if (changes(marked) !== 1) throw new DataBoxDailyDigestError("digest_claim_lost", "Běh denního přehledu převzalo jiné zpracování.", { retryable: false });
    sendMarked = true;
    Object.assign(run, { status: "sending", mailbox_count: snapshot.groups.length, message_count: email.messageCount, warning_count: snapshot.warnings.length, attachment_count: attachmentCount, unavailable_attachment_count: unavailableAttachmentCount });
    const outcome = await sendToProvider(settings, email, audit, options.fetchImpl || fetch);
    const completedAt = clock().toISOString();
    let statePersisted = true;
    try {
      const saved = await db.prepare(`
        UPDATE data_box_daily_digest_runs SET status = ?, provider_http_status = ?, provider_message_id = ?, error_code = ?,
          accepted_at = ?, completed_at = ?, updated_at = ?, retryable = 0
        WHERE id = ? AND claim_owner = ? AND status = 'sending'
      `).bind(outcome.status, outcome.httpStatus || null, outcome.providerMessageId || null, outcome.errorCode || null, outcome.status === "accepted" ? completedAt : null, completedAt, completedAt, run.id, run.claim_owner).run();
      statePersisted = changes(saved) === 1;
    } catch { statePersisted = false; }
    let auditPersisted = true;
    try { await auditOutcome(db, audit, run, outcome, clock()); } catch { auditPersisted = false; }
    if (outcome.status === "failed") {
      try { await revokeDataBoxDigestLinksForRun(env, attemptId(run), { now: clock() }); } catch { /* The unemailed grants still expire. */ }
    }
    return resultFromRun({ ...run, status: statePersisted ? outcome.status : "sending" }, {
      providerAccepted: outcome.status === "accepted", statePersisted, auditPersisted,
      requiresReview: !statePersisted || !auditPersisted || outcome.status === "unknown",
      ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {})
    });
  } catch (error) {
    // If the durable marker might have been written, do not revoke or retry:
    // the provider may already possess this email, even after a process crash.
    if (sendMarked) return resultFromRun({ ...run, status: "unknown" }, { requiresReview: true, errorCode: "digest_provider_uncertain" });
    const code = error instanceof DataBoxDailyDigestError ? error.code : "digest_preparation_failed";
    const retryable = error instanceof DataBoxDailyDigestError ? error.retryable : true;
    let failedSaved = false;
    try {
      const failedAt = clock();
      const result = await db.prepare(`
        UPDATE data_box_daily_digest_runs SET status = 'failed', error_code = ?, retryable = ?, retry_after = ?, lease_until = NULL, updated_at = ?
        WHERE id = ? AND claim_owner = ? AND status = 'composing' AND send_started_at IS NULL
      `).bind(code, retryable ? 1 : 0, new Date(failedAt.getTime() + RETRY_MS).toISOString(), failedAt.toISOString(), run.id, run.claim_owner).run();
      failedSaved = changes(result) === 1;
    } catch { /* An unresolved composing claim is fenced and expires safely. */ }
    try { await revokeDataBoxDigestLinksForRun(env, attemptId(run), { now: clock() }); } catch { /* Never log bearer-link state. */ }
    if (audit) {
      try { await auditOutcome(db, audit, run, { status: "failed", errorCode: code }, clock()); } catch { /* Reported as preparation failure. */ }
    }
    return resultFromRun({ ...run, status: failedSaved ? "failed" : "composing" }, { errorCode: code, retryable: failedSaved && retryable && run.attempt_count < MAX_ATTEMPTS, requiresReview: !failedSaved });
  }
}

export async function dataBoxDailyDigestStatus(env, { now = new Date() } = {}) {
  let settings;
  let configurationError = null;
  try { settings = config(env); } catch (error) { configurationError = error instanceof DataBoxDailyDigestError ? error.code : "digest_configuration_invalid"; }
  const rows = await getMessagesDatabase(env, { required: true }).prepare(`
    SELECT id, run_date, period_start, period_end, status, attempt_count, recipient_count,
      mailbox_count, message_count, warning_count, attachment_count, unavailable_attachment_count,
      retryable, retry_after, error_code, provider_http_status, provider_message_id, audit_id,
      created_at, updated_at, send_started_at, accepted_at, completed_at
    FROM data_box_daily_digest_runs ORDER BY run_date DESC LIMIT 20
  `).all();
  const dependencies = {
    coreDatabaseConfigured: Boolean(env.DB_CORE),
    messagesDatabaseConfigured: Boolean(env.DB_MESSAGES),
    documentsBucketConfigured: typeof env.SMART_ODPADY_DOCUMENTS?.head === "function",
    internalTokenConfigured: String(env.DATA_BOX_DAILY_DIGEST_TOKEN || "").trim().length >= 32
  };
  if (!Object.values(dependencies).every(Boolean)) configurationError ||= "digest_dependencies_missing";
  // Read-only deployment preflight: verify both migrations and the configured
  // mailbox inventory. This endpoint never issues links or contacts SendGrid.
  await getMessagesDatabase(env, { required: true }).prepare("SELECT id FROM data_box_digest_links LIMIT 1").all();
  const mailboxes = env.DB_CORE ? await getCoreDatabase(env).prepare(`
    SELECT id, name, isds_id, connection_status, last_sync_at, last_sync_status
    FROM data_box_plus_mailboxes ORDER BY slot, name, id
  `).all() : { results: [] };
  return {
    enabled: enabled(env.DATA_BOX_DAILY_DIGEST_ENABLED),
    configurationReady: Boolean(settings) && !configurationError, configurationError, dependencies,
    internalTokenConfigured: dependencies.internalTokenConfigured,
    recipients: settings?.to || [],
    sender: { name: DATA_BOX_DIGEST_FROM_NAME, email: communicationEmailIdentity(env).fromEmail },
    schedule: { timeZone: "Europe/Prague", weekdays: [1, 2, 3, 4, 5], hour: 9, minute: 0, mondayDays: 3, otherDays: 1 },
    nextRunAt: nextDataBoxDigestRun(now), linkTtlDays: settings?.ttlDays || 30,
    mailboxScope: "all-current-and-future", freshnessMinutes: 45,
    mailboxes: (mailboxes.results || []).map((mailbox) => ({
      id: mailbox.id, name: mailbox.name, configured: Boolean(mailbox.isds_id),
      connectionStatus: mailbox.connection_status, lastSyncAt: mailbox.last_sync_at, lastSyncStatus: mailbox.last_sync_status
    })),
    runs: (rows.results || []).map((run) => ({ ...run, deliveryConfirmed: false, requiresReview: run.status === "sending" || run.status === "unknown" }))
  };
}

// Internal delivery primitives shared with the separately authenticated manual
// resend route. The cron entry point keeps its own date and claim policy.
export {
  config as dataBoxDigestDeliveryConfig,
  hashRecipients as dataBoxDigestRecipientsHash,
  readSnapshot as readDataBoxDigestSnapshot,
  prepareDelivery as prepareDataBoxDigestDelivery,
  sendToProvider as sendDataBoxDigestToProvider,
  auditOutcome as recordDataBoxDigestDeliveryOutcome
};
