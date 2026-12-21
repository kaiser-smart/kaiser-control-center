import assert from "node:assert/strict";
import { test, after } from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { morningWindow, assessMorningHealth, runDataBoxMorningCheck, morningNotification, MORNING_LATEST_KEY } from "../functions/_lib/data-box-morning-check.js";
import { runScheduledDataBoxMorningCheck, runScheduledDataBoxDigest } from "../workers/data-box-daily-digest-runner.js";
import { onRequest } from "../functions/api/data-box-plus/internal-daily-digest.js";
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Real network forbidden"); };
after(() => { globalThis.fetch = originalFetch; });
const NOW = Date.parse("2026-12-22T07:05:00Z");
function d1(db) {
  return { prepare(sql) {
    const make = values => ({ bind(...args) { return make(args); }, async first() { return db.prepare(sql).get(...values) || null; }, async all() { return { results: db.prepare(sql).all(...values) }; }, async run() { const result = db.prepare(sql).run(...values); return { success: true, meta: { changes: Number(result.changes) } }; } });
    return make([]);
  }, async batch(statements) { const result = []; for (const statement of statements) result.push(await statement.run()); return result; } };
}
function fixture(t) {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  db.exec(`
    CREATE TABLE data_box_plus_mailboxes(id TEXT PRIMARY KEY, name TEXT, slot INTEGER, last_sync_at TEXT, last_sync_status TEXT, last_sync_message TEXT);
    CREATE TABLE data_box_plus_credentials(mailbox_id TEXT PRIMARY KEY, active INTEGER);
    CREATE TABLE data_box_plus_sync_runs(id TEXT PRIMARY KEY, started_at TEXT, finished_at TEXT, status TEXT, trigger_type TEXT);
    CREATE INDEX idx_sync_started ON data_box_plus_sync_runs(started_at DESC);
    CREATE TABLE data_box_plus_messages(id TEXT PRIMARY KEY, mailbox_id TEXT, direction TEXT, stored_at TEXT, updated_at TEXT);
    CREATE INDEX idx_msg_mailbox ON data_box_plus_messages(mailbox_id);
    INSERT INTO data_box_plus_mailboxes VALUES ('active','Aktivní',1,'2026-12-22T07:02:00Z','success','OK');
    INSERT INTO data_box_plus_mailboxes VALUES ('inactive','Vypnutá',2,'2026-01-01','failed','password');
    INSERT INTO data_box_plus_credentials VALUES ('active',1),('inactive',0);
    INSERT INTO data_box_plus_sync_runs VALUES ('summary','2026-12-22T07:02:00Z','2026-12-22T07:02:00Z','success','cloud-scheduler-summary');
  `);
  const objects = new Map(); let seq = 0;
  const bucket = {
    async get(key) { const item = objects.get(key); return item ? { etag: item.etag, async json() { return JSON.parse(item.body); } } : null; },
    async put(key, body, options = {}) {
      const current = objects.get(key);
      if (options.onlyIf?.etagDoesNotMatch === "*" && current) return null;
      if (options.onlyIf?.etagMatches && options.onlyIf.etagMatches !== current?.etag) return null;
      const item = { etag: String(++seq), body }; objects.set(key, item); return { etag: item.etag };
    }
  };
  const notices = [];
  const env = { DB_CORE: d1(db), DB_AUDIT: d1(db), DB_MESSAGES: d1(db), SMART_ODPADY_DOCUMENTS: bucket };
  const send = async (_env, report) => { notices.push(report); return { status: "accepted", deliveryConfirmed: false }; };
  const seed = async () => bucket.put("monitoring/data-box-plus/last-completed.json", JSON.stringify({ checkedAt: "2026-12-21T07:05:00Z", runDate: "2026-12-21" }));
  return { db, env, objects, bucket, notices, send, seed };
}
test("08:00 Prague every day, including both DST changes; exact non-window times do not finalize", () => {
  for (const [instant, scheduled] of [
    ["2026-12-26T07:05:00Z","2026-12-26T07:00:00.000Z"],
    ["2026-07-26T06:05:00Z","2026-07-26T06:00:00.000Z"],
    ["2026-03-29T06:05:00Z","2026-03-29T06:00:00.000Z"],
    ["2026-10-25T07:05:00Z","2026-10-25T07:00:00.000Z"]
  ]) { const window = morningWindow(instant); assert.equal(window.due, true); assert.equal(window.scheduledAt, scheduled); }
  assert.equal(morningWindow("2026-12-22T06:59:59Z").due, false);
  assert.equal(morningWindow("2026-12-22T08:00:00Z").due, false);
});
test("checks completed audit and every active mailbox, not inactive errors or unread totals", async t => {
  const f = fixture(t); await f.seed();
  const report = await runDataBoxMorningCheck(f.env, { now: NOW, send: f.send });
  assert.equal(report.status, "healthy"); assert.equal(report.mailboxes.length, 1);
  assert.equal(report.dailyFinalized, true); assert.equal(report.newMessages.count, 0); assert.equal(f.notices.length, 0);
});
test("counts newly stored received records, never updated rows, sent rows or inactive mailboxes", async t => {
  const f = fixture(t); await f.seed();
  f.db.exec(`INSERT INTO data_box_plus_messages VALUES
    ('old','active','received','2026-12-01 10:00:00','2026-12-22 07:04:00'),
    ('new','active','received','2026-12-22 07:03:00','2026-12-22 07:03:00'),
    ('sent','active','sent','2026-12-22 07:03:00','2026-12-22 07:03:00'),
    ('other','inactive','received','2026-12-22 07:03:00','2026-12-22 07:03:00');`);
  const report = await runDataBoxMorningCheck(f.env, { now: NOW, send: f.send });
  assert.equal(report.newMessages.count, 1); assert.equal(f.notices.length, 1);
  assert.equal(report.notification.deliveryConfirmed, false);
});
test("racing or repeated ticks send at most once", async t => {
  const f = fixture(t); await f.seed();
  f.db.exec("UPDATE data_box_plus_mailboxes SET last_sync_status='failed',last_sync_message='password rejected' WHERE id='active'");
  const reports = await Promise.all(Array.from({ length: 5 }, () => runDataBoxMorningCheck(f.env, { now: NOW, send: f.send })));
  assert.equal(f.notices.length, 1); assert.equal(reports.filter(r => r.duplicatePrevented).length, 4);
  assert.equal(f.notices[0].mailboxes[0].errorCode, "isds_login_rejected");
  await runDataBoxMorningCheck(f.env, { now: NOW + 300000, send: f.send }); assert.equal(f.notices.length, 1);
});
test("waits for the morning completion, not just a successful previous run or a running attempt", async t => {
  const f = fixture(t); await f.seed();
  f.db.exec("UPDATE data_box_plus_sync_runs SET started_at='2026-12-22T06:32:00Z',finished_at='2026-12-22T06:32:00Z'");
  let report = await runDataBoxMorningCheck(f.env, { now: NOW, send: f.send });
  assert.equal(report.status, "waiting"); assert.equal(report.dailyFinalized, false);
  f.db.exec("INSERT INTO data_box_plus_sync_runs VALUES ('child','2026-12-22T07:00:00Z',NULL,'running','cloud-scheduler-mailbox')");
  report = await runDataBoxMorningCheck(f.env, { now: NOW, send: f.send }); assert.equal(report.status, "waiting");
  report = await runDataBoxMorningCheck(f.env, { now: Date.parse("2026-12-22T07:46:00Z"), send: f.send });
  assert.equal(report.status, "attention"); assert.ok(report.issues.includes("sync_stuck")); assert.ok(report.issues.includes("morning_sync_missing"));
});
test("audit outage is unverifiable, not synchronization failure; preserve message baseline", async t => {
  const f = fixture(t); await f.seed();
  f.env.DB_AUDIT = { prepare() { throw new Error("denied"); } };
  const report = await runDataBoxMorningCheck(f.env, { now: NOW, send: f.send });
  assert.equal(report.status, "unverifiable"); assert.deepEqual(report.issues, ["audit_unavailable"]);
  assert.equal((await (await f.bucket.get("monitoring/data-box-plus/last-completed.json")).json()).runDate, "2026-12-21");
  assert.equal(f.notices.length, 1);
});
test("out of window stores a real health snapshot and initial baseline, without claiming an 08:00 run or sending", async t => {
  const f = fixture(t);
  const report = await runDataBoxMorningCheck(f.env, { now: Date.parse("2026-12-22T09:05:00Z"), send: f.send });
  assert.equal(report.dailyFinalized, false); assert.equal(f.notices.length, 0);
  assert.equal((await (await f.bucket.get(MORNING_LATEST_KEY)).json()).source, "cloudflare");
  assert.equal(f.objects.has("monitoring/data-box-plus/daily/2026-12-22.json"), false);
});
test("uncertain notification is fenced and never auto-resends", async t => {
  const f = fixture(t); await f.seed();
  f.db.exec("UPDATE data_box_plus_mailboxes SET last_sync_status='failed' WHERE id='active'");
  let attempts = 0;
  const send = async () => { attempts++; throw new Error("timeout"); };
  const report = await runDataBoxMorningCheck(f.env, { now: NOW, send }); assert.equal(report.notification.status, "unknown");
  await runDataBoxMorningCheck(f.env, { now: NOW + 300000, send }); assert.equal(attempts, 1);
});
test("notification escapes names, never echoes raw ISDS errors or credentials", () => {
  const report = assessMorningHealth({ runs: [], mailboxes: [{ id: "x", name: "<img onerror=alert(1)>", last_sync_status: "failed", last_sync_message: "password=secret" }] }, NOW);
  const email = morningNotification({ ...report, runDate: "2026-12-22" });
  assert.ok(!email.html.includes("<img")); assert.ok(!email.text.includes("secret")); assert.match(email.text, /přihlašovací jméno a heslo/);
});
test("endpoint authenticates before monitor reads and rejects GET", async () => {
  const env = { DATA_BOX_DAILY_DIGEST_TOKEN: "x".repeat(40) };
  assert.equal((await onRequest({ request: new Request("https://example.test", { method: "POST", body: '{"mode":"morning-check"}' }), env })).status, 401);
  assert.equal((await onRequest({ request: new Request("https://example.test"), env })).status, 405);
});
test("cloud runner monitor is opt-in, reuses dedicated token, disallows redirects and leaks no payloads", async () => {
  const calls = [], logs = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return Response.json({ status: "healthy", checkedAt: "2026-12-22T07:05:00Z", mailboxes: [{ password: "NEVERLOG" }], issues: [], dailyFinalized: true }); };
  const logger = { log(...x) { logs.push(x); }, error(...x) { logs.push(x); } };
  const opts = { fetchImpl, logger }, controller = { scheduledTime: NOW };
  await runScheduledDataBoxMorningCheck(controller, {}, opts); assert.equal(calls.length, 0);
  const env = { DATA_BOX_MORNING_CHECK_ENABLED: "true", DATA_BOX_DAILY_DIGEST_TOKEN: "x".repeat(40) };
  await runScheduledDataBoxMorningCheck(controller, env, opts);
  assert.equal(calls.length, 1); assert.equal(calls[0].opts.redirect, "manual");
  assert.deepEqual(JSON.parse(calls[0].opts.body), { mode: "morning-check" }); assert.ok(!JSON.stringify(logs).includes("NEVERLOG"));
  await runScheduledDataBoxDigest(controller, { ...env, DATA_BOX_DAILY_DIGEST_ENABLED: "true" }, opts);
  assert.equal(calls.length, 1, "09:00 digest does not run at 08:05");
});
test("production notification path uses provider acceptance and communication audit; only the owner is selected", async t => {
  const f = fixture(t); await f.seed();
  for (const sql of readFileSync(new URL("../migrations/0031_create_communication_infrastructure.sql", import.meta.url), "utf8").match(/CREATE TABLE IF NOT EXISTS communication_[\s\S]*?\n\);/g)) f.db.exec(sql);
  f.db.exec("UPDATE data_box_plus_mailboxes SET last_sync_status='failed',last_sync_message='password rejected' WHERE id='active'");
  Object.assign(f.env, { SENDGRID_API_KEY: "unit-test-key", EMAIL_PROVIDER: "sendgrid", DATA_BOX_DIGEST_LINKS_ENABLED: "true",
    DATA_BOX_DAILY_DIGEST_RECIPIENTS: "oplustil@kaiserservis.cz,fixture2@kaiserservis.cz,fixture3@kaiserservis.cz,fixture4@kaiserservis.cz,fixture5@kaiserservis.cz" });
  const calls = [];
  const report = await runDataBoxMorningCheck(f.env, { now: NOW, fetchImpl: async (url, opts) => {
    calls.push({ url, opts }); return new Response(null, { status: 202, headers: { "x-message-id": "fixture-provider-id" } });
  } });
  assert.equal(report.notification.status, "accepted"); assert.equal(report.notification.auditPersisted, true);
  assert.equal(calls.length, 1); assert.equal(calls[0].url, "https://api.sendgrid.com/v3/mail/send");
  const payload = JSON.parse(calls[0].opts.body);
  assert.deepEqual(payload.personalizations[0].to, [{ email: "oplustil@kaiserservis.cz" }]);
  assert.equal(payload.from.email, "sarlota@kaiserservis.cz");
  assert.equal(f.db.prepare("SELECT status FROM communication_messages").get().status, "accepted");
});
test("second-precision storage uses half-open boundaries without dropping the baseline second", async t => {
  const f = fixture(t); await f.seed();
  f.db.exec(`INSERT INTO data_box_plus_messages VALUES
    ('at-start','active','received','2026-12-21 07:05:00','2026-12-21 07:05:00'),
    ('at-end','active','received','2026-12-22 07:05:00','2026-12-22 07:05:00');`);
  const report = await runDataBoxMorningCheck(f.env, { now: NOW + 900, send: f.send });
  assert.equal(report.newMessages.count, 1);
  assert.equal(report.newMessages.until, "2026-12-22T07:05:00.000Z");
  const baseline = await (await f.bucket.get("monitoring/data-box-plus/last-completed.json")).json();
  assert.equal(baseline.messageCutoffAt, report.newMessages.until);
});
