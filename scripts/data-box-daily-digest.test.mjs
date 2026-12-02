import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, after } from "node:test";
import { dataBoxDigestWindow, nextDataBoxDigestRun } from "../functions/_lib/data-box-digest-window.js";
import { runDataBoxDailyDigest, dataBoxDailyDigestStatus } from "../functions/_lib/data-box-daily-digest.js";
import { communicationEmailIdentity } from "../functions/_lib/communication-store.js";
import { onRequest as internalEndpoint } from "../functions/api/data-box-plus/internal-daily-digest.js";
import { runScheduledDataBoxDigest } from "../workers/data-box-daily-digest-runner.js";

const NOW = "2026-12-02T08:00:00.000Z";
const TEST_RECIPIENTS = Array.from({ length: 5 }, (_, index) => `digest-fixture-${index + 1}@kaiserservis.cz`);
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Real network is forbidden in digest tests"); };
after(() => { globalThis.fetch = originalFetch; });

function schema(path, table) {
  const contents = readFileSync(new URL(path, import.meta.url), "utf8");
  const match = contents.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
  assert.ok(match, `Production table ${table} exists`);
  return match[0];
}

function d1(sqlite, calls, hooks) {
  return {
    prepare(sql) {
      const create = (values = []) => ({
        bind(...args) { return create(args); },
        async first(column) { hooks.before?.(sql, values, "first"); calls.push({ sql, values }); const row = sqlite.prepare(sql).get(...values) || null; return column && row ? row[column] : row; },
        async all() { hooks.before?.(sql, values, "all"); calls.push({ sql, values }); return { results: sqlite.prepare(sql).all(...values) }; },
        async run() { hooks.before?.(sql, values, "run"); calls.push({ sql, values }); const result = sqlite.prepare(sql).run(...values); return { success: true, meta: { changes: Number(result.changes) } }; }
      });
      return create();
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try { const result = []; for (const statement of statements) result.push(await statement.run()); sqlite.exec("COMMIT"); return result; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    }
  };
}

function fixture(t) {
  const core = new DatabaseSync(":memory:");
  const messages = new DatabaseSync(":memory:");
  t.after(() => { core.close(); messages.close(); });
  messages.exec("PRAGMA foreign_keys=ON");
  core.exec(schema("../migrations/modular/core/0003_remaining_core_schema.sql", "data_box_plus_mailboxes"));
  for (const table of ["data_box_plus_messages", "data_box_plus_attachments"]) messages.exec(schema("../migrations/modular/messages/0005_remaining_messages_schema.sql", table));
  for (const table of ["communication_threads", "communication_messages", "communication_events"]) messages.exec(schema("../migrations/modular/messages/0001_messages_foundation.sql", table));
  for (const migration of ["0008_data_box_digest_links.sql", "0009_data_box_daily_digest.sql"]) messages.exec(readFileSync(new URL(`../migrations/modular/messages/${migration}`, import.meta.url), "utf8"));
  const calls = [];
  const hooks = {};
  const objectBytes = new Map();
  const bucketCalls = [];
  const env = {
    DB_CORE: d1(core, calls, {}), DB_MESSAGES: d1(messages, calls, hooks),
    APP_BASE_URL: "https://smart-odpady.test", DATA_BOX_DAILY_DIGEST_ENABLED: "true", DATA_BOX_DIGEST_LINKS_ENABLED: "true",
    DATA_BOX_DAILY_DIGEST_RECIPIENTS: TEST_RECIPIENTS.join(","), SENDGRID_API_KEY: "TEST-KEY-NEVER-SENT", EMAIL_PROVIDER: "sendgrid",
    DATA_BOX_DAILY_DIGEST_TOKEN: "TEST-DEDICATED-TOKEN-" + "x".repeat(32),
    SMART_ODPADY_DOCUMENTS: { async head(key) { bucketCalls.push(key); return objectBytes.has(key) ? { size: objectBytes.get(key).length } : null; } }
  };
  function mailbox(id = "box-a", overrides = {}) {
    const value = { name: `Schránka ${id}`, isds_id: `test-${id}`, slot: 1, connection_status: "ready", last_sync_at: "2026-12-02T07:45:00Z", last_sync_status: "success", ...overrides };
    core.prepare("INSERT INTO data_box_plus_mailboxes (id,name,isds_id,slot,connection_status,last_sync_at,last_sync_status) VALUES (?,?,?,?,?,?,?)").run(id, value.name, value.isds_id, value.slot, value.connection_status, value.last_sync_at, value.last_sync_status);
  }
  function message(id = "message-a", overrides = {}) {
    const value = { mailbox_id: "box-a", isds_message_id: `ISDS-${id}`, direction: "received", sender_name: "Testovací úřad", subject: `Předmět ${id}`, delivered_at: "2026-12-01T10:00:00Z", received_at: null, stored_at: NOW, ...overrides };
    messages.prepare("INSERT INTO data_box_plus_messages (id,mailbox_id,isds_message_id,direction,sender_name,subject,delivered_at,received_at,stored_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id, value.mailbox_id, value.isds_message_id, value.direction, value.sender_name, value.subject, value.delivered_at, value.received_at, value.stored_at);
  }
  function attachment(id = "attachment-a", overrides = {}) {
    const value = { message_id: "message-a", file_name: "Příloha.pdf", mime_type: "application/pdf", size_bytes: 22, storage_key: `private/${id}`, storage_status: "Stažená", available: true, ...overrides };
    messages.prepare("INSERT INTO data_box_plus_attachments (id,message_id,file_name,mime_type,size_bytes,storage_key,storage_status) VALUES (?,?,?,?,?,?,?)")
      .run(id, value.message_id, value.file_name, value.mime_type, value.size_bytes, value.storage_key, value.storage_status);
    if (value.available) objectBytes.set(value.storage_key, "%PDF-1.7 FIXTURE BYTES");
  }
  const sent = [];
  async function fetchImpl(url, request) {
    assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
    sent.push({ request, body: JSON.parse(request.body) });
    return new Response(null, { status: 202, headers: { "x-message-id": "test-provider-accepted" } });
  }
  return { core, messages, env, calls, hooks, mailbox, message, attachment, sent, fetchImpl, bucketCalls, objectBytes };
}

test("Prague weekdays at 09:00, previous calendar days, and both DST Mondays", () => {
  const winter = dataBoxDigestWindow(NOW);
  assert.equal(winter.due, true);
  assert.equal(winter.periodStart, "2026-11-30T23:00:00.000Z");
  assert.equal(winter.periodEnd, "2026-12-01T23:00:00.000Z");
  assert.equal(dataBoxDigestWindow("2026-12-02T07:59:59Z").due, false);
  assert.equal(dataBoxDigestWindow("2026-12-02T08:59:59Z").due, true);
  assert.equal(dataBoxDigestWindow("2026-12-02T09:00:00Z").due, false);
  assert.equal(dataBoxDigestWindow("2026-12-05T08:00:00Z").due, false);
  assert.equal(dataBoxDigestWindow("2026-12-06T08:00:00Z").due, false);
  const spring = dataBoxDigestWindow("2026-03-30T07:00:00Z");
  assert.deepEqual([spring.startDate, spring.endDate], ["2026-03-27", "2026-03-29"]);
  assert.equal(spring.due, true);
  assert.equal((Date.parse(spring.periodEnd) - Date.parse(spring.periodStart)) / 3_600_000, 71);
  const autumn = dataBoxDigestWindow("2026-10-26T08:00:00Z");
  assert.deepEqual([autumn.startDate, autumn.endDate], ["2026-10-23", "2026-10-25"]);
  assert.equal((Date.parse(autumn.periodEnd) - Date.parse(autumn.periodStart)) / 3_600_000, 73);
  assert.equal(nextDataBoxDigestRun("2026-03-27T09:00:00Z"), "2026-03-30T07:00:00.000Z");
  assert.equal(nextDataBoxDigestRun("2026-10-23T09:00:00Z"), "2026-10-26T08:00:00.000Z");
});

test("disabled by default and outside schedule makes no DB or provider calls", async () => {
  const inaccessible = { DB_MESSAGES: { prepare() { throw new Error("Unexpected access"); } } };
  assert.equal((await runDataBoxDailyDigest(inaccessible, { now: NOW })).status, "disabled");
  assert.equal((await runDataBoxDailyDigest({ ...inaccessible, DATA_BOX_DAILY_DIGEST_ENABLED: "true" }, { now: "2026-12-05T08:00:00Z" })).status, "not_due");
});

test("one shared email includes every page and every configured mailbox; calendar bounds exclude sent and old backfill", async (t) => {
  const f = fixture(t);
  f.mailbox(); f.mailbox("box-future", { slot: 42 });
  for (let index = 0; index < 405; index += 1) f.message(`page-${String(index).padStart(4, "0")}`, { mailbox_id: index % 2 ? "box-future" : "box-a" });
  f.message("start-boundary", { delivered_at: "2026-12-01T00:00:00+01:00" });
  f.message("last-millisecond", { delivered_at: "2026-12-01T23:59:59.999+01:00" });
  f.message("received-fallback", { delivered_at: "", received_at: "2026-12-01T17:00:00+01:00" });
  f.message("excluded-sent", { direction: "sent" });
  f.message("excluded-end", { delivered_at: "2026-12-02T00:00:00+01:00" });
  f.message("excluded-backfill", { delivered_at: "2026-01-01T10:00:00Z", received_at: "2026-12-01T10:00:00Z", stored_at: NOW });
  const result = await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl });
  assert.equal(result.status, "accepted"); assert.equal(result.messageCount, 408); assert.equal(result.mailboxCount, 2);
  assert.equal(result.deliveryConfirmed, false); assert.equal(f.sent.length, 1);
  const payload = f.sent[0].body;
  assert.deepEqual(payload.personalizations, [{ to: TEST_RECIPIENTS.map((email) => ({ email })) }]);
  const identity = communicationEmailIdentity(f.env);
  assert.deepEqual(payload.from, { name: "Šarlota Kaiser", email: identity.fromEmail });
  assert.equal(payload.reply_to.email, identity.replyTo);
  assert.deepEqual(payload.tracking_settings.click_tracking, { enable: false, enable_text: false });
  assert.equal(payload.tracking_settings.open_tracking.enable, false);
  const html = payload.content.find((part) => part.type === "text/html").value;
  assert.equal((html.match(/Otevřít zprávu/g) || []).length, 408);
  assert.ok(html.includes("page-0404")); assert.ok(html.includes("Schránka box-future"));
  assert.ok(!html.includes("excluded-sent")); assert.ok(!html.includes("excluded-end")); assert.ok(!html.includes("excluded-backfill"));
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS count FROM data_box_digest_links").get().count, 408);
  assert.equal(f.messages.prepare("SELECT status FROM communication_messages").get().status, "accepted");
  assert.equal(f.messages.prepare("SELECT status FROM communication_threads").get().status, "outbound_accepted");
  assert.equal(f.messages.prepare("SELECT sent_at FROM communication_messages").get().sent_at, null);
  assert.ok(f.calls.filter(({ sql }) => /FROM data_box_plus_messages WHERE.*id > \?/s.test(sql)).length >= 3);
  assert.ok(!f.calls.some(({ sql }) => /^\s*(UPDATE|INSERT|DELETE)\b[\s\S]*\bdata_box_plus_(messages|mailboxes|attachments)\b/i.test(sql)));
});

test("selected email design escapes data, keeps white action text and PDF preview text links", async (t) => {
  const f = fixture(t); f.mailbox();
  f.message("message-a", { subject: '<script>SECRET</script> & "subject"', sender_name: "<b>Úřad</b>" });
  f.attachment("attachment-a", { file_name: '<img src=x onerror=alert(1)>.pdf' });
  f.attachment("missing", { available: false, file_name: "Chybějící.pdf" });
  const result = await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl });
  assert.equal(result.status, "accepted"); assert.equal(result.unavailableAttachmentCount, 1);
  const html = f.sent[0].body.content[1].value;
  assert.ok(html.includes("&lt;script&gt;")); assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;img src=x")); assert.ok(!html.includes("<img"));
  assert.ok(html.includes("příloha zatím není dostupná")); assert.ok(html.includes("?preview=1"));
  assert.ok(html.includes("font-family:'Quicksand',Arial")); assert.ok(html.includes("fonts.googleapis.com/css2?family=Quicksand"));
  const actions = [...html.matchAll(/<a\b[^>]*class="digest-action"[^>]+style="([^"]+)"/g)];
  assert.equal(actions.length, 2); assert.ok(actions.every((match) => match[1].includes("color:#ffffff!important")));
  assert.equal(actions.filter((match) => match[1].includes("background:#a3ca30;")).length, 1);
  assert.equal(actions.filter((match) => match[1].includes("background:#17384a;")).length, 1);
  const pdfLinks = [...html.matchAll(/<a\b[^>]*class="attachment-link"[^>]+style="([^"]+)"/g)];
  assert.equal(pdfLinks.length, 1); assert.ok(pdfLinks[0][1].includes("color:#17384a"));
  assert.ok(pdfLinks[0][1].includes("text-decoration:underline"));
  assert.equal((html.match(/href="mailto:\?/g) || []).length, 1);
  const tokens = [...html.matchAll(/\/prehled\/([A-Za-z0-9_-]{43})/g)].map((match) => match[1]);
  const stored = JSON.stringify([f.messages.prepare("SELECT * FROM data_box_daily_digest_runs").all(), f.messages.prepare("SELECT * FROM data_box_digest_links").all(), f.messages.prepare("SELECT * FROM communication_messages").all(), f.messages.prepare("SELECT * FROM communication_events").all()]);
  assert.ok(tokens.length > 0); assert.ok(tokens.every((token) => !stored.includes(token)));
  assert.equal(f.bucketCalls.length, 2);
});

test("verified empty day sends zero; fresh failed or stale mailboxes never claim zero", async (t) => {
  const empty = fixture(t); empty.mailbox();
  const accepted = await runDataBoxDailyDigest(empty.env, { now: NOW, fetchImpl: empty.fetchImpl });
  assert.equal(accepted.status, "accepted"); assert.equal(accepted.messageCount, 0); assert.equal(accepted.warningCount, 0);
  assert.ok(empty.sent[0].body.content[1].value.includes("Žádné nové datové zprávy"));
  const stale = fixture(t);
  stale.mailbox("box-failed", { last_sync_at: NOW, last_sync_status: "failed" });
  stale.mailbox("box-stale", { last_sync_at: "2026-12-02T06:00:00Z", slot: 2 });
  const partial = await runDataBoxDailyDigest(stale.env, { now: NOW, fetchImpl: stale.fetchImpl });
  assert.equal(partial.status, "accepted"); assert.equal(partial.warningCount, 2);
  const html = stale.sent[0].body.content[1].value;
  assert.ok(html.includes("Přehled není úplný")); assert.ok(html.includes("box-failed")); assert.ok(html.includes("box-stale"));
  assert.ok(!html.includes("Žádné nové datové zprávy")); assert.ok(!html.includes("nebyly nalezeny nové zprávy"));
});

test("missing receipts warn; no mailboxes, unknown mailbox or DB failure stops before provider", async (t) => {
  const invalidDate = fixture(t); invalidDate.mailbox(); invalidDate.message("missing-date", { delivered_at: null, received_at: "bad-date" });
  const partial = await runDataBoxDailyDigest(invalidDate.env, { now: NOW, fetchImpl: invalidDate.fetchImpl });
  assert.equal(partial.warningCount, 1); assert.equal(partial.messageCount, 0);
  assert.ok(invalidDate.sent[0].body.content[1].value.includes("chybí platné datum přijetí"));
  const absent = fixture(t);
  assert.equal((await runDataBoxDailyDigest(absent.env, { now: NOW, fetchImpl: absent.fetchImpl })).errorCode, "digest_no_mailboxes");
  assert.equal(absent.sent.length, 0);
  const unknown = fixture(t); unknown.mailbox(); unknown.message("orphan", { mailbox_id: "unknown" });
  assert.equal((await runDataBoxDailyDigest(unknown.env, { now: NOW, fetchImpl: unknown.fetchImpl })).errorCode, "digest_unknown_mailbox");
  assert.equal(unknown.sent.length, 0);
  const unavailable = fixture(t); unavailable.env.DB_CORE = { prepare() { throw new Error("PRIVATE DB ERROR"); } };
  const result = await runDataBoxDailyDigest(unavailable.env, { now: NOW, fetchImpl: unavailable.fetchImpl });
  assert.equal(result.status, "failed"); assert.equal(unavailable.sent.length, 0);
  assert.ok(!JSON.stringify(result).includes("PRIVATE DB ERROR"));
});

test("all five recipient syntax/count validations and explicit provider/link config fail closed", async (t) => {
  for (const invalid of [TEST_RECIPIENTS.slice(0, 4).join(","), [...TEST_RECIPIENTS.slice(0, 4), TEST_RECIPIENTS[0]].join(","), [...TEST_RECIPIENTS.slice(0, 4), "broken@@kaiserservis.cz"].join(","), [...TEST_RECIPIENTS.slice(0, 4), "outsider@example.test"].join(",")]) {
    const f = fixture(t); f.env.DATA_BOX_DAILY_DIGEST_RECIPIENTS = invalid;
    await assert.rejects(runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl }), { code: "digest_recipients_invalid" });
    assert.equal(f.sent.length, 0);
  }
  const f = fixture(t); f.env.DATA_BOX_DIGEST_LINKS_ENABLED = "false";
  await assert.rejects(runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl }), { code: "digest_links_disabled" });
  f.env.DATA_BOX_DIGEST_LINKS_ENABLED = "true"; delete f.env.SENDGRID_API_KEY;
  await assert.rejects(runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl }), { code: "digest_provider_missing" });
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS count FROM data_box_daily_digest_runs").get().count, 0);
});

test("concurrent invocations atomically claim one email and later invocations cannot duplicate it", async (t) => {
  const f = fixture(t); f.mailbox(); f.message();
  const results = await Promise.all(Array.from({ length: 8 }, () => runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl })));
  assert.equal(f.sent.length, 1);
  assert.equal(results.filter((result) => result.status === "accepted" && !result.duplicatePrevented).length, 1);
  const repeat = await runDataBoxDailyDigest(f.env, { now: "2026-12-02T08:05:00Z", fetchImpl: f.fetchImpl });
  assert.equal(repeat.status, "accepted"); assert.equal(repeat.duplicatePrevented, true); assert.equal(f.sent.length, 1);
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS count FROM data_box_daily_digest_runs").get().count, 1);
});

test("provider network/timeout/5xx outcome remains unknown and never automatically retries", async (t) => {
  for (const mode of ["network", "server", "timeout"]) {
    const f = fixture(t); f.mailbox(); f.message(); let count = 0;
    const fetchImpl = async () => { count += 1; if (mode === "server") return new Response("error", { status: 503 }); if (mode === "timeout") return new Response(null, { status: 408 }); throw new Error("Maybe accepted PRIVATE LINK"); };
    const first = await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl });
    assert.equal(first.status, "unknown"); assert.equal(first.requiresReview, true);
    for (const minute of [5, 15, 55]) await runDataBoxDailyDigest(f.env, { now: `2026-12-02T08:${String(minute).padStart(2, "0")}:00Z`, fetchImpl });
    assert.equal(count, 1);
    assert.equal(f.messages.prepare("SELECT COUNT(*) AS count FROM data_box_digest_links WHERE revoked_at IS NULL").get().count, 1);
    assert.ok(!JSON.stringify(first).includes("PRIVATE LINK"));
  }
});

test("provider redirect is not followed and remains unknown without automatic resend", async (t) => {
  const f = fixture(t); f.mailbox(); f.message();
  const calls = [];
  const redirectTarget = "https://redirect-target.invalid/private";
  const fetchImpl = async (url, request) => {
    calls.push({ url, request });
    return new Response(null, { status: 302, headers: { Location: redirectTarget } });
  };
  const result = await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.sendgrid.com/v3/mail/send");
  assert.equal(calls[0].request.redirect, "manual");
  assert.equal(result.status, "unknown");
  assert.equal(result.providerAccepted, false);
  assert.equal(result.requiresReview, true);
  assert.equal(result.errorCode, "digest_provider_uncertain");
  assert.equal(f.messages.prepare("SELECT status,provider_http_status FROM data_box_daily_digest_runs").get().provider_http_status, 302);
  const repeated = await runDataBoxDailyDigest(f.env, { now: "2026-12-02T08:05:00Z", fetchImpl });
  assert.equal(repeated.duplicatePrevented, true);
  assert.equal(calls.length, 1);
  assert.ok(!JSON.stringify(result).includes(redirectTarget));
});

test("definite provider rejection is terminal, marks failure, revokes unmailed links and cannot resend", async (t) => {
  const f = fixture(t); f.mailbox(); f.message(); let count = 0;
  const fetchImpl = async () => { count += 1; return new Response("Not accepted", { status: 400 }); };
  const rejected = await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl });
  assert.equal(rejected.status, "failed"); assert.equal(rejected.providerAccepted, false);
  await runDataBoxDailyDigest(f.env, { now: "2026-12-02T08:15:00Z", fetchImpl });
  assert.equal(count, 1);
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS count FROM data_box_digest_links WHERE revoked_at IS NULL").get().count, 0);
});

test("accepted provider plus failed state persistence stays blocked by durable sending marker", async (t) => {
  const f = fixture(t); f.mailbox(); f.message();
  f.hooks.before = (sql, values) => { if (/UPDATE data_box_daily_digest_runs SET status = \?/.test(sql) && values[0] === "accepted") throw new Error("D1 temporarily unavailable after send"); };
  const result = await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl });
  assert.equal(result.status, "sending"); assert.equal(result.providerAccepted, true); assert.equal(result.statePersisted, false); assert.equal(result.requiresReview, true);
  f.hooks.before = null;
  const repeat = await runDataBoxDailyDigest(f.env, { now: "2026-12-02T08:20:00Z", fetchImpl: f.fetchImpl });
  assert.equal(repeat.status, "sending"); assert.equal(f.sent.length, 1);
});

test("pre-provider failures retry after five minutes, at most three attempts", async (t) => {
  const f = fixture(t);
  const one = await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl });
  assert.equal(one.status, "failed"); assert.equal(one.retryable, true);
  await runDataBoxDailyDigest(f.env, { now: "2026-12-02T08:01:00Z", fetchImpl: f.fetchImpl });
  assert.equal(f.messages.prepare("SELECT attempt_count FROM data_box_daily_digest_runs").get().attempt_count, 1);
  for (const minute of [5, 10, 15, 20]) await runDataBoxDailyDigest(f.env, { now: `2026-12-02T08:${String(minute).padStart(2, "0")}:00Z`, fetchImpl: f.fetchImpl });
  assert.equal(f.messages.prepare("SELECT attempt_count FROM data_box_daily_digest_runs").get().attempt_count, 3);
  assert.equal(f.sent.length, 0);
});

test("expired composing owner cannot send or revoke the replacement attempt's links", async (t) => {
  const f = fixture(t); f.mailbox(); f.message(); f.attachment();
  let releaseFirst; let firstReached;
  const waitReached = new Promise((resolve) => { firstReached = resolve; });
  const held = new Promise((resolve) => { releaseFirst = resolve; });
  let first = true;
  f.env.SMART_ODPADY_DOCUMENTS.head = async () => { if (first) { first = false; firstReached(); await held; } return { size: 22 }; };
  const old = runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl });
  await waitReached;
  const current = await runDataBoxDailyDigest(f.env, { now: "2026-12-02T08:11:00Z", fetchImpl: f.fetchImpl });
  assert.equal(current.status, "accepted");
  releaseFirst();
  const stale = await old;
  assert.equal(stale.errorCode, "digest_claim_lost"); assert.equal(f.sent.length, 1);
  const grants = f.messages.prepare("SELECT revoked_at FROM data_box_digest_links").all();
  assert.equal(grants.length, 2); assert.equal(grants.filter((grant) => grant.revoked_at === null).length, 1);
});

test("claim SELECT cannot adopt a different owner after a delayed insert or reclaim", async (t) => {
  for (const reclaim of [false, true]) {
    const f = fixture(t);
    if (reclaim) await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl });
    f.mailbox(); f.message(); let changed = false;
    f.hooks.before = (sql) => {
      const desiredRead = reclaim ? /SELECT \* FROM data_box_daily_digest_runs WHERE id = \?/ : /SELECT \* FROM data_box_daily_digest_runs WHERE run_date = \?/;
      if (!changed && desiredRead.test(sql)) {
        changed = true;
        f.messages.prepare("UPDATE data_box_daily_digest_runs SET claim_owner = ?, status = 'composing', lease_until = ?, attempt_count = attempt_count + 1").run("another-worker-owns-this", "2026-12-02T08:30:00Z");
      }
    };
    const result = await runDataBoxDailyDigest(f.env, { now: reclaim ? "2026-12-02T08:05:00Z" : NOW, fetchImpl: f.fetchImpl });
    assert.equal(changed, true); assert.equal(result.duplicatePrevented, true); assert.equal(f.sent.length, 0);
    assert.equal(f.messages.prepare("SELECT claim_owner FROM data_box_daily_digest_runs").get().claim_owner, "another-worker-owns-this");
    assert.equal(f.messages.prepare("SELECT COUNT(*) AS count FROM data_box_digest_links").get().count, 0);
  }
});

test("changing snapshot aborts composition instead of silently omitting messages", async (t) => {
  const f = fixture(t); f.mailbox(); f.message(); let counts = 0;
  f.hooks.before = (sql) => { if (/SELECT COUNT\(\*\) AS count FROM data_box_plus_messages WHERE direction = 'received' AND julianday/.test(sql) && ++counts === 2) f.message("late-arrival"); };
  const result = await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl });
  assert.equal(result.errorCode, "digest_snapshot_changed"); assert.equal(f.sent.length, 0);
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS count FROM data_box_digest_links").get().count, 0);
});

test("management status exposes truthful audit and no token, provider key or claim owner", async (t) => {
  const f = fixture(t); f.mailbox(); f.message();
  await runDataBoxDailyDigest(f.env, { now: NOW, fetchImpl: f.fetchImpl });
  const status = await dataBoxDailyDigestStatus(f.env, { now: NOW });
  assert.equal(status.enabled, true); assert.equal(status.configurationReady, true); assert.equal(status.runs[0].status, "accepted");
  assert.equal(status.runs[0].deliveryConfirmed, false); assert.equal(status.schedule.timeZone, "Europe/Prague");
  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes("TEST-KEY-NEVER-SENT")); assert.ok(!serialized.includes(f.env.DATA_BOX_DAILY_DIGEST_TOKEN)); assert.ok(!serialized.includes("claim_owner"));
});

test("internal endpoint requires dedicated bearer secret, POST and ignores caller force/date fields", async (t) => {
  const f = fixture(t); f.env.DATA_BOX_DAILY_DIGEST_ENABLED = "false";
  for (const method of ["GET", "PUT", "DELETE"]) assert.equal((await internalEndpoint({ env: f.env, request: new Request("https://smart-odpady.test/api/data-box-plus/internal-daily-digest", { method }) })).status, 405);
  for (const token of ["", "invalid", "old-sync-token"]) {
    const response = await internalEndpoint({ env: f.env, request: new Request("https://smart-odpady.test/api/data-box-plus/internal-daily-digest", { method: "POST", headers: { Authorization: `Bearer ${token}` } }) });
    assert.equal(response.status, 401);
  }
  const response = await internalEndpoint({ env: f.env, request: new Request("https://smart-odpady.test/api/data-box-plus/internal-daily-digest", { method: "POST", headers: { Authorization: `Bearer ${f.env.DATA_BOX_DAILY_DIGEST_TOKEN}` }, body: JSON.stringify({ force: true, now: NOW, recipients: ["attacker@example.test"] }) }) });
  assert.equal(response.status, 200); assert.equal((await response.json()).status, "disabled"); assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.equal(f.sent.length, 0); assert.equal(f.calls.length, 0);
});

test("cloud cron guards Prague DST/weekends and logs only safe operational metadata", async () => {
  const calls = []; const logs = [];
  const env = { DATA_BOX_DAILY_DIGEST_ENABLED: "true", DATA_BOX_DAILY_DIGEST_TOKEN: "test-token-".repeat(4), APP_BASE_URL: "https://smart-odpady.test" };
  const options = { fetchImpl: async (url, request) => { calls.push({ url, request }); return Response.json({ status: "accepted", providerAccepted: true, messageCount: 2, privateLink: "SECRET-URL", secret: env.DATA_BOX_DAILY_DIGEST_TOKEN }); }, logger: { log: (...args) => logs.push(args), error: (...args) => logs.push(args) } };
  for (const time of ["2026-07-07T07:00:00Z", "2026-12-02T08:00:00Z"]) await runScheduledDataBoxDigest({ scheduledTime: Date.parse(time) }, env, options);
  for (const time of ["2026-07-07T08:00:00Z", "2026-12-02T07:00:00Z", "2026-12-05T08:00:00Z"]) await runScheduledDataBoxDigest({ scheduledTime: Date.parse(time) }, env, options);
  await runScheduledDataBoxDigest({ scheduledTime: Date.parse(NOW) }, { ...env, DATA_BOX_DAILY_DIGEST_ENABLED: "false" }, options);
  assert.equal(calls.length, 2); assert.ok(calls.every(({ url }) => url === "https://smart-odpady.test/api/data-box-plus/internal-daily-digest"));
  assert.ok(calls.every(({ request }) => request.body === "{}" && request.headers.Authorization === `Bearer ${env.DATA_BOX_DAILY_DIGEST_TOKEN}`));
  assert.ok(!JSON.stringify(logs).includes("SECRET-URL")); assert.ok(!JSON.stringify(logs).includes(env.DATA_BOX_DAILY_DIGEST_TOKEN));
  assert.ok(logs.every((entry) => entry[1].deliveryConfirmed === false));
});

test("cloud runner does not follow a Pages redirect or report it as successful", async () => {
  const calls = []; const logs = [];
  const env = { DATA_BOX_DAILY_DIGEST_ENABLED: "true", DATA_BOX_DAILY_DIGEST_TOKEN: "test-token-".repeat(4), APP_BASE_URL: "https://smart-odpady.test" };
  const redirectTarget = "https://redirect-target.invalid/private";
  await runScheduledDataBoxDigest({ scheduledTime: Date.parse(NOW) }, env, {
    fetchImpl: async (url, request) => {
      calls.push({ url, request });
      return new Response(null, { status: 307, headers: { Location: redirectTarget } });
    },
    logger: { log: (...args) => logs.push(["log", ...args]), error: (...args) => logs.push(["error", ...args]) }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://smart-odpady.test/api/data-box-plus/internal-daily-digest");
  assert.equal(calls[0].request.redirect, "manual");
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], "error");
  assert.equal(logs[0][1], "data_box_daily_digest.review");
  assert.equal(logs[0][2].httpStatus, 307);
  assert.equal(logs[0][2].providerAccepted, false);
  assert.ok(!JSON.stringify(logs).includes(redirectTarget));
  assert.ok(!JSON.stringify(logs).includes(env.DATA_BOX_DAILY_DIGEST_TOKEN));
});
