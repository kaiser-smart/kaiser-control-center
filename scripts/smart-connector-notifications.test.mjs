import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { onRequestGet, onRequestPatch } from "../functions/api/notifications/[id]/review.js";
import { onRequestGet as listRoute } from "../functions/api/notifications.js";
import { createSessionCookie } from "../functions/_lib/auth.js";
import { bindSmartConnectorActor } from "../functions/_lib/smart-connector-actor.js";
import { NOTIFICATION_REVIEW_SCHEMA } from "../functions/_lib/notification-review-store.js";

const origin = "https://smart-odpady.ai";
const date = "2026-01-05T12:00:00.000Z";
const migration = (path) => readFileSync(new URL(`../migrations/${path}`, import.meta.url), "utf8");

function d1(sqlite) {
  const calls = [];
  function statement(sql, values = []) {
    function run(method) {
      calls.push({ sql, values, method });
      const stmt = sqlite.prepare(sql);
      if (method === "first") return stmt.get(...values) || null;
      if (method === "all") return { results: stmt.all(...values) };
      return { success: true, meta: stmt.run(...values) };
    }
    return {
      bind: (...args) => statement(sql, args),
      async first() { return run("first"); },
      async all() { return run("all"); },
      async run() { return run("run"); }
    };
  }
  return { calls, prepare: (sql) => statement(sql) };
}

function fixture(t, count = 1) {
  const core = new DatabaseSync(":memory:");
  const messages = new DatabaseSync(":memory:");
  t.after(() => { core.close(); messages.close(); });
  for (const name of ["0001_create_users.sql", "0002_add_user_manager.sql"]) core.exec(migration(name));
  for (const name of ["0001_messages_foundation.sql", "0003_notification_logs_legacy_compatibility.sql"]) {
    messages.exec(migration(`modular/messages/${name}`));
  }
  for (const id of ["review-user-1", "review-user-2"]) {
    core.prepare("INSERT INTO users (id,name,email,role,status,active,created_at,updated_at) VALUES (?,?,?,'admin','active',1,?,?)")
      .run(id, id, `${id}@example.test`, date, date);
  }
  const insert = messages.prepare(`INSERT INTO notification_logs
    (id,type,channel,recipient,status,related_entity_type,related_entity_id,created_at,subject,message_preview,provider,provider_message_id,attempts,updated_at)
    VALUES (?,'version_news_email','email','recipient@example.test','sent','version','test-version',?,'Test subject','Test body','test-provider',?,2,?)`);
  for (let i = 1; i <= count; i++) insert.run(`notification-${i}`, date, `provider-${i}`, date);
  const messagesDb = d1(messages);
  const env = { DB_CORE: d1(core), DB_MESSAGES: messagesDb, APP_ENV: "production", AUTH_SESSION_SECRET: "isolated-test-only-session-secret-never-deployed" };
  return { core, messages, env, messagesDb };
}

function request(options = {}) {
  const { method = "GET", id = "notification-1", userId = "review-user-1", body, rawBody, headers = {}, url } = options;
  const requestHeaders = new Headers({ Origin: origin, "Content-Type": "application/json" });
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) requestHeaders.delete(name);
    else requestHeaders.set(name, value);
  }
  const req = new Request(url || `${origin}/api/notifications/${id}/review`, {
    method,
    headers: requestHeaders,
    ...(method === "GET" ? {} : { body: rawBody ?? JSON.stringify(body) })
  });
  if (userId) bindSmartConnectorActor(req, { userId, scopes: ["smart:read", "smart:write"] });
  return req;
}

function read(f, options = {}) {
  return onRequestGet({ env: f.env, request: request(options), params: { id: options.id || "notification-1" } });
}

function write(f, body, options = {}) {
  return onRequestPatch({ env: f.env, request: request({ ...options, method: "PATCH", body }), params: { id: options.id || "notification-1" } });
}

function hasReviewTable(f) {
  return Boolean(f.messages.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notification_reviews'").get());
}

test("notification reads return personal defaults without creating a table", async (t) => {
  const f = fixture(t);
  const response = await read(f);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).review, {
    notificationId: "notification-1", userId: "review-user-1", reviewed: false,
    note: "", revision: 0, reviewedAt: "", createdAt: "", updatedAt: ""
  });
  const listed = await listRoute({ env: f.env, request: request({ url: `${origin}/api/notifications?dateFrom=2026-01-05&dateTo=2026-01-05` }) });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).items[0].review.revision, 0);
  assert.equal(hasReviewTable(f), false);
  assert.equal(f.messagesDb.calls.some(({ sql }) => /^(?:CREATE|INSERT|UPDATE|DELETE)/i.test(sql.trim())), false);
});

test("notification review persists, preserves omitted fields and leaves delivery data unchanged", async (t) => {
  const f = fixture(t);
  const original = f.messages.prepare("SELECT * FROM notification_logs").get();
  const first = await write(f, { expectedRevision: 0, reviewed: true, note: "Ověřeno v evidenci." });
  assert.equal(first.status, 200);
  const saved = (await first.json()).review;
  assert.equal(saved.revision, 1);
  assert.equal(saved.reviewed, true);
  assert.ok(saved.reviewedAt);
  assert.deepEqual((await (await read(f)).json()).review, saved);
  const changed = (await (await write(f, { expectedRevision: 1, note: "Doplněná poznámka." })).json()).review;
  assert.equal(changed.reviewed, true);
  assert.equal(changed.reviewedAt, saved.reviewedAt);
  assert.equal(changed.revision, 2);
  assert.ok(changed.updatedAt > saved.updatedAt);
  const reopened = (await (await write(f, { expectedRevision: 2, reviewed: false })).json()).review;
  assert.equal(reopened.note, "Doplněná poznámka.");
  assert.equal(reopened.reviewedAt, "");
  assert.equal(reopened.revision, 3);
  assert.deepEqual(f.messages.prepare("SELECT * FROM notification_logs").get(), original);
});

test("reviews belong only to the authenticated user and caller-supplied identity is rejected", async (t) => {
  const f = fixture(t);
  await write(f, { expectedRevision: 0, reviewed: true, note: "Soukromá kontrola A" });
  const other = (await (await read(f, { userId: "review-user-2" })).json()).review;
  assert.equal(other.revision, 0);
  assert.equal(other.note, "");
  assert.equal((await write(f, { expectedRevision: 0, note: "Kontrola B" }, { userId: "review-user-2" })).status, 200);
  assert.equal((await write(f, { expectedRevision: 1, userId: "review-user-2", note: "Pokus" })).status, 400);
  assert.equal((await (await read(f)).json()).review.note, "Soukromá kontrola A");
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS n FROM notification_reviews").get().n, 2);
});

test("optimistic revisions reject stale and concurrent writes without overwriting the winner", async (t) => {
  const f = fixture(t);
  const created = await Promise.all(["A", "B"].map((note) => write(f, { expectedRevision: 0, note })));
  assert.deepEqual(created.map((response) => response.status).sort(), [200, 409]);
  assert.equal(f.messages.prepare("SELECT COUNT(*) AS n FROM notification_reviews").get().n, 1);
  const updated = await Promise.all(["C", "D"].map((note) => write(f, { expectedRevision: 1, note })));
  assert.deepEqual(updated.map((response) => response.status).sort(), [200, 409]);
  const winner = (await updated.find((response) => response.status === 200).json()).review;
  assert.equal(winner.revision, 2);
  assert.deepEqual((await (await read(f)).json()).review, winner);
  assert.equal((await write(f, { expectedRevision: 1, note: "stale" })).status, 409);
});

test("missing notifications and invalid identifiers never create review storage", async (t) => {
  const f = fixture(t);
  assert.equal((await read(f, { id: "missing" })).status, 404);
  assert.equal((await write(f, { expectedRevision: 0, note: "test" }, { id: "missing" })).status, 404);
  for (const id of ["../notification-1", "notification 1", "x".repeat(201)]) {
    assert.equal((await read(f, { id })).status, 400);
    assert.equal((await write(f, { expectedRevision: 0, note: "test" }, { id })).status, 400);
  }
  assert.equal((await write(f, { expectedRevision: 1, note: "stale" })).status, 409);
  assert.equal(hasReviewTable(f), false);
});

test("body validation rejects malformed input before any mutation", async (t) => {
  const f = fixture(t);
  const invalid = [null, [], "text", {}, { expectedRevision: 0 }, { expectedRevision: "0", note: "x" },
    { expectedRevision: -1, note: "x" }, { expectedRevision: 1.5, note: "x" },
    { expectedRevision: Number.MAX_SAFE_INTEGER, note: "x" }, { expectedRevision: 0, reviewed: "true" },
    { expectedRevision: 0, note: null }, { expectedRevision: 0, note: "x".repeat(2001) },
    { expectedRevision: 0, note: "x\0y" }, { expectedRevision: 0, status: "sent" },
    { expectedRevision: 0, note: "x", recipient: "new@example.test" }];
  for (const body of invalid) assert.ok([400, 428].includes((await write(f, body)).status), JSON.stringify(body));
  assert.equal((await write(f, {}, { rawBody: "{" })).status, 400);
  assert.equal((await write(f, {}, { rawBody: " ".repeat(17000) })).status, 413);
  assert.equal((await write(f, { expectedRevision: 0, note: "x" }, { headers: { "Content-Length": "17000" } })).status, 413);
  assert.equal(hasReviewTable(f), false);
});

test("write endpoints require same Origin and application/json, accepting a JSON charset", async (t) => {
  const f = fixture(t), body = { expectedRevision: 0, reviewed: true };
  for (const Origin of [null, "null", "https://external.example", "https://child.smart-odpady.ai"]) {
    assert.equal((await write(f, body, { headers: { Origin } })).status, 403);
  }
  assert.equal((await write(f, body, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  for (const type of [null, "text/plain", "application/x-www-form-urlencoded", "application/json-invalid"]) {
    assert.equal((await write(f, body, { headers: { "Content-Type": type } })).status, 415);
  }
  assert.equal(hasReviewTable(f), false);
  assert.equal((await write(f, body, { headers: { "Content-Type": "application/json; charset=utf-8" } })).status, 200);
});

test("live role and granular report permissions control read and write", async (t) => {
  const f = fixture(t), body = { expectedRevision: 0, note: "x" };
  assert.equal((await read(f, { userId: null })).status, 401);
  assert.equal((await write(f, body, { userId: null })).status, 401);
  f.core.prepare("UPDATE users SET role='kancelar' WHERE id=?").run("review-user-1");
  assert.equal((await read(f)).status, 200);
  assert.equal((await write(f, body)).status, 403);
  f.core.prepare("UPDATE users SET permissions_json=? WHERE id=?")
    .run(JSON.stringify([{ moduleId: "reports", action: "edit", allowed: true }]), "review-user-1");
  assert.equal((await write(f, body)).status, 200);
  f.core.prepare("UPDATE users SET permissions_json=? WHERE id=?")
    .run(JSON.stringify([{ moduleId: "reports", action: "view", allowed: false }, { moduleId: "reports", action: "edit", allowed: true }]), "review-user-1");
  assert.equal((await read(f)).status, 403);
  assert.equal((await write(f, { expectedRevision: 1, note: "x" })).status, 403);
  f.core.prepare("UPDATE users SET role='readonly', permissions_json=? WHERE id=?")
    .run(JSON.stringify([{ moduleId: "reports", action: "view", allowed: true }, { moduleId: "reports", action: "edit", allowed: true }]), "review-user-1");
  assert.equal((await read(f)).status, 403, "the existing central-notifications role restriction remains");
  f.core.prepare("UPDATE users SET role='admin', active=0 WHERE id=?").run("review-user-1");
  assert.equal((await write(f, { expectedRevision: 1, note: "x" })).status, 401);
});

test("failed live directory is not replaced by fallback permissions, including cookie sessions", async (t) => {
  const f = fixture(t);
  const cookie = await createSessionCookie(f.env, { id: "review-user-1", role: "admin" });
  f.core.exec("DROP TABLE users");
  assert.equal((await read(f)).status, 503);
  assert.equal((await write(f, { expectedRevision: 0, note: "x" })).status, 503);
  assert.equal((await write(f, { expectedRevision: 0, note: "x" }, { userId: null, headers: { Cookie: cookie } })).status, 503);
  assert.equal(hasReviewTable(f), false);
});

test("permission revocation during request-body reading prevents the write", async (t) => {
  const f = fixture(t);
  const req = request({ method: "PATCH", body: { expectedRevision: 0, note: "x" } });
  const getReader = req.body.getReader.bind(req.body);
  req.body.getReader = () => {
    f.core.prepare("UPDATE users SET active=0 WHERE id=?").run("review-user-1");
    return getReader();
  };
  const response = await onRequestPatch({ env: f.env, request: req, params: { id: "notification-1" } });
  assert.equal(response.status, 401);
  assert.equal(hasReviewTable(f), false);
});

test("a page of 100 notifications receives personal reviews in bounded batches", async (t) => {
  const f = fixture(t, 100);
  await write(f, { expectedRevision: 0, reviewed: true, note: "mine" });
  await write(f, { expectedRevision: 0, note: "other" }, { id: "notification-2", userId: "review-user-2" });
  f.messagesDb.calls.length = 0;
  const response = await listRoute({ env: f.env, request: request({ url: `${origin}/api/notifications?dateFrom=2026-01-05&dateTo=2026-01-05&pageSize=100` }) });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.items.length, 100);
  assert.equal(result.items.find((item) => item.id === "notification-1").review.note, "mine");
  assert.equal(result.items.find((item) => item.id === "notification-2").review.revision, 0);
  const queries = f.messagesDb.calls.filter(({ sql }) => /FROM notification_reviews/.test(sql));
  assert.equal(queries.length, 2);
  assert.deepEqual(queries.map(({ values }) => values.length), [100, 2]);
});

test("the idempotent migration matches lazy initialization and performs no outbound calls", async (t) => {
  const f = fixture(t);
  const sql = migration("modular/messages/0011_notification_reviews.sql");
  assert.equal(sql.trim().replace(/;$/, "").replace(/\s+/g, " "), NOTIFICATION_REVIEW_SCHEMA.replace(/\s+/g, " "));
  f.messages.exec(sql);
  f.messages.exec(sql);
  const oldFetch = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = async () => { outbound++; throw new Error("external calls prohibited in this test"); };
  try {
    assert.equal((await write(f, { expectedRevision: 0, reviewed: true })).status, 200);
    assert.equal((await read(f)).status, 200);
    assert.equal(outbound, 0);
  } finally { globalThis.fetch = oldFetch; }
});
