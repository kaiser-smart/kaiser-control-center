import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  DATA_BOX_DIGEST_LINK_ROUTE,
  issueDataBoxDigestLink,
  revokeDataBoxDigestLink,
  revokeDataBoxDigestLinksForRun,
  revokeDataBoxDigestLinksForDailyRun,
  dataBoxDigestMessageResponse,
  dataBoxDigestAttachmentResponse
} from "../functions/_lib/data-box-digest-links.js";
import { onRequest as messageRoute } from "../functions/datove-schranky-plus/prehled/[token].js";
import { onRequest as attachmentRoute } from "../functions/datove-schranky-plus/prehled/[token]/prilohy/[attachmentId].js";
import { onRequest as revokeRoute } from "../functions/api/data-box-plus/digest-links/revoke.js";
import { createSessionCookie } from "../functions/_lib/auth.js";

const NOW = "2026-12-02T08:00:00.000Z";
const baseSchema = readFileSync(new URL("../migrations/modular/messages/0005_remaining_messages_schema.sql", import.meta.url), "utf8");
const linkMigration = readFileSync(new URL("../migrations/modular/messages/0008_data_box_digest_links.sql", import.meta.url), "utf8");

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const table of ["data_box_plus_messages", "data_box_plus_attachments"]) {
    const match = baseSchema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
    assert.ok(match, `Production table ${table} must exist`);
    sqlite.exec(match[0]);
  }
  sqlite.exec(linkMigration);
  const sqlCalls = [];
  const DB_MESSAGES = {
    prepare(sql) {
      const create = (values = []) => ({
        bind(...args) { return create(args); },
        async first(column) { sqlCalls.push(sql); const row = sqlite.prepare(sql).get(...values) || null; return column && row ? row[column] : row; },
        async all() { sqlCalls.push(sql); return { results: sqlite.prepare(sql).all(...values) }; },
        async run() { sqlCalls.push(sql); const result = sqlite.prepare(sql).run(...values); return { success: true, meta: { changes: Number(result.changes) } }; }
      });
      return create();
    }
  };
  const insertMessage = sqlite.prepare(`INSERT INTO data_box_plus_messages
    (id, mailbox_id, isds_message_id, direction, sender_name, sender_box_id, recipient_name, recipient_box_id, subject, delivered_at, summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertMessage.run("message-a", "box-a", "TEST-1001", "received", "Testovací úřad", "test-aa", "Testovací firma", "test-bb", 'Předmět <script>alert("x")</script>', "2026-12-01T10:15:00Z", "INTERNAL AI SUMMARY MUST STAY PRIVATE");
  insertMessage.run("message-b", "box-b", "TEST-1002", "received", "Jiný testovací úřad", "test-cc", "Jiná testovací firma", "test-dd", "Cizí zpráva", "2026-12-01T10:20:00Z", "PRIVATE");
  insertMessage.run("message-sent", "box-a", "TEST-1003", "sent", "Testovací firma", "test-bb", "Testovací úřad", "test-aa", "Odeslaná zpráva", "2026-12-01T10:30:00Z", "PRIVATE");
  const insertAttachment = sqlite.prepare(`INSERT INTO data_box_plus_attachments
    (id,message_id,file_name,mime_type,size_bytes,storage_key,storage_status) VALUES (?,?,?,?,?,?,?)`);
  const objects = new Map([
    ["private/a.pdf", new TextEncoder().encode("%PDF-1.7 TEST PDF BYTES")],
    ["private/b.pdf", new TextEncoder().encode("%PDF-1.7 OTHER MESSAGE")],
    ["private/html", new TextEncoder().encode("<script>must not execute</script>")]
  ]);
  insertAttachment.run("attachment-a", "message-a", "Příloha.pdf", "application/pdf", 21, "private/a.pdf", "Stažená");
  insertAttachment.run("attachment-b", "message-b", "Cizí.pdf", "application/pdf", 22, "private/b.pdf", "Stažená");
  insertAttachment.run("attachment-html", "message-a", 'test\r\nInjected: yes".html', "text/html", 39, "private/html", "Stažená");
  insertAttachment.run("attachment-missing", "message-a", "Nedostupná.pdf", "application/pdf", 42, "private/missing", "Stažená");
  const bucketCalls = [];
  const SMART_ODPADY_DOCUMENTS = {
    async head(key) { bucketCalls.push(["head", key]); const data = objects.get(key); return data ? { size: data.byteLength } : null; },
    async get(key) { bucketCalls.push(["get", key]); const data = objects.get(key); return data ? { size: data.byteLength, body: data } : null; }
  };
  return {
    sqlite, sqlCalls, bucketCalls, objects, insertAttachment,
    env: { DB_MESSAGES, SMART_ODPADY_DOCUMENTS, DATA_BOX_DIGEST_LINKS_ENABLED: "true", APP_BASE_URL: "https://smart-odpady.test" }
  };
}

function context(env, link, { method = "GET", attachmentId, preview = false } = {}) {
  const token = new URL(link.url).pathname.split("/").at(-1);
  const path = attachmentId ? `${link.url}/prilohy/${encodeURIComponent(attachmentId)}${preview ? "?preview=1" : ""}` : link.url;
  return { request: new Request(path, { method }), env, params: { token, ...(attachmentId ? { attachmentId } : {}) } };
}

test("disabled by default; issuance requires explicit server switch", async () => {
  const f = fixture();
  delete f.env.DATA_BOX_DIGEST_LINKS_ENABLED;
  await assert.rejects(issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW }), { code: "data_box_digest_links_disabled" });
  const response = await dataBoxDigestMessageResponse({ request: new Request("https://smart-odpady.test/x"), env: f.env, params: { token: "a".repeat(43) } }, { now: NOW });
  assert.equal(response.status, 404);
  assert.equal(f.sqlCalls.length, 0);
  f.sqlite.close();
});

test("issue stores a hash only, scopes the message and includes unavailable files", async () => {
  const f = fixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  assert.equal(link.expiresAt, "2027-01-01T08:00:00.000Z");
  assert.ok(link.url.startsWith(`https://smart-odpady.test${DATA_BOX_DIGEST_LINK_ROUTE}/`));
  const token = new URL(link.url).pathname.split("/").at(-1);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const row = f.sqlite.prepare("SELECT * FROM data_box_digest_links").get();
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(row).includes(token), false);
  assert.equal(row.message_id, "message-a");
  assert.equal(link.attachments.length, 3);
  assert.ok(link.attachments.find((file) => file.id === "attachment-a").previewUrl);
  const missing = link.attachments.find((file) => file.id === "attachment-missing");
  assert.equal(missing.available, false);
  assert.equal(missing.url, null);
  assert.ok(!("previewUrl" in missing));
  await assert.rejects(issueDataBoxDigestLink(f.env, { messageId: "message-sent", runId: "run-a", now: NOW }), { code: "data_box_digest_message_not_found" });
  f.sqlite.close();
});

test("public message view escapes data, projects metadata and performs only reads", async () => {
  const f = fixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  f.sqlCalls.length = 0;
  const response = await dataBoxDigestMessageResponse(context(f.env, link), { now: NOW });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("&lt;script&gt;"));
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("INTERNAL AI SUMMARY"), false);
  assert.equal(html.includes("Cizí zpráva"), false);
  assert.ok(html.includes("Otevřít náhled PDF"));
  assert.ok(html.includes("Příloha zatím není dostupná"));
  assert.ok(f.sqlCalls.every((sql) => /^\s*SELECT\b/i.test(sql)));
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
  assert.match(response.headers.get("X-Robots-Tag"), /noindex/);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(response.headers.get("Content-Security-Policy"), /default-src 'none'/);
  f.sqlite.close();
});

test("one capability cannot read sibling messages or newly added attachments", async () => {
  const f = fixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  f.insertAttachment.run("attachment-later", "message-a", "Později.pdf", "application/pdf", 21, "private/a.pdf", "Stažená");
  f.bucketCalls.length = 0;
  for (const attachmentId of ["attachment-b", "attachment-later", "../../private/b.pdf"]) {
    const response = await dataBoxDigestAttachmentResponse(context(f.env, link, { attachmentId }), { now: NOW });
    assert.equal(response.status, 404);
  }
  assert.equal(f.bucketCalls.length, 0);
  const view = await dataBoxDigestMessageResponse(context(f.env, link), { now: NOW });
  assert.equal((await view.text()).includes("Později.pdf"), false);
  f.sqlite.close();
});

test("attachment-to-message relation is rechecked even after issuance", async () => {
  const f = fixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  f.sqlite.prepare("UPDATE data_box_plus_attachments SET message_id = ? WHERE id = ?").run("message-b", "attachment-a");
  const response = await dataBoxDigestAttachmentResponse(context(f.env, link, { attachmentId: "attachment-a" }), { now: NOW });
  assert.equal(response.status, 404);
  f.sqlite.close();
});

test("private R2 bytes stream only after grant validation; PDF preview is explicit", async () => {
  const f = fixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  f.sqlCalls.length = 0;
  const download = await dataBoxDigestAttachmentResponse(context(f.env, link, { attachmentId: "attachment-a" }), { now: NOW });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), "%PDF-1.7 TEST PDF BYTES");
  assert.match(download.headers.get("Content-Disposition"), /^attachment;/);
  const preview = await dataBoxDigestAttachmentResponse(context(f.env, link, { attachmentId: "attachment-a", preview: true }), { now: NOW });
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("Content-Disposition"), /^inline;/);
  assert.match(preview.headers.get("Content-Security-Policy"), /sandbox/);
  const active = await dataBoxDigestAttachmentResponse(context(f.env, link, { attachmentId: "attachment-html", preview: true }), { now: NOW });
  assert.equal(active.headers.get("Content-Type"), "application/octet-stream");
  assert.match(active.headers.get("Content-Disposition"), /^attachment;/);
  assert.doesNotMatch(active.headers.get("Content-Disposition"), /[\r\n]/);
  assert.equal(active.headers.get("Injected"), null);
  assert.ok(f.sqlCalls.every((sql) => /^\s*SELECT\b/i.test(sql)));
  f.sqlite.close();
});

test("expired, revoked, malformed and disabled capabilities deny access", async () => {
  const f = fixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  assert.equal((await dataBoxDigestMessageResponse(context(f.env, link), { now: link.expiresAt })).status, 404);
  assert.equal((await revokeDataBoxDigestLink(f.env, link.id, { now: NOW })).revoked, 1);
  assert.equal((await dataBoxDigestMessageResponse(context(f.env, link), { now: NOW })).status, 404);
  assert.equal((await dataBoxDigestAttachmentResponse(context(f.env, link, { attachmentId: "attachment-a" }), { now: NOW })).status, 404);
  const other = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-b", now: NOW });
  const altered = context(f.env, other);
  altered.params.token = "' OR 1=1 --";
  assert.equal((await dataBoxDigestMessageResponse(altered, { now: NOW })).status, 404);
  altered.params.token = "a".repeat(43);
  assert.equal((await dataBoxDigestMessageResponse(altered, { now: NOW })).status, 404);
  f.env.DATA_BOX_DIGEST_LINKS_ENABLED = "false";
  assert.equal((await dataBoxDigestMessageResponse(context(f.env, other), { now: NOW })).status, 404);
  f.sqlite.close();
});

test("run revocation is bounded and cannot revoke a different run", async () => {
  const f = fixture();
  const one = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  const two = await issueDataBoxDigestLink(f.env, { messageId: "message-b", runId: "run-b", now: NOW });
  assert.equal((await revokeDataBoxDigestLinksForRun(f.env, "run-a", { now: NOW })).revoked, 1);
  assert.equal((await dataBoxDigestMessageResponse(context(f.env, one), { now: NOW })).status, 404);
  assert.equal((await dataBoxDigestMessageResponse(context(f.env, two), { now: NOW })).status, 200);
  f.sqlite.close();
});

test("GET/HEAD only, no session required, no operational writes", async () => {
  const f = fixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  f.sqlCalls.length = 0;
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal((await messageRoute(context(f.env, link, { method }))).status, 405);
    assert.equal((await attachmentRoute(context(f.env, link, { method, attachmentId: "attachment-a" }))).status, 405);
  }
  assert.equal(f.sqlCalls.length, 0);
  const head = await dataBoxDigestAttachmentResponse(context(f.env, link, { method: "HEAD", attachmentId: "attachment-a" }), { now: NOW });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.ok(f.bucketCalls.some(([method, key]) => method === "head" && key === "private/a.pdf"));
  f.sqlite.close();
});

test("errors fail closed without leaking token, DB detail or R2 storage key", async () => {
  const f = fixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  f.env.DB_MESSAGES = { prepare() { throw new Error("SQL PRIVATE DATA SHOULD NOT LEAK"); } };
  const response = await dataBoxDigestMessageResponse(context(f.env, link), { now: NOW });
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.equal(body.includes("SQL PRIVATE"), false);
  assert.equal(body.includes(new URL(link.url).pathname.split("/").at(-1)), false);
  assert.equal(body.includes("private/a.pdf"), false);
  f.sqlite.close();
});

test("invalid TTL, origin and sent direction fail before issuing capability", async () => {
  const f = fixture();
  for (const ttlDays of [0, -1, 91, 1.5, NaN]) {
    await assert.rejects(issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW, ttlDays }));
  }
  f.env.APP_BASE_URL = "http://unsafe.test";
  await assert.rejects(issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW }), { code: "data_box_digest_origin_invalid" });
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM data_box_digest_links").get().count, 0);
  f.sqlite.close();
});

const manager = { id: "digest-test-manager", email: "manager@example.test", role: "management", active: true,
  permissions: [{ moduleId: "data-box-plus", action: "manage", allowed: true }] };
const reader = { id: "digest-test-reader", email: "reader@example.test", role: "readonly", active: true,
  permissions: [{ moduleId: "data-box-plus", action: "view", allowed: true }] };

const legacyManager = { ...manager, id: "digest-legacy-manager", email: "legacy@example.test", role: "readonly" };

function managementFixture() {
  const f = fixture();
  Object.assign(f.env, { APP_ENV: "production", AUTH_SESSION_SECRET: "synthetic-session-secret-for-isolated-tests",
    AUTH_USERS_JSON: JSON.stringify([manager, reader, legacyManager]),
    DB_CORE: { prepare() { return { async all() { return { results: [] }; } }; } }
  });
  return f;
}

async function managementRequest(env, person, payload, options = {}) {
  const headers = { origin: "https://smart-odpady.test", "content-type": "application/json", ...options.headers };
  if (person) headers.cookie = (await createSessionCookie(env, person)).split(";")[0];
  if (options.omitOrigin) delete headers.origin;
  const method = options.method || "POST";
  return new Request("https://smart-odpady.test/api/data-box-plus/digest-links/revoke", {
    method, headers, ...(["GET", "HEAD"].includes(method) ? {} : { body: options.rawBody ?? JSON.stringify(payload) })
  });
}

test("revoke administration requires actual signed session, manage permission and current directory", async () => {
  const f = managementFixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  const send = async (person) => revokeRoute({ env: f.env, request: await managementRequest(f.env, person, { linkId: link.id }) });
  f.sqlCalls.length = 0;
  assert.equal((await send(null)).status, 401);
  assert.equal((await send(reader)).status, 403);
  assert.equal((await send(legacyManager)).status, 403, "Readonly cannot revoke links through a legacy positive grant");
  f.env.AUTH_USERS_JSON = JSON.stringify([{ ...manager, active: false }]);
  assert.equal((await send(manager)).status, 401);
  f.env.AUTH_USERS_JSON = JSON.stringify([manager]);
  delete f.env.DB_CORE;
  assert.equal((await send(manager)).status, 503);
  assert.equal(f.sqlCalls.length, 0, "Denied requests must not access the grant table");
  f.sqlite.close();
});

test("revoke administration rejects CSRF, invalid fields, non-JSON, oversize and unsupported methods", async () => {
  const f = managementFixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  const send = async (payload, options) => revokeRoute({ env: f.env, request: await managementRequest(f.env, manager, payload, options) });
  f.sqlCalls.length = 0;
  assert.equal((await send({ linkId: link.id }, { headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await send({ linkId: link.id }, { omitOrigin: true })).status, 403);
  assert.equal((await send({ linkId: link.id }, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await send({ linkId: link.id }, { headers: { "content-type": "text/plain" } })).status, 415);
  for (const payload of [null, [], {}, { linkId: link.id, runId: "ds-digest-2026-12-02" },
    { linkId: link.id, actorId: "forged-user" }, { token: "a".repeat(43) }, { linkId: "" },
    { linkId: "' OR 1=1 --" }, { runId: "ds-digest-2026-12-02:%" }, { runId: "ds-digest-2026-12-02:attempt-a" }]) {
    assert.equal((await send(payload)).status, 400);
  }
  assert.equal((await send(null, { rawBody: "{" })).status, 400);
  assert.equal((await send({ linkId: "a".repeat(3000) })).status, 413);
  for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
    const response = await send({ linkId: link.id }, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("Allow"), "POST");
  }
  assert.equal(f.sqlCalls.length, 0);
  f.sqlite.close();
});

test("authorized single-link revoke is idempotent and audits server actor without returning capability", async () => {
  const f = managementFixture();
  const link = await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: "run-a", now: NOW });
  const other = await issueDataBoxDigestLink(f.env, { messageId: "message-b", runId: "run-b", now: NOW });
  const send = async () => revokeRoute({ env: f.env, request: await managementRequest(f.env, manager, { linkId: link.id }) });
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { revoked: 1 });
  assert.deepEqual(await (await send()).json(), { revoked: 0 });
  const row = f.sqlite.prepare("SELECT revoked_at, revoked_by FROM data_box_digest_links WHERE id = ?").get(link.id);
  assert.ok(row.revoked_at);
  assert.equal(row.revoked_by, manager.id);
  assert.equal((await dataBoxDigestMessageResponse(context(f.env, link), { now: NOW })).status, 404);
  assert.equal((await dataBoxDigestMessageResponse(context(f.env, other), { now: NOW })).status, 200);
  f.sqlite.close();
});

test("management revokes all exact day attempts while retry cleanup remains scoped to one attempt", async () => {
  const f = managementFixture();
  const runId = "ds-digest-2026-12-02";
  for (const suffix of ["", ":attempt-a", ":attempt-b", "1:attempt-c"]) {
    await issueDataBoxDigestLink(f.env, { messageId: "message-a", runId: runId + suffix, now: NOW });
  }
  await issueDataBoxDigestLink(f.env, { messageId: "message-b", runId: "ds-digest-2026-12-03:attempt-a", now: NOW });
  assert.equal((await revokeDataBoxDigestLinksForRun(f.env, `${runId}:attempt-a`, { now: NOW })).revoked, 1);
  const response = await revokeRoute({ env: f.env, request: await managementRequest(f.env, manager, { runId }) });
  assert.deepEqual(await response.json(), { revoked: 2 });
  const active = f.sqlite.prepare("SELECT digest_run_id FROM data_box_digest_links WHERE revoked_at IS NULL ORDER BY digest_run_id").all();
  assert.deepEqual(active.map((row) => row.digest_run_id), [runId + "1:attempt-c", "ds-digest-2026-12-03:attempt-a"]);
  const audit = f.sqlite.prepare("SELECT revoked_by FROM data_box_digest_links WHERE digest_run_id = ?").get(`${runId}:attempt-a`);
  assert.equal(audit.revoked_by, null, "Previously revoked attempt keeps its original revocation actor");
  await assert.rejects(revokeDataBoxDigestLinksForDailyRun(f.env, "ds-digest-%", { now: NOW }));
  f.sqlite.close();
});

test("revoke storage failures redact internal errors", async () => {
  const f = managementFixture();
  f.env.DB_MESSAGES = { prepare() { throw new Error("SQL PRIVATE DATA SHOULD NOT LEAK"); } };
  const response = await revokeRoute({ env: f.env, request: await managementRequest(f.env, manager, { linkId: "dslink-test" }) });
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /SQL PRIVATE/);
  f.sqlite.close();
});
