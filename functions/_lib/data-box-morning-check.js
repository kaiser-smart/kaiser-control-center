import { getCoreDatabase, getMessagesDatabase, getAuditDatabase } from "./databases.js";
import { communicationEmailIdentity, createOutgoingCommunicationAudit } from "./communication-store.js";
import { dataBoxDigestDeliveryConfig, sendDataBoxDigestToProvider, recordDataBoxDigestDeliveryOutcome } from "./data-box-daily-digest.js";

export const MORNING_PREFIX = "monitoring/data-box-plus";
export const MORNING_LATEST_KEY = `${MORNING_PREFIX}/latest.json`;
const MAX_AGE = 45 * 60_000;
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const notifyRecipient = "oplustil@kaiserservis.cz";
const iso = value => new Date(value).toISOString();
export function syncTimestamp(value) {
  const raw = String(value || "").trim();
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(" ", "T")}Z` : raw);
}
const age = (value, now) => { const time = syncTimestamp(value); return Number.isFinite(time) && time <= now ? now - time : Infinity; };
export function morningWindow(value) {
  const now = new Date(value);
  if (!Number.isFinite(now.getTime())) throw new TypeError("Invalid monitor clock");
  const parts = Object.fromEntries(fmt.formatToParts(now).filter(p => p.type !== "literal").map(p => [p.type, p.value]));
  const runDate = `${parts.year}-${parts.month}-${parts.day}`;
  // At 08:00 neither Prague DST transition is ambiguous. Derive this day's offset.
  const scheduledAt = iso(now.getTime() + ((8 - Number(parts.hour)) * 60 - Number(parts.minute)) * 60_000 - now.getUTCSeconds() * 1000 - now.getUTCMilliseconds());
  return { runDate, due: Number(parts.hour) === 8, scheduledAt, deadlineAt: iso(Date.parse(scheduledAt) + MAX_AGE), timeZone: "Europe/Prague" };
}
function failureCode(box) {
  if (/hesl|přihl|prihl|login|password|credential|401|403|authentication/i.test(box.last_sync_message || "")) return "isds_login_rejected";
  return "mailbox_sync_failed";
}
export function assessMorningHealth({ runs, mailboxes }, now = Date.now()) {
  const sorted = [...runs].sort((a, b) => syncTimestamp(b.started_at) - syncTimestamp(a.started_at));
  const scheduler = sorted.filter(r => ["cloud-scheduler", "cloud-scheduler-mailbox", "cloud-scheduler-summary"].includes(r.trigger_type));
  const completed = scheduler.find(r => r.trigger_type === "cloud-scheduler-summary" && r.finished_at);
  const attempt = scheduler[0];
  const running = scheduler.filter(r => r.status === "running" && !r.finished_at);
  const active = running.some(r => age(r.started_at, now) < MAX_AGE);
  const issues = [];
  if (!completed || age(completed.finished_at, now) > MAX_AGE) issues.push("completed_sync_stale");
  if (!attempt || age(attempt.started_at, now) > MAX_AGE) issues.push("scheduler_stale");
  if (running.some(r => age(r.started_at, now) >= MAX_AGE)) issues.push("sync_stuck");
  if (!mailboxes.length) issues.push("no_connected_mailboxes");
  const boxes = mailboxes.map(box => ({
    id: box.id, name: box.name, lastAttemptAt: box.last_sync_at || null,
    status: box.last_sync_status || "unknown",
    stale: age(box.last_sync_at, now) > MAX_AGE,
    errorCode: box.last_sync_status === "success" ? null : failureCode(box)
  }));
  if (boxes.some(b => b.stale || b.status !== "success")) issues.push("mailbox_needs_attention");
  if (completed && completed.status !== "success") issues.push("completed_sync_has_errors");
  const window = morningWindow(now);
  const morningCompleted = Boolean(completed && syncTimestamp(completed.finished_at) >= Date.parse(window.scheduledAt) && syncTimestamp(completed.finished_at) <= now);
  const waiting = window.due && now < Date.parse(window.deadlineAt) && (active || !morningCompleted);
  if (window.due && !morningCompleted && !waiting) issues.push("morning_sync_missing");
  return {
    checkedAt: iso(now), status: waiting ? "waiting" : issues.length ? "attention" : "healthy",
    active, morningCompleted, latestCompletedAt: completed?.finished_at || null,
    latestCompletedRunId: completed?.id || null, latestCompletedStatus: completed?.status || null,
    latestAttemptAt: attempt?.started_at || null, issues, mailboxes: boxes
  };
}
async function readHealth(env, now) {
  const [runs, boxes] = await Promise.allSettled([
    (async () => getAuditDatabase(env, { required: true }).prepare(`SELECT id, started_at, finished_at, status, trigger_type FROM data_box_plus_sync_runs ORDER BY started_at DESC LIMIT 200`).all())(),
    (async () => getCoreDatabase(env, { required: true }).prepare(`SELECT m.id, m.name, m.last_sync_at, m.last_sync_status, m.last_sync_message
      FROM data_box_plus_mailboxes m JOIN data_box_plus_credentials c ON c.mailbox_id = m.id
      WHERE c.active = 1 ORDER BY m.slot, m.id LIMIT 10001`).all())()
  ]);
  if (boxes.status === "fulfilled" && boxes.value.results.length > 10000) throw new Error("mailbox_inventory_limit");
  const report = assessMorningHealth({
    runs: runs.status === "fulfilled" ? runs.value.results : [],
    mailboxes: boxes.status === "fulfilled" ? boxes.value.results : []
  }, now);
  if (runs.status === "rejected" || boxes.status === "rejected") {
    report.status = "unverifiable";
    // A missing audit does not establish a sync failure. Keep the independently
    // read mailbox results and identify the unavailable database explicitly.
    report.issues = [
      ...(runs.status === "rejected" ? ["audit_unavailable"] : report.issues.filter(code => code !== "no_connected_mailboxes")),
      ...(boxes.status === "rejected" ? ["mailbox_inventory_unavailable"] : [])
    ];
  }
  return report;
}
async function put(bucket, key, report, onlyIf) {
  return bucket.put(key, JSON.stringify(report), { httpMetadata: { contentType: "application/json" }, ...(onlyIf ? { onlyIf } : {}) });
}
async function read(bucket, key) {
  const object = await bucket.get(key);
  return object ? object.json() : null;
}
async function countNewMessages(env, report, previous) {
  // stored_at is immutable on sync UPDATE, unlike messages_downloaded. Counts
  // are newly stored received records, not unread totals or new delivery dates.
  if (!previous?.checkedAt || syncTimestamp(previous.checkedAt) >= syncTimestamp(report.checkedAt)) return { since: null, count: null, byMailbox: [], baseline: true };
  const db = getMessagesDatabase(env, { required: true });
  // SQLite default timestamps have one-second precision. Half-open, whole-second
  // boundaries defer the current second and cannot drop or double-count rows.
  const since = previous.messageCutoffAt || iso(Math.floor(syncTimestamp(previous.checkedAt) / 1000) * 1000);
  const until = iso(Math.floor(syncTimestamp(report.checkedAt) / 1000) * 1000);
  const byMailbox = [];
  for (const box of report.mailboxes) {
    const row = await db.prepare(`SELECT COUNT(*) AS count FROM data_box_plus_messages
      WHERE mailbox_id = ? AND direction = 'received' AND julianday(stored_at) >= julianday(?) AND julianday(stored_at) < julianday(?)`)
      .bind(box.id, since, until).first();
    byMailbox.push({ mailboxId: box.id, count: Number(row.count) });
  }
  return { since, until, count: byMailbox.reduce((sum, b) => sum + b.count, 0), byMailbox, baseline: false };
}
const issueText = {
  completed_sync_stale: "Chybí dokončené načtení za posledních 45 minut.",
  scheduler_stale: "Plánovač nemá čerstvý pokus o načtení.",
  sync_stuck: "Některé načítání se nedokončilo včas.",
  no_connected_mailboxes: "Není evidována žádná aktivní připojená schránka.",
  mailbox_needs_attention: "Některá schránka vyžaduje zásah.",
  completed_sync_has_errors: "Poslední dokončené načítání obsahuje chyby.",
  morning_sync_missing: "Ranní serverové načtení nebylo do 08:45 doloženo.",
  audit_unavailable: "Audit synchronizace není dostupný; výsledek načítání nelze ověřit.",
  mailbox_inventory_unavailable: "Seznam aktivních schránek není dostupný; jejich stav nelze ověřit.",
  messages_unavailable: "Počet nově uložených zpráv nelze ověřit."
};
export function morningNotification(report) {
  const lines = [
    `Kontrola datových schránek ${report.runDate} v 08:00 Europe/Prague`,
    `Ověřeno: ${report.checkedAt}`,
    report.latestCompletedAt ? `Poslední dokončené načtení: ${report.latestCompletedAt}` : "Dokončení načtení není doloženo.",
    report.newMessages?.count == null ? "Počet nově uložených zpráv není zatím doložen (výchozí kontrola nebo nedostupná data)."
      : `Nově uložené přijaté zprávy od ${report.newMessages.since}: ${report.newMessages.count}.`,
    ...report.issues.map(code => issueText[code] || "Kontrola vyžaduje zásah."),
    ...(report.mailboxes || []).map(box => `${box.name}: ${box.status === "success" && !box.stale ? "OK" : box.errorCode === "isds_login_rejected" ? "ISDS odmítá přihlášení; ověřte přihlašovací jméno a heslo." : box.stale ? "Zastaralé načtení." : "Chyba načítání."} Poslední pokus: ${box.lastAttemptAt || "nedoložen"}.`),
    "https://smart-odpady.ai/datove-schranky-plus/",
    "Kontrola neodesílá datové zprávy ani nemění přístupové údaje."
  ];
  const text = lines.join("\n");
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return { subject: `Datové schránky: ${report.issues.length ? "kontrola vyžaduje zásah" : "nové zprávy"} (${report.runDate})`, text, html: `<pre style="white-space:pre-wrap;font-family:Arial,sans-serif">${escaped}</pre>` };
}
async function sendNotice(env, report, fetchImpl) {
  const settings = dataBoxDigestDeliveryConfig(env);
  if (!settings.to.includes(notifyRecipient)) throw new Error("monitor_recipient_not_approved");
  settings.to = [notifyRecipient];
  settings.identity = communicationEmailIdentity(env);
  const email = morningNotification(report);
  const run = { id: `dbp-morning-${report.runDate}` };
  const audit = await createOutgoingCommunicationAudit(env, {
    moduleKey: "data-box-plus", entityType: "morning-check", entityId: run.id,
    threadId: `kso:data-box-plus:morning-check:${report.runDate}`,
    channel: "email", provider: "SendGrid", fromName: settings.identity.fromName,
    fromAddress: settings.identity.fromEmail, replyTo: settings.identity.replyTo,
    toAddress: notifyRecipient, subject: email.subject, bodyPreview: email.text.slice(0, 500), status: "composing",
    metadata: { runDate: report.runDate, issueCount: report.issues.length }, rawPayload: { runId: run.id }
  });
  const outcome = await sendDataBoxDigestToProvider(settings, email, audit, fetchImpl);
  let auditPersisted = true;
  try { await recordDataBoxDigestDeliveryOutcome(getMessagesDatabase(env), audit, run, outcome, new Date()); }
  catch { auditPersisted = false; }
  return { ...outcome, auditPersisted, deliveryConfirmed: false };
}
export async function runDataBoxMorningCheck(env, { now = Date.now(), fetchImpl = fetch, send = sendNotice } = {}) {
  const bucket = env.SMART_ODPADY_DOCUMENTS;
  if (!bucket?.get || !bucket?.put) throw new Error("monitor_storage_missing");
  let report;
  try { report = await readHealth(env, now); }
  catch { report = { checkedAt: iso(now), status: "unverifiable", active: false, issues: ["audit_unavailable"], mailboxes: [] }; }
  const window = morningWindow(now);
  report = { ...report, runDate: window.runDate, scheduledAt: window.scheduledAt, timeZone: window.timeZone, source: "cloudflare", schemaVersion: 1 };
  await put(bucket, MORNING_LATEST_KEY, report);
  if (!window.due || report.status === "waiting") {
    // Establish the first new-message baseline during commissioning, without
    // pretending that an out-of-window check was the scheduled 08:00 run.
    if (!window.due && report.status !== "unverifiable") {
      await put(bucket, `${MORNING_PREFIX}/last-completed.json`, { checkedAt: report.checkedAt, messageCutoffAt: iso(Math.floor(now / 1000) * 1000), runDate: null }, { etagDoesNotMatch: "*" });
    }
    return { ...report, dailyFinalized: false };
  }
  const dailyKey = `${MORNING_PREFIX}/daily/${window.runDate}.json`;
  const existing = await read(bucket, dailyKey);
  if (existing) return { ...report, dailyFinalized: true, duplicatePrevented: true, notification: existing.notification };
  const previous = await read(bucket, `${MORNING_PREFIX}/last-completed.json`);
  if (report.status !== "unverifiable") {
    try { report.newMessages = await countNewMessages(env, report, previous); }
    catch { report.issues.push("messages_unavailable"); report.status = "attention"; }
  }
  const notify = report.issues.length > 0 || (report.newMessages?.count || 0) > 0;
  // Atomic create-if-absent fences concurrent ticks and crashes. Once claimed,
  // an uncertain provider result is never retried automatically.
  report.notification = { status: notify ? "sending" : "not_needed", deliveryConfirmed: false };
  const claimed = await put(bucket, dailyKey, report, { etagDoesNotMatch: "*" });
  if (!claimed) return { ...report, dailyFinalized: true, duplicatePrevented: true };
  if (notify) {
    try { report.notification = await send(env, report, fetchImpl); }
    catch { report.notification = { status: "unknown", errorCode: "monitor_notification_unconfirmed", deliveryConfirmed: false }; }
    await put(bucket, dailyKey, report, { etagMatches: claimed.etag });
  }
  // An unavailable audit must not advance the count baseline past unseen data.
  if (report.status !== "unverifiable" && !report.issues.includes("messages_unavailable")) {
    await put(bucket, `${MORNING_PREFIX}/last-completed.json`, { checkedAt: report.checkedAt, messageCutoffAt: iso(Math.floor(now / 1000) * 1000), runDate: report.runDate });
  }
  await put(bucket, MORNING_LATEST_KEY, report);
  return { ...report, dailyFinalized: true };
}
