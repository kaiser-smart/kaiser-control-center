import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createSessionCookie } from "../functions/_lib/auth.js";
import { hasPermission } from "../src/permissions.js";
import { createUserReportedSelfRepairCase } from "../functions/_lib/self-repair-store.js";
import { getFeedbackCase, listFeedbackCases } from "../functions/_lib/feedback-case-store.js";
import { onRequestGet as listCases, onRequestPost as createCase } from "../functions/api/feedback-cases.js";
import { onRequestGet as getCase, onRequestPatch as manageCase } from "../functions/api/feedback-cases/[id].js";
import { onRequestGet as download } from "../functions/api/self-repair/cases/[id]/attachments/[attachmentId].js";
import { onRequestGet as moduleFeedback } from "../functions/api/module-feedback.js";
import { onRequestGet as listRepairs, onRequestPost as createRepair } from "../functions/api/repair/reports.js";
import { onRequestGet as technicalCases, onRequestPost as createLegacyCase } from "../functions/api/self-repair/cases.js";
import { onRequestGet as technicalAudit } from "../functions/api/self-repair/cases/[id]/audit.js";
import { onRequestPost as codex } from "../functions/api/feedback-cases/[id]/codex.js";
import { onRequestPost as reply } from "../functions/api/feedback-cases/[id]/reply.js";
import { onRequestPost as verify } from "../functions/api/feedback-cases/[id]/verify.js";

const activeUser = (id, role) => ({ id, name: "Synthetic reporter", email: `${id}@example.test`, role, active: true, status: "active" });
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External network forbidden in isolated feedback tests"); };
after(() => { globalThis.fetch = originalFetch; });

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of ["0001_create_users.sql", "0002_add_user_manager.sql", "modular/core/0001_core_foundation.sql",
    "modular/audit/0001_audit_foundation.sql", "0007_create_module_feedback.sql", "0015_create_module_rules.sql",
    "0016_create_module_automation_runner_runs.sql", "0034_create_self_repair_cases.sql", "0051_create_self_repair_case_attachments.sql",
    "0060_create_feedback_case_workflow.sql", "modular/core/0008_repair_queue.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));
  }
  const statement = (sql, values = []) => ({
    bind: (...args) => statement(sql, args),
    async first() { return sqlite.prepare(sql).get(...values) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...values) }; },
    async run() { return { success: true, meta: sqlite.prepare(sql).run(...values) }; }
  });
  const db = { prepare: sql => statement(sql), async batch(statements) {
    sqlite.exec("BEGIN");
    try { const results = []; for (const item of statements) results.push(await item.run()); sqlite.exec("COMMIT"); return results; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  } };
  const objects = new Map();
  let downloads = 0;
  const bucket = { async put(key, body) { objects.set(key, { body: Buffer.from(body) }); },
    async get(key) { downloads++; return objects.get(key) || null; }, async delete(key) { objects.delete(key); } };
  const users = [activeUser("driver-a", "ridic"), activeUser("worker-a", "pracovnik"), activeUser("foreign", "management"), activeUser("reader", "readonly")];
  for (const user of users) sqlite.prepare("INSERT INTO users (id,name,email,role,status,active,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?)")
    .run(user.id, user.name, user.email, user.role, user.status, "2026-01-01", "2026-01-01");
  const env = { DB_CORE: db, DB_MESSAGES: db, DB_AUDIT: db, DB_ARCHIVE: db, SMART_ODPADY_DOCUMENTS: bucket,
    APP_ENV: "production", AUTH_SESSION_SECRET: "synthetic-feedback-session-secret-only" };
  async function context(user, path, { method = "GET", body, params = {} } = {}) {
    const cookie = await createSessionCookie(env, user);
    const headers = { Cookie: cookie.split(";")[0], Origin: "https://test.invalid" };
    if (typeof body === "string") headers["Content-Type"] = "application/json";
    return { env, params, request: new Request(`https://test.invalid${path}`, { method, headers, body }) };
  }
  async function report(user, name, privateRepair = false) {
    const bytes = new TextEncoder().encode(`Synthetic attachment ${name}`);
    return createUserReportedSelfRepairCase(env, user, {
      moduleKey: "feedback", title: name, description: `Synthetic description ${name}`,
      clientRequestId: name, technicalContext: { repairModule: privateRepair }
    }, { attachment: { name: `${name}.txt`, type: "text/plain", size: bytes.length, async arrayBuffer() { return bytes.buffer; } },
      ...(privateRepair ? { repair: { dedupeKey: name } } : {}) });
  }
  return { sqlite, env, users, context, report, get downloads() { return downloads; } };
}

test("personal roles keep own bug reporting without technical or management permissions", () => {
  for (const role of ["ridic", "pracovnik"]) {
    const user = activeUser("personal", role);
    assert.equal(hasPermission(user, "feedback", "view"), true, role);
    assert.equal(hasPermission(user, "feedback", "create"), true, role);
    for (const [moduleId, action] of [["feedback", "edit"], ["feedback", "manage"], ["self-repair", "view"], ["self-repair", "manage"]]) {
      assert.equal(hasPermission({ ...user, permissions: [{ moduleId, action, allowed: true }] }, moduleId, action), false, `${role}/${moduleId}:${action}`);
    }
    assert.equal(hasPermission({ ...user, deniedModules: ["feedback"] }, "feedback", "view"), false);
    assert.equal(hasPermission({ ...user, permissions: [{ moduleId: "feedback", action: "create", allowed: false }] }, "feedback", "create"), false);
  }
  assert.equal(hasPermission(activeUser("reader", "readonly"), "feedback", "create"), false);
  assert.equal(hasPermission(activeUser("management", "management"), "self-repair", "manage"), false);
});

test("personal feedback list and direct detail enforce ownership even for ordinary public reports", async t => {
  const f = fixture(t);
  const foreign = await f.report(f.users[2], "foreign-public");
  const privateForeign = await f.report(f.users[2], "foreign-private", true);
  for (const actor of f.users.slice(0, 2)) {
    const own = await f.report(actor, `${actor.id}-own`);
    const listed = await listFeedbackCases(f.env, actor);
    assert.deepEqual(listed.cases.map(item => item.id), [own.case.id]);
    for (const item of [foreign, privateForeign]) await assert.rejects(() => getFeedbackCase(f.env, actor, item.case.id), error => error.status === 404);
    const httpList = await listCases(await f.context(actor, "/api/feedback-cases?own=false"));
    assert.equal(httpList.status, 200);
    const body = await httpList.json();
    assert.deepEqual(body.cases.map(item => item.id), [own.case.id]);
    assert.equal(body.total, 1);
    const ownDetail = await getCase(await f.context(actor, `/api/feedback-cases/${own.case.id}`, { params: { id: own.case.id } }));
    assert.equal(ownDetail.status, 200);
    assert.equal((await ownDetail.json()).case.isOwn, true);
    const foreignDetail = await getCase(await f.context(actor, `/api/feedback-cases/${foreign.case.id}`, { params: { id: foreign.case.id } }));
    assert.equal(foreignDetail.status, 404);
    const moduleList = await moduleFeedback(await f.context(actor, "/api/module-feedback"));
    assert.equal(moduleList.status, 200);
    assert.deepEqual((await moduleList.json()).feedback.map(item => item.id), [own.feedback.id]);
  }
});

test("personal feedback SQL scope is applied before the shared list limit", async t => {
  const f = fixture(t), actor = f.users[0];
  const own = await f.report(actor, "old-own-report");
  const foreign = await f.report(f.users[2], "new-foreign-report");
  f.sqlite.prepare("UPDATE self_repair_cases SET updated_at='2000-01-01' WHERE id=?").run(own.case.id);
  const columns = f.sqlite.prepare("PRAGMA table_info(self_repair_cases)").all().map(row => row.name);
  const replacements = { id: "?", feedback_id: "NULL", case_number: "NULL", client_request_id: "NULL" };
  const clone = f.sqlite.prepare(`INSERT INTO self_repair_cases (${columns.join(",")}) SELECT ${columns.map(name => replacements[name] || name).join(",")} FROM self_repair_cases WHERE id=?`);
  for (let index = 0; index < 501; index++) clone.run(`foreign-copy-${index}`, foreign.case.id);
  f.sqlite.prepare("UPDATE module_feedback SET created_at='2000-01-01' WHERE id=?").run(own.feedback.id);
  const moduleColumns = f.sqlite.prepare("PRAGMA table_info(module_feedback)").all().map(row => row.name);
  const cloneModule = f.sqlite.prepare(`INSERT INTO module_feedback (${moduleColumns.join(",")}) SELECT ${moduleColumns.map(name => name === "id" ? "?" : name).join(",")} FROM module_feedback WHERE id=?`);
  for (let index = 0; index < 501; index++) cloneModule.run(`foreign-module-copy-${index}`, foreign.feedback.id);
  const response = await listCases(await f.context(actor, "/api/feedback-cases"));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.cases.map(item => item.id), [own.case.id]);
  assert.equal(result.total, 1);
  const moduleResponse = await moduleFeedback(await f.context(actor, "/api/module-feedback"));
  assert.equal(moduleResponse.status, 200);
  assert.deepEqual((await moduleResponse.json()).feedback.map(item => item.id), [own.feedback.id]);
});

test("real create endpoints bind the reporter to the current directory identity and retain own repair list", async t => {
  const f = fixture(t);
  const foreign = await f.report(f.users[2], "same-client-id");
  for (const actor of f.users.slice(0, 2)) {
    const body = new FormData();
    for (const [key, value] of Object.entries({ moduleKey: "feedback", title: "Own bug", description: "Synthetic own bug report",
      clientRequestId: `${actor.id}-client-id`, reporterUserId: f.users[2].id, userId: f.users[2].id })) body.set(key, value);
    const response = await createCase(await f.context(actor, "/api/feedback-cases", { method: "POST", body }));
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.notEqual(result.case.id, foreign.case.id);
    assert.equal(result.case.isOwn, true);
    assert.equal(f.sqlite.prepare("SELECT reporter_user_id FROM self_repair_cases WHERE id=?").get(result.case.id).reporter_user_id, actor.id);
    const legacy = await createLegacyCase(await f.context(actor, "/api/self-repair/cases", { method: "POST", body: JSON.stringify({
      moduleKey: "feedback", title: "Own legacy report", description: "Synthetic own report", reporterUserId: f.users[2].id
    }) }));
    assert.equal(legacy.status, 201);
    const legacyResult = await legacy.json();
    assert.equal(legacyResult.case.isOwn, true);
    assert.equal(f.sqlite.prepare("SELECT reporter_user_id FROM self_repair_cases WHERE id=?").get(legacyResult.case.id).reporter_user_id, actor.id);
    const repairBody = new FormData();
    repairBody.set("description", `${actor.id} synthetic repair`);
    repairBody.set("sourceRoute", "/zamestnanci");
    repairBody.set("reporterUserId", f.users[2].id);
    const repaired = await createRepair(await f.context(actor, "/api/repair/reports", { method: "POST", body: repairBody }));
    assert.equal(repaired.status, 201);
    const created = await repaired.json();
    const list = await listRepairs(await f.context(actor, "/api/repair/reports"));
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).reports.map(item => item.case_id), [created.caseId]);
  }
});

test("attachment HTTP downloads permit only own public files and deny before touching R2", async t => {
  const f = fixture(t);
  const foreign = await f.report(f.users[2], "foreign-file");
  const privateForeign = await f.report(f.users[2], "private-foreign-file", true);
  for (const actor of f.users.slice(0, 2)) {
    const own = await f.report(actor, `${actor.id}-own-file`);
    const downloadItem = async item => download(await f.context(actor, item.attachment.openUrl, { params: { id: item.case.id, attachmentId: item.attachment.id } }));
    const response = await downloadItem(own);
    assert.equal(response.status, 200);
    assert.match(await response.text(), new RegExp(`${actor.id}-own-file`));
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const before = f.downloads;
    for (const item of [foreign, privateForeign]) assert.equal((await downloadItem(item)).status, 403);
    f.sqlite.prepare("UPDATE self_repair_case_attachments SET visibility='internal' WHERE id=?").run(own.attachment.id);
    assert.equal((await downloadItem(own)).status, 403);
    assert.equal(f.downloads, before, "Forbidden files must not be fetched from R2");
    const mismatch = await download(await f.context(actor, foreign.attachment.openUrl, { params: { id: own.case.id, attachmentId: foreign.attachment.id } }));
    assert.equal(mismatch.status, 404);
    assert.equal(f.downloads, before);
  }
});

test("personal roles complete own replies and verification but cannot manage or act for another reporter", async t => {
  const f = fixture(t), foreign = await f.report(f.users[2], "foreign-actions");
  for (const actor of f.users.slice(0, 2)) {
    const params = { id: foreign.case.id };
    f.sqlite.prepare("UPDATE users SET permissions_json=? WHERE id=?").run(JSON.stringify([
      { moduleId: "self-repair", action: "view", allowed: true }, { moduleId: "self-repair", action: "manage", allowed: true }
    ]), actor.id);
    for (const [handler, path, method] of [[technicalCases, "/api/self-repair/cases", "GET"],
      [technicalAudit, `/api/self-repair/cases/${foreign.case.id}/audit`, "GET"],
      [manageCase, `/api/feedback-cases/${foreign.case.id}`, "PATCH"], [codex, `/api/feedback-cases/${foreign.case.id}/codex`, "POST"]]) {
      assert.equal((await handler(await f.context(actor, path, { params, method, ...(method !== "GET" ? { body: "{}" } : {}) }))).status, 403);
    }
    f.sqlite.prepare("UPDATE self_repair_cases SET workflow_status='needs_details' WHERE id=?").run(foreign.case.id);
    const body = new FormData(); body.set("body", "Forged reply");
    assert.equal((await reply(await f.context(actor, `/api/feedback-cases/${foreign.case.id}/reply`, { params, method: "POST", body }))).status, 403);
    f.sqlite.prepare("UPDATE self_repair_cases SET workflow_status='ready_for_verification' WHERE id=?").run(foreign.case.id);
    assert.equal((await verify(await f.context(actor, `/api/feedback-cases/${foreign.case.id}/verify`, { params, method: "POST", body: JSON.stringify({ result: "fixed" }) }))).status, 403);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM self_repair_case_messages WHERE case_id=?").get(foreign.case.id).n, 0);
    const own = await f.report(actor, `${actor.id}-own-actions`);
    const ownParams = { id: own.case.id };
    f.sqlite.prepare("UPDATE self_repair_cases SET workflow_status='needs_details' WHERE id=?").run(own.case.id);
    const ownBody = new FormData(); ownBody.set("body", "Synthetic own reply");
    const replied = await reply(await f.context(actor, `/api/feedback-cases/${own.case.id}/reply`, { params: ownParams, method: "POST", body: ownBody }));
    assert.equal(replied.status, 200);
    assert.equal((await replied.json()).case.workflowStatus, "accepted");
    f.sqlite.prepare("UPDATE self_repair_cases SET workflow_status='ready_for_verification' WHERE id=?").run(own.case.id);
    const verified = await verify(await f.context(actor, `/api/feedback-cases/${own.case.id}/verify`, { params: ownParams, method: "POST", body: JSON.stringify({ result: "fixed" }) }));
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).case.workflowStatus, "done");
  }
});

test("current directory denials and account deactivation still close personal feedback access", async t => {
  const f = fixture(t), actor = f.users[0];
  const context = await f.context(actor, "/api/feedback-cases");
  f.sqlite.prepare("UPDATE users SET denied_modules_json='[\"feedback\"]' WHERE id=?").run(actor.id);
  assert.equal((await listCases(context)).status, 403);
  f.sqlite.prepare("UPDATE users SET denied_modules_json=NULL,active=0,status='disabled' WHERE id=?").run(actor.id);
  assert.equal((await listCases(context)).status, 401);
});

test("legacy own-report retry and module-feedback responses redact resolver-only notes and attachments", async t => {
  const f = fixture(t);
  for (const actor of f.users.slice(0, 2)) {
    const key = `${actor.id}-private-metadata`;
    const own = await f.report(actor, key);
    f.sqlite.prepare("UPDATE self_repair_cases SET internal_note='private-resolver-note',triage_summary='private-triage' WHERE id=?").run(own.case.id);
    f.sqlite.prepare("UPDATE module_feedback SET internal_note='private-resolver-note' WHERE id=?").run(own.feedback.id);
    f.sqlite.prepare("UPDATE self_repair_case_attachments SET visibility='internal' WHERE id=?").run(own.attachment.id);
    const retried = await createLegacyCase(await f.context(actor, "/api/self-repair/cases", { method: "POST", body: JSON.stringify({
      moduleKey: "feedback", title: key, description: "Synthetic retry", clientRequestId: key
    }) }));
    assert.equal(retried.status, 201);
    const retryResult = await retried.json();
    assert.equal(retryResult.case.id, own.case.id);
    assert.equal(retryResult.deduplicated, true);
    assert.equal(retryResult.case.internalNote, undefined);
    assert.equal(retryResult.case.triageSummary, undefined);
    assert.equal(retryResult.case.isOwn, true);
    assert.equal(JSON.stringify(retryResult).includes("private-resolver-note"), false);
    const moduleList = await moduleFeedback(await f.context(actor, "/api/module-feedback"));
    assert.equal(moduleList.status, 200);
    const result = await moduleList.json();
    assert.equal(result.feedback.length, 1);
    assert.equal(result.feedback[0].id, own.feedback.id);
    assert.equal(result.feedback[0].internalNote, undefined);
    assert.deepEqual(result.feedback[0].attachments, []);
    assert.equal(JSON.stringify(result).includes("private-resolver-note"), false);
  }
});
