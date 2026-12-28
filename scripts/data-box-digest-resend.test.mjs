import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, after } from "node:test";
import { dataBoxDigestWindow } from "../functions/_lib/data-box-digest-window.js";
import { runDataBoxDailyDigest, dataBoxDigestRecipientsHash } from "../functions/_lib/data-box-daily-digest.js";
import { communicationEmailIdentity } from "../functions/_lib/communication-store.js";
import { dataBoxDigestResendReview, runDataBoxDigestResend } from "../functions/_lib/data-box-digest-resend.js";
import { DATA_BOX_DIGEST_RESENDS_SCHEMA } from "../functions/_lib/data-box-digest-resend-schema.js";
import { onRequest } from "../functions/api/data-box-plus/daily-digest-resend.js";
import { createSessionCookie } from "../functions/_lib/auth.js";

const NOW = "2026-12-02T10:15:00.000Z";
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const SECOND_ID = "22222222-2222-4222-8222-222222222222";
const TEST_RECIPIENTS = Array.from({length:5}, (_, index) => `digest-fixture-${index + 1}@kaiserservis.cz`);
const manager = {id:"resend-manager",email:"manager@example.invalid",role:"management",active:true,
  permissions:[{moduleId:"data-box-plus",action:"manage",allowed:true}]};
const reader = {id:"resend-reader",email:"reader@example.invalid",role:"readonly",active:true,
  permissions:[{moduleId:"data-box-plus",action:"view",allowed:true}]};
const legacyManager = {...manager,id:"resend-legacy-manager",email:"legacy@example.invalid",role:"readonly"};
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Actual network is forbidden in resend tests"); };
after(() => { globalThis.fetch = originalFetch; });

function schema(path, table) {
  const contents = readFileSync(new URL(path, import.meta.url), "utf8");
  const match = contents.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\);`));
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
    const value = { name: `Schránka ${id}`, isds_id: `test-${id}`, slot: 1, connection_status: "ready", last_sync_at: "2026-12-02T10:00:00Z", last_sync_status: "success", ...overrides };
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


async function resendFixture(t, {installSchema = true} = {}) {
  const f = fixture(t);
  if (installSchema) f.messages.exec(DATA_BOX_DIGEST_RESENDS_SCHEMA);
  f.mailbox(); f.message(); f.attachment();
  const window = dataBoxDigestWindow(NOW);
  f.sourceId = `ds-digest-${window.runDate}`;
  f.messages.prepare(`INSERT INTO data_box_daily_digest_runs
    (id,run_date,period_start,period_end,status,claim_owner,recipients_hash,recipient_count,
     mailbox_count,message_count,created_at,updated_at,send_started_at,accepted_at,completed_at)
    VALUES (?,?,?,?, 'accepted','scheduled-owner',?,5,1,1,?,?,?,?,?)`).run(
      f.sourceId, window.runDate, window.periodStart, window.periodEnd,
      await dataBoxDigestRecipientsHash(TEST_RECIPIENTS),
      "2026-12-02T08:00:00.000Z","2026-12-02T08:00:02.000Z","2026-12-02T08:00:01.000Z","2026-12-02T08:00:02.000Z","2026-12-02T08:00:02.000Z");
  f.original = f.messages.prepare("SELECT * FROM data_box_daily_digest_runs").get();
  f.input = {sourceRunId:f.sourceId,requestId:REQUEST_ID,confirmed:true};
  f.run = (input = f.input, options = {}) => runDataBoxDigestResend(f.env, manager, input, {now:NOW,fetchImpl:f.fetchImpl,...options});
  return f;
}

function originalUnchanged(f) {
  assert.deepEqual(f.messages.prepare("SELECT * FROM data_box_daily_digest_runs").get(), f.original);
}

function installUsers(f) {
  const contents = readFileSync(new URL("../migrations/modular/core/0003_remaining_core_schema.sql", import.meta.url), "utf8");
  f.core.exec(contents.match(/CREATE TABLE IF NOT EXISTS users \([\s\S]*?\);/)[0]);
  Object.assign(f.env, {APP_ENV:"production",AUTH_SESSION_SECRET:"synthetic-resend-session-secret",AUTH_USERS_JSON:JSON.stringify([manager,reader,legacyManager])});
}

async function requestFor(env, actor, options = {}) {
  const method = options.method || "GET";
  const headers = {origin:"https://smart-odpady.test","content-type":"application/json",...options.headers};
  if (actor) headers.cookie = (await createSessionCookie(env, actor)).split(";")[0];
  if (options.omitOrigin) delete headers.origin;
  return new Request(`https://smart-odpady.test/api/data-box-plus/daily-digest-resend${options.query || ""}`, {
    method,headers,...(method === "POST" ? {body:options.rawBody ?? JSON.stringify(options.body || {})} : {})
  });
}

test("review is read-only even before schema exists; status lookup avoids the heavy snapshot", async (t) => {
  const f = await resendFixture(t, {installSchema:false});
  f.calls.length = 0;
  const view = await dataBoxDigestResendReview(f.env, {now:NOW});
  assert.equal(view.ready, true); assert.equal(view.source.id, f.sourceId);
  assert.equal(view.review.messageCount, 1); assert.equal(view.review.mailboxCount, 1);
  assert.deepEqual(view.recipients, TEST_RECIPIENTS);
  assert.equal(view.sender.email, communicationEmailIdentity(f.env).fromEmail);
  assert.equal(view.request, null);
  assert.ok(!f.calls.some(({sql}) => /^\s*(CREATE|INSERT|UPDATE|DELETE|ALTER)/i.test(sql)));
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS n FROM data_box_digest_links").get().n, 0);
  assert.equal(f.sent.length, 0);
  f.calls.length = 0;
  const status = await dataBoxDigestResendReview(f.env, {now:NOW,requestId:REQUEST_ID});
  assert.equal(status.review, null);
  assert.ok(!f.calls.some(({sql}) => /FROM data_box_plus_(messages|mailboxes)/.test(sql)));
  originalUnchanged(f);
});

test("authorized manual repeat outside 09h uses current template, original period and exact recipients", async (t) => {
  const f = await resendFixture(t, {installSchema:false});
  f.message("outside", {delivered_at:"2026-12-02T07:00:00Z"});
  f.message("sent", {direction:"sent"});
  const scheduled = await runDataBoxDailyDigest(f.env, {now:NOW,fetchImpl:f.fetchImpl});
  assert.equal(scheduled.status, "not_due");
  const result = await f.run();
  assert.equal(result.status, "accepted"); assert.equal(result.providerAccepted, true);
  assert.equal(result.deliveryConfirmed, false); assert.equal(result.canRetry, false);
  assert.equal(result.messageCount, 1); assert.equal(f.sent.length, 1);
  const payload = f.sent[0].body;
  assert.deepEqual(payload.personalizations, [{to:TEST_RECIPIENTS.map(email => ({email}))}]);
  assert.equal(payload.from.name, "Šarlota Kaiser");
  assert.equal(payload.from.email, communicationEmailIdentity(f.env).fromEmail);
  assert.equal(payload.custom_args.kso_entity_type, "daily-digest-resend");
  assert.deepEqual(payload.tracking_settings.click_tracking, {enable:false,enable_text:false});
  assert.equal(payload.tracking_settings.open_tracking.enable, false);
  assert.equal(f.sent[0].request.redirect, "manual");
  assert.match(payload.content[1].value, /Přeposlat/);
  assert.ok(!payload.content[1].value.includes("Předmět outside"));
  const run = f.messages.prepare("SELECT * FROM data_box_daily_digest_resends").get();
  assert.equal(run.requested_by_user_id, manager.id);
  assert.equal(run.source_run_id, f.sourceId);
  assert.equal(run.period_start, f.original.period_start);
  assert.equal(run.period_end, f.original.period_end);
  const audit = f.messages.prepare("SELECT * FROM communication_messages").get();
  assert.equal(audit.status, "accepted"); assert.equal(audit.sent_at, null);
  assert.equal(JSON.parse(audit.raw_payload).requestedByUserId, manager.id);
  const token = payload.content[1].value.match(/\/prehled\/([A-Za-z0-9_-]{43})/)[1];
  assert.ok(!JSON.stringify([run,audit,f.messages.prepare("SELECT * FROM communication_events").all()]).includes(token));
  assert.equal(f.calls.filter(({sql}) => /^\s*CREATE TABLE/.test(sql)).length, 1);
  originalUnchanged(f);
});

test("runtime bootstrap is identical to migration and only exact missing-own-table triggers it", async (t) => {
  const sql = readFileSync(new URL("../migrations/modular/messages/0010_data_box_daily_digest_resends.sql", import.meta.url), "utf8");
  assert.equal(sql.slice(sql.indexOf("CREATE TABLE")).trim(), DATA_BOX_DIGEST_RESENDS_SCHEMA.trim());
  const f = await resendFixture(t);
  f.hooks.before = (sql) => { if (/SELECT \* FROM data_box_daily_digest_resends/.test(sql)) throw new Error("D1_ERROR: database permission denied"); };
  await assert.rejects(dataBoxDigestResendReview(f.env, {now:NOW}), /permission denied/);
  await assert.rejects(f.run(), /permission denied/);
  assert.equal(f.calls.some(({sql}) => /^\s*CREATE/.test(sql)), false);
  assert.equal(f.sent.length, 0);
  originalUnchanged(f);
});

test("invalid confirmation, changed recipients and ineligible source fail before schema or grants", async (t) => {
  const f = await resendFixture(t, {installSchema:false});
  for (const body of [
    {...f.input,confirmed:false}, {...f.input,confirmed:"true"}, {...f.input,requestId:"not-a-uuid"},
    {...f.input,recipients:TEST_RECIPIENTS}, {...f.input,force:true}, {...f.input,periodStart:"2026-01-01"},
    {...f.input,from:"other@example.invalid"}, {...f.input,html:"untrusted"}
  ]) await assert.rejects(f.run(body), error => error.status === 400);
  const originalRecipients = f.env.DATA_BOX_DAILY_DIGEST_RECIPIENTS;
  f.env.DATA_BOX_DAILY_DIGEST_RECIPIENTS = TEST_RECIPIENTS.map((email,index) => index ? email : "changed-fixture@kaiserservis.cz").join(",");
  await assert.rejects(f.run(), {code:"digest_resend_recipients_changed"});
  f.env.DATA_BOX_DAILY_DIGEST_RECIPIENTS = originalRecipients;
  await assert.rejects(f.run(f.input, {now:"2026-12-03T10:15:00Z"}), {code:"digest_resend_source_not_today"});
  f.messages.prepare("UPDATE data_box_daily_digest_runs SET status='unknown'").run();
  await assert.rejects(f.run(), {code:"digest_resend_source_unavailable"});
  assert.equal(f.calls.some(({sql}) => /^\s*CREATE/.test(sql)), false);
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS n FROM data_box_digest_links").get().n, 0);
  assert.equal(f.sent.length, 0);
});

test("same UUID, different UUID and reload all keep one durable manual delivery", async (t) => {
  const f = await resendFixture(t);
  const results = await Promise.all([f.run(), f.run(), f.run({...f.input,requestId:SECOND_ID})]);
  assert.equal(f.sent.length, 1);
  assert.equal(results.filter(result => result.providerAccepted).length >= 1, true);
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS n FROM data_box_daily_digest_resends").get().n, 1);
  const repeat = await f.run({...f.input,requestId:SECOND_ID});
  assert.equal(repeat.duplicatePrevented, true); assert.equal(repeat.requestId, REQUEST_ID);
  const reload = await dataBoxDigestResendReview(f.env, {now:NOW});
  assert.equal(reload.ready, false); assert.equal(reload.request.requestId, REQUEST_ID);
  assert.equal(reload.request.status, "accepted"); assert.equal(reload.review, null);
  assert.equal(f.sent.length, 1);
  originalUnchanged(f);
});

test("network, redirect and 5xx outcomes remain unknown and cannot be sent again", async (t) => {
  for (const response of [null,302,503]) {
    const f = await resendFixture(t);
    let calls = 0;
    const result = await f.run(f.input, {fetchImpl:async (url, request) => {
      calls++; assert.equal(url, "https://api.sendgrid.com/v3/mail/send"); assert.equal(request.redirect, "manual");
      if (response === null) throw new Error("response lost");
      return new Response(null, {status:response,headers:response === 302 ? {location:"https://other.invalid"} : {}});
    }});
    assert.equal(result.status, "unknown"); assert.equal(result.canRetry, false);
    assert.equal(result.requiresReview, true);
    await f.run(); await f.run({...f.input,requestId:SECOND_ID});
    assert.equal(f.sent.length, 0); assert.equal(calls, 1);
    assert.equal((await dataBoxDigestResendReview(f.env, {now:NOW})).ready, false);
    originalUnchanged(f);
  }
});

test("accepted provider with lost state write is fenced by sending; rejection also cannot resend", async (t) => {
  const f = await resendFixture(t);
  f.hooks.before = (sql) => { if (/SET status = \?, provider_http_status/.test(sql)) throw new Error("write response lost"); };
  const accepted = await f.run();
  assert.equal(accepted.providerAccepted, true); assert.equal(accepted.status, "sending");
  assert.equal(accepted.requiresReview, true); assert.equal(accepted.statePersisted, false);
  f.hooks.before = null;
  await f.run({...f.input,requestId:SECOND_ID}); assert.equal(f.sent.length, 1);
  const rejected = await resendFixture(t);
  const failed = await rejected.run(rejected.input, {fetchImpl:async () => new Response(null,{status:400})});
  assert.equal(failed.status, "failed"); assert.equal(failed.canRetry, false);
  await rejected.run(); assert.equal(rejected.sent.length, 0);
  assert.equal(rejected.messages.prepare("SELECT COUNT(*) AS n FROM data_box_digest_links WHERE revoked_at IS NULL").get().n, 0);
  originalUnchanged(f); originalUnchanged(rejected);
});

test("only explicit same-ID retry can resume a provably pre-provider failure", async (t) => {
  const f = await resendFixture(t);
  f.hooks.before = (sql) => { if (/INSERT INTO data_box_digest_links/.test(sql)) throw new Error("temporary link write failure"); };
  const failed = await f.run();
  assert.equal(failed.status, "failed"); assert.equal(failed.canRetry, true);
  assert.equal(f.sent.length, 0);
  const changedId = await f.run({...f.input,requestId:SECOND_ID});
  assert.equal(changedId.duplicatePrevented, true); assert.equal(changedId.attemptCount, 1);
  assert.equal((await dataBoxDigestResendReview(f.env, {now:NOW})).request.requestId, REQUEST_ID);
  f.hooks.before = null;
  const retried = await f.run();
  assert.equal(retried.status, "accepted"); assert.equal(retried.attemptCount, 2);
  assert.equal(f.sent.length, 1);
  originalUnchanged(f);
});

test("expired composing owner cannot send or revoke replacement links", async (t) => {
  const f = await resendFixture(t);
  let release;
  let entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  let calls = 0;
  const originalHead = f.env.SMART_ODPADY_DOCUMENTS.head;
  f.env.SMART_ODPADY_DOCUMENTS.head = async (key) => {
    if (++calls === 1) { entered(); await gate; }
    return originalHead(key);
  };
  let instant = NOW;
  const old = f.run(f.input, {clock:() => new Date(instant)});
  await started;
  instant = "2026-12-02T10:26:00Z";
  const replacement = await f.run(f.input, {now:instant});
  assert.equal(replacement.status, "accepted");
  release(); await old;
  assert.equal(f.sent.length, 1);
  const token = f.sent[0].body.content[1].value.match(/\/prehled\/([A-Za-z0-9_-]{43})/)[1];
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token)))].map(byte => byte.toString(16).padStart(2,"0")).join("");
  assert.equal(f.messages.prepare("SELECT revoked_at FROM data_box_digest_links WHERE token_hash=?").get(hash).revoked_at, null);
  assert.equal(f.messages.prepare("SELECT status FROM data_box_daily_digest_resends").get().status, "accepted");
  originalUnchanged(f);
});

test("a delayed post-claim SELECT never adopts another owner's authorization", async (t) => {
  const f = await resendFixture(t);
  let changed = false;
  f.hooks.before = (sql) => {
    if (!changed && /SELECT \* FROM data_box_daily_digest_resends WHERE request_id/.test(sql)
      && f.messages.prepare("SELECT COUNT(*) AS n FROM data_box_daily_digest_resends").get().n) {
      changed = true;
      f.messages.prepare("UPDATE data_box_daily_digest_resends SET claim_owner='replacement-owner'").run();
    }
  };
  const result = await f.run();
  assert.equal(result.duplicatePrevented, true); assert.equal(f.sent.length, 0);
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS n FROM data_box_digest_links").get().n, 0);
  originalUnchanged(f);
});

test("route requires signed current manage permission, origin and bounded explicit JSON", async (t) => {
  const f = await resendFixture(t, {installSchema:false}); installUsers(f);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,null)})).status, 401);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,reader)})).status, 403);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,legacyManager)})).status, 403,
    "Readonly cannot resend through a legacy positive grant");
  const authorized = await onRequest({env:f.env,request:await requestFor(f.env,manager)});
  assert.equal(authorized.status, 200); assert.equal(authorized.headers.get("cache-control"), "no-store");
  for (const options of [
    {omitOrigin:true}, {headers:{origin:"https://other.invalid"}}, {headers:{"sec-fetch-site":"cross-site"}}
  ]) assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager,{method:"POST",body:f.input,...options})})).status, 403);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager,{method:"POST",body:f.input,headers:{"content-type":"text/plain"}})})).status, 415);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager,{method:"POST",rawBody:" ".repeat(2049)})})).status, 413);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager,{method:"POST",rawBody:"invalid"})})).status, 400);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager,{method:"POST",body:{...f.input,force:true}})})).status, 400);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager,{query:"?requestId=invalid"})})).status, 400);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager,{method:"HEAD"})})).status, 405);
  f.env.AUTH_USERS_JSON = JSON.stringify([{...manager,active:false}]);
  assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager)})).status, 401);
  f.env.AUTH_USERS_JSON = JSON.stringify([manager]);
  f.env.DB_CORE = {prepare() { return {async all() { throw new Error("Synthetic directory unavailable"); }}; }};
  const savedConsoleError = console.error;
  console.error = () => {};
  try {
    assert.equal((await onRequest({env:f.env,request:await requestFor(f.env,manager,{method:"POST",body:f.input})})).status, 503,
      "An unavailable current directory cannot fall back to configured permissions for sending");
  } finally { console.error = savedConsoleError; }
  assert.equal(f.calls.some(({sql}) => /^\s*CREATE/.test(sql)), false);
  assert.equal(f.sent.length, 0); originalUnchanged(f);
});
