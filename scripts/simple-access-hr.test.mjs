import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createSessionCookie } from "../functions/_lib/auth.js";
import { listStoredUsers, saveStoredUser } from "../functions/_lib/users-store.js";
import {
  canViewEmployee,
  getEmployeeCard,
  listEmployeeCards,
  saveEmployeeCard,
  saveImportedEmployeeCard
} from "../functions/_lib/employees-store.js";
import {
  absenceRequestForNotification,
  approveAbsenceRequestRecord,
  cancelAbsenceRequestRecord,
  createAbsenceRequestRecord,
  getAbsenceRequestRecord,
  listAbsenceRequests,
  listEmployeeAvailabilityForSarlota,
  listPendingAbsenceRequests,
  rejectAbsenceRequestRecord
} from "../functions/_lib/absence-requests-store.js";
import { onRequestGet as employeeGet, onRequestPatch as employeePatch } from "../functions/api/employees/[id].js";
import { onRequestGet as documentsGet, onRequestPost as documentsPost } from "../functions/api/employees/[id]/documents.js";
import { onRequestGet as documentGet, onRequestDelete as documentDelete } from "../functions/api/employees/[id]/documents/[documentId].js";
import { onRequestGet as workHistoryGet, onRequestPost as workHistoryPost } from "../functions/api/employees/[id]/work-history.js";
import { onRequestPatch as workHistoryPatch } from "../functions/api/employees/[id]/work-history/[historyId].js";
import { onRequestGet as medicalGet, onRequestPatch as medicalPatch } from "../functions/api/employees/[id]/medical-exam.js";
import { onRequestGet as employeeAbsenceGet } from "../functions/api/employees/[id]/absence.js";
import { onRequestGet as pendingGet } from "../functions/api/absence-requests/pending.js";
import { onRequestPost as approvePost } from "../functions/api/absence-requests/[id]/approve.js";
import { onRequestGet as aiEmployeeSearch } from "../functions/api/ai/employees/search.js";
import { onRequestGet as aiEmployeeSummary } from "../functions/api/ai/employees/[id]/summary.js";

// Run actual SQL against isolated SQLite, including scopes and LIMIT ordering.
// Fixtures and the session secret are synthetic; no production bindings exist.
class SqliteD1 {
  constructor() { this.sqlite = new DatabaseSync(":memory:"); }
  prepare(sql) {
    const database = this;
    const statement = this.sqlite.prepare(sql);
    let values = [];
    return {
      bind(...bindings) { values = bindings; return this; },
      async first(column) { const result = statement.get(...values); return column ? result?.[column] ?? null : result ?? null; },
      async all() { return { success: true, results: statement.all(...values) }; },
      async run() {
        database.beforeRun?.(sql, values);
        const result = statement.run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      }
    };
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try { const result = await Promise.all(statements.map(statement => statement.run())); this.sqlite.exec("COMMIT"); return result; }
    catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }
}

const migration = path => readFileSync(new URL(`../migrations/${path}`, import.meta.url), "utf8");
const coreTables = migration("modular/core/0003_remaining_core_schema.sql")
  .match(/CREATE TABLE IF NOT EXISTS (?:users|employee_cards|employee_documents|employee_document_files|employee_hr_profiles|employee_medical_exams)\s*\([\s\S]*?\);/g).join("\n");
const historyTable = migration("modular/archive/0002_remaining_archive_schema.sql")
  .match(/CREATE TABLE IF NOT EXISTS employee_work_history\s*\([\s\S]*?\);/)[0];
const user = (id, role, extra = {}) => ({
  id, role, name: `Synthetic ${id}`, email: `${id}@example.invalid`, active: true, status: "active",
  department: "Synthetic team", position: "Synthetic job", managerId: "", managerName: "", ...extra
});

async function fixture(t) {
  const core = new SqliteD1();
  const audit = new SqliteD1();
  const archive = new SqliteD1();
  core.sqlite.exec(migration("modular/core/0001_core_foundation.sql"));
  core.sqlite.exec(migration("modular/core/0002_absence_core.sql"));
  core.sqlite.exec(coreTables);
  audit.sqlite.exec(migration("modular/audit/0001_audit_foundation.sql"));
  audit.sqlite.exec(migration("modular/audit/0002_absence_history.sql"));
  audit.sqlite.exec(migration("modular/audit/0004_ai_and_fleet_audit.sql"));
  archive.sqlite.exec(historyTable);
  t.after(() => [core, audit, archive].forEach(db => db.sqlite.close()));
  const actors = {
    admin: user("fx-admin", "admin"),
    management: user("fx-management", "management"),
    kancelar: user("fx-office", "kancelar"),
    dispecer: user("fx-dispatch", "dispecer"),
    garazmistr: user("fx-garage", "garazmistr"),
    ridic: user("fx-driver", "ridic", { managerId: "fx-dispatch" }),
    pracovnik: user("fx-worker", "pracovnik", { managerId: "fx-dispatch" }),
    readonly: user("fx-readonly", "readonly"),
    unrelated: user("fx-unrelated", "pracovnik", { managerId: "fx-garage" })
  };
  const bucketCalls = { get: 0, put: 0, delete: 0 };
  const env = {
    APP_ENV: "test", AUTH_SESSION_SECRET: "isolated-synthetic-session-test",
    DB_CORE: core, DB_AUDIT: audit, DB_ARCHIVE: archive,
    SMART_ODPADY_DOCUMENTS: {
      async get() { bucketCalls.get++; return { body: "synthetic private document", httpMetadata: { contentType: "text/plain" } }; },
      async put() { bucketCalls.put++; },
      async delete() { bucketCalls.delete++; }
    }
  };
  for (const actor of Object.values(actors)) await saveStoredUser(env, actor);
  let users = await listStoredUsers(env);
  // Deliberately stale role/manager/department and private fields in the card.
  core.sqlite.prepare(`INSERT INTO employee_cards
    (id,user_id,first_name,last_name,role,manager_id,department,address,internal_note,employment_type,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "fx-worker", "fx-worker", "Synthetic", "Worker", "admin", "fx-garage", "Old team", "PRIVATE ADDRESS", "PRIVATE NOTE", "PRIVATE CONTRACT", "2026-01-01", "2026-01-01"
  );
  const refresh = async () => { users = await listStoredUsers(env); return users; };
  const requests = async (handler, actor, { method = "GET", id = "fx-worker", suffix = "", payload, params = {} } = {}) => {
    const cookie = (await createSessionCookie(env, actor)).split(";")[0];
    const request = new Request(`https://test.invalid/api/employees/${id}${suffix}`, {
      method, headers: { Cookie: cookie, ...(payload === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
    });
    return handler({ request, env, params: { id, ...params } });
  };
  const seedRequest = (id, employeeId = "fx-worker", extra = {}) => {
    const fields = {
      id, employee_id: employeeId, employee_name: "Synthetic Employee", type: "vacation",
      date_from: "2027-01-04", date_to: "2027-01-05", status: "pending_approval", manager_id: "fx-garage",
      note: "PRIVATE ABSENCE NOTE", submitted_at: "2026-12-01T10:00:00Z", created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z", ...extra
    };
    core.sqlite.prepare(`INSERT INTO absence_requests (${Object.keys(fields).join(",")}) VALUES (${Object.keys(fields).map(() => "?").join(",")})`)
      .run(...Object.values(fields));
  };
  return { core, audit, archive, actors, env, users, refresh, requests, seedRequest, bucketCalls };
}

test("all eight roles use own, direct-supervisor or authorized HR scope", async t => {
  const f = await fixture(t);
  for (const role of ["ridic", "pracovnik", "readonly"]) {
    const cards = await listEmployeeCards(f.env, f.users, f.actors[role]);
    assert.deepEqual(cards.map(card => card.id), [f.actors[role].id], role);
  }
  for (const role of ["admin", "management", "kancelar"]) {
    const cards = await listEmployeeCards(f.env, f.users, f.actors[role]);
    assert.equal(cards.length, f.users.length, role);
  }
  const dispatch = await listEmployeeCards(f.env, f.users, f.actors.dispecer);
  assert.deepEqual(new Set(dispatch.map(card => card.id)), new Set(["fx-dispatch", "fx-driver", "fx-worker"]));
  const garage = await listEmployeeCards(f.env, f.users, f.actors.garazmistr);
  assert.deepEqual(new Set(garage.map(card => card.id)), new Set(["fx-garage", "fx-unrelated"]));
  assert.equal(canViewEmployee(null, { id: "somebody", managerId: "" }), false);
  assert.equal(canViewEmployee({ ...f.actors.ridic, permissions: [{ moduleId: "absence", action: "approve", allowed: true }] }, { id: "other", managerId: "fx-driver" }), false);
});

test("directory authority overrides stale card values and supervisor payload omits private fields", async t => {
  const f = await fixture(t);
  const employee = await getEmployeeCard(f.env, f.users, f.actors.dispecer, "fx-worker");
  assert.equal(employee.role, "pracovnik");
  assert.equal(employee.managerId, "fx-dispatch");
  assert.equal(employee.department, "Synthetic team");
  assert.equal(employee.access.scope, "team");
  assert.equal(employee.access.canViewDocuments, false);
  for (const key of ["address", "internalNote", "employmentType", "hrProfile", "sickDaysCurrentYear"]) assert.equal(key in employee, false, key);
  await assert.rejects(getEmployeeCard(f.env, f.users, f.actors.garazmistr, "fx-worker"), { status: 403 });
  const own = await getEmployeeCard(f.env, f.users, f.actors.pracovnik, "fx-worker");
  assert.equal(own.address, "PRIVATE ADDRESS");
  assert.equal(own.access.canViewDocuments, true);
  assert.equal("internalNote" in own, false);
});

test("list and direct document URLs forbid team, other-worker and readonly access before R2", async t => {
  const f = await fixture(t);
  for (const type of ["Pracovní smlouva", "Lékařská prohlídka", "Školení", "Ostatní"]) {
    const documentId = `fx-document-${type}`;
    f.core.sqlite.prepare("INSERT INTO employee_documents (id,employee_id,type,name,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run(documentId, "fx-worker", type, "Synthetic document", "2026-01-01", "2026-01-01");
    f.core.sqlite.prepare("INSERT INTO employee_document_files (document_id,employee_id,storage_key,created_at,updated_at) VALUES (?,?,?,?,?)")
      .run(documentId, "fx-worker", `synthetic/${documentId}`, "2026-01-01", "2026-01-01");
    for (const actor of [f.actors.dispecer, f.actors.garazmistr, f.actors.ridic, f.actors.readonly]) {
      const before = f.bucketCalls.get;
      const response = await f.requests(documentGet, actor, { suffix: `/documents/${documentId}`, params: { documentId } });
      assert.equal(response.status, 403, `${actor.role} ${type}`);
      assert.equal(f.bucketCalls.get, before);
      assert.doesNotMatch(await response.text(), /PRIVATE|synthetic private document/);
    }
    const own = await f.requests(documentGet, f.actors.pracovnik, { suffix: `/documents/${documentId}`, params: { documentId } });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get("Cache-Control"), "no-store");
    assert.equal(await own.text(), "synthetic private document");
  }
  assert.equal((await f.requests(documentsGet, f.actors.dispecer, { suffix: "/documents" })).status, 403);
  assert.equal((await f.requests(workHistoryGet, f.actors.dispecer, { suffix: "/work-history" })).status, 403);
  assert.equal((await f.requests(medicalGet, f.actors.dispecer, { suffix: "/medical-exam" })).status, 403);
  assert.equal((await f.requests(medicalGet, f.actors.pracovnik, { suffix: "/medical-exam" })).status, 200);
});

test("explicit action denies block card, upload, document deletion, history and medical writes", async t => {
  const f = await fixture(t);
  for (const actor of [f.actors.kancelar, f.actors.management]) {
    await saveStoredUser(f.env, { ...actor, permissions: [{ moduleId: "absence", action: "edit", allowed: false }] });
    for (const [handler, method, suffix, params] of [
      [employeePatch, "PATCH", "", {}], [documentsPost, "POST", "/documents", {}],
      [documentDelete, "DELETE", "/documents/none", { documentId: "none" }],
      [workHistoryPost, "POST", "/work-history", {}],
      [workHistoryPatch, "PATCH", "/work-history/none", { historyId: "none" }],
      [medicalPatch, "PATCH", "/medical-exam", {}]
    ]) {
      assert.equal((await f.requests(handler, actor, { method, suffix, params, payload: { phone: "forbidden" } })).status, 403, `${actor.role} ${method} ${suffix}`);
    }
  }
  assert.deepEqual(f.bucketCalls, { get: 0, put: 0, delete: 0 });
  assert.equal(f.core.sqlite.prepare("SELECT phone FROM employee_cards WHERE id='fx-worker'").get().phone, null);
});

test("only Admin changes access fields through employee API and linked writes update the directory", async t => {
  const f = await fixture(t);
  for (const payload of [{ role: "admin" }, { managerId: "fx-garage" }, { managerName: "Fake manager" }, { department: "Other team" }, { position: "Other position" }]) {
    const response = await f.requests(employeePatch, f.actors.kancelar, { method: "PATCH", payload });
    assert.equal(response.status, 403, JSON.stringify(payload));
  }
  const ordinary = await f.requests(employeePatch, f.actors.kancelar, { method: "PATCH", payload: { phone: "synthetic work phone" } });
  assert.equal(ordinary.status, 200);
  const updated = await saveEmployeeCard(f.env, f.users, f.actors.admin, "fx-worker", { role: "ridic", managerId: "fx-garage", department: "New team" });
  assert.equal(updated.role, "ridic");
  let users = await f.refresh();
  assert.equal(users.find(actor => actor.id === "fx-worker").managerId, "fx-garage");
  assert.equal(users.find(actor => actor.id === "fx-worker").role, "ridic");
  await assert.rejects(getEmployeeCard(f.env, users, f.actors.dispecer, "fx-worker"), { status: 403 });
  assert.equal((await getEmployeeCard(f.env, users, f.actors.garazmistr, "fx-worker")).access.scope, "team");
  await saveEmployeeCard(f.env, users, f.actors.admin, "fx-worker", { managerId: "" });
  users = await f.refresh();
  f.core.sqlite.prepare("UPDATE employee_cards SET manager_id='fx-dispatch' WHERE id='fx-worker'").run();
  assert.equal((await getEmployeeCard(f.env, users, f.actors.admin, "fx-worker")).managerId, "");
  await assert.rejects(saveEmployeeCard(f.env, users, f.actors.admin, "fx-worker", { managerId: "fx-worker" }), { status: 400 });
  await assert.rejects(saveEmployeeCard(f.env, users, f.actors.admin, "fx-worker", { managerId: "fx-readonly" }), { status: 400 });
});

test("HR-only cards never create users or accept identity reassignment", async t => {
  const f = await fixture(t);
  const before = f.core.sqlite.prepare("SELECT count(*) AS n FROM users").get().n;
  const employee = await saveImportedEmployeeCard(f.env, f.users, f.actors.admin, {
    id: "fx-hr-only", firstName: "Synthetic", lastName: "No Login", isHrOnly: false, role: "pracovnik", managerId: "fx-dispatch"
  });
  assert.equal(employee.hasLogin, false);
  assert.equal(employee.isHrOnly, true);
  assert.equal(f.core.sqlite.prepare("SELECT count(*) AS n FROM users").get().n, before);
  await assert.rejects(saveImportedEmployeeCard(f.env, f.users, f.actors.admin, {
    id: "fx-other", userId: "fx-worker", firstName: "Spoof", lastName: "Identity"
  }), { code: "employee_identity_change_forbidden" });
  await assert.rejects(saveEmployeeCard(f.env, f.users, f.actors.kancelar, "fx-hr-only", { managerId: "fx-garage" }), { status: 403 });
});

test("unknown, HR-only and inactive absence identities are rejected without substituting the caller", async t => {
  const f = await fixture(t);
  const input = { type: "vacation", dateFrom: "2027-01-04", dateTo: "2027-01-05" };
  for (const employeeId of ["does-not-exist", "fx-hr-only"]) {
    await assert.rejects(createAbsenceRequestRecord(f.env, f.users, f.actors.admin, { ...input, employeeId }), { code: "absence_employee_not_found" });
  }
  await assert.rejects(createAbsenceRequestRecord(f.env, f.users, f.actors.pracovnik, { ...input, employeeId: "fx-driver" }), { status: 403 });
  await assert.rejects(createAbsenceRequestRecord(f.env, f.users, f.actors.readonly, input), { status: 403 });
  const inactive = f.users.map(actor => actor.id === "fx-worker" ? { ...actor, active: false, status: "disabled" } : actor);
  await assert.rejects(createAbsenceRequestRecord(f.env, inactive, f.actors.admin, { ...input, employeeId: "fx-worker" }), { code: "absence_employee_inactive" });
  assert.equal(f.core.sqlite.prepare("SELECT count(*) AS n FROM absence_requests").get().n, 0);
  const created = await createAbsenceRequestRecord(f.env, f.users, f.actors.pracovnik, input);
  assert.equal(created.employeeId, "fx-worker");
  assert.equal(created.managerId, "fx-dispatch");
  assert.equal(created.canApprove, false);
  assert.equal(created.canCancel, true);
});

test("linked cards keep their stable ID while absence APIs and AI use the login identity", async t => {
  const f = await fixture(t);
  f.core.sqlite.prepare("UPDATE employee_cards SET id='fx-worker-card' WHERE id='fx-worker'").run();
  f.seedRequest("linked-worker-absence");
  const card = await getEmployeeCard(f.env, f.users, f.actors.pracovnik, "fx-worker-card");
  assert.equal(card.id, "fx-worker-card");
  assert.equal(card.userId, "fx-worker");

  const ownResponse = await f.requests(employeeAbsenceGet, f.actors.pracovnik, { id: card.id, suffix: "/absence" });
  assert.equal(ownResponse.status, 200);
  const own = await ownResponse.json();
  assert.deepEqual(own.items.map(item => item.id), ["linked-worker-absence"]);
  assert.equal(own.items[0].employeeId, "fx-worker");
  assert.equal(own.items[0].note, "PRIVATE ABSENCE NOTE");

  const teamResponse = await f.requests(employeeAbsenceGet, f.actors.dispecer, { id: card.id, suffix: "/absence" });
  assert.equal(teamResponse.status, 200);
  const team = await teamResponse.json();
  assert.deepEqual(team.items.map(item => item.id), ["linked-worker-absence"]);
  assert.equal("note" in team.items[0], false);
  assert.equal((await f.requests(employeeAbsenceGet, f.actors.garazmistr, { id: card.id, suffix: "/absence" })).status, 403);

  const aiResponse = await f.requests(aiEmployeeSummary, f.actors.pracovnik, { id: card.id });
  assert.equal(aiResponse.status, 200);
  const ai = await aiResponse.json();
  assert.equal(ai.employee.id, card.id);
  assert.equal(ai.employee.absence.pendingCount, 1);
  assert.equal(ai.employee.absence.recentCount, 1);
});

test("SQL scopes apply before LIMIT; pending list uses the same approval predicate", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 250; i++) f.seedRequest(`other-${i}`, "fx-unrelated", { created_at: "2026-12-13T10:00:00Z", submitted_at: "2026-01-01T10:00:00Z" });
  f.seedRequest("mine", "fx-worker");
  f.seedRequest("my-second", "fx-worker");
  const mine = await listAbsenceRequests(f.env, f.users, f.actors.pracovnik, { limit: 1 });
  assert.equal(mine.length, 1);
  assert.equal(mine[0].employeeId, "fx-worker");
  const pending = await listPendingAbsenceRequests(f.env, f.users, f.actors.dispecer, { limit: 1 });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].managerId, "fx-dispatch");
  assert.equal(pending[0].canApprove, true);
  assert.equal(pending[0].accessScope, "team");
  assert.equal("note" in pending[0], false);
  assert.deepEqual(await listPendingAbsenceRequests(f.env, f.users, f.actors.kancelar, { limit: 200 }), []);
  assert.deepEqual(await listPendingAbsenceRequests(f.env, f.users, f.actors.readonly), []);
  const denied = { ...f.actors.dispecer, permissions: [{ moduleId: "absence", action: "approve", allowed: false }] };
  assert.deepEqual(await listPendingAbsenceRequests(f.env, f.users, denied), []);
  await assert.rejects(approveAbsenceRequestRecord(f.env, f.users, denied, "mine"), { status: 403 });
  await saveStoredUser(f.env, denied);
  assert.equal((await f.requests(approvePost, f.actors.dispecer, { id: "mine", method: "POST", payload: {} })).status, 403);
  const apiPending = await f.requests(pendingGet, f.actors.dispecer);
  assert.equal(apiPending.status, 200);
  assert.deepEqual((await apiPending.json()).requests, []);
});

test("manager reassignment immediately revokes old access and allows the new manager to decide once", async t => {
  const f = await fixture(t);
  f.seedRequest("request-live-manager", "fx-worker", { manager_id: "fx-garage" });
  const manager = await getAbsenceRequestRecord(f.env, f.users, f.actors.dispecer, "request-live-manager");
  assert.equal(manager.canApprove, true);
  assert.equal(manager.managerId, "fx-dispatch");
  await assert.rejects(getAbsenceRequestRecord(f.env, f.users, f.actors.garazmistr, manager.id), { status: 403 });
  await assert.rejects(approveAbsenceRequestRecord(f.env, f.users, f.actors.pracovnik, manager.id), { status: 403 });
  await saveStoredUser(f.env, { ...f.actors.pracovnik, managerId: "fx-garage" });
  const users = await f.refresh();
  await assert.rejects(getAbsenceRequestRecord(f.env, users, f.actors.dispecer, manager.id), { status: 403 });
  await assert.rejects(approveAbsenceRequestRecord(f.env, users, f.actors.dispecer, manager.id), { status: 403 });
  const approved = await approveAbsenceRequestRecord(f.env, users, f.actors.garazmistr, manager.id);
  assert.equal(approved.status, "approved");
  assert.equal(approved.canApprove, false);
  await assert.rejects(rejectAbsenceRequestRecord(f.env, users, f.actors.garazmistr, manager.id), { status: 403 });
  await assert.rejects(cancelAbsenceRequestRecord(f.env, users, f.actors.readonly, manager.id), { status: 403 });
  const receipt = f.audit.sqlite.prepare("SELECT * FROM absence_approval_history WHERE absence_request_id=?").all(manager.id);
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0].changed_by_user_id, "fx-garage");
});

test("approval is guarded against concurrent decisions and notifications resolve current valid recipients", async t => {
  const f = await fixture(t);
  f.seedRequest("race");
  f.core.beforeRun = sql => {
    if (/UPDATE absence_requests\s+SET status = 'approved'/.test(sql)) {
      f.core.sqlite.prepare("UPDATE absence_requests SET status='rejected' WHERE id='race'").run();
    }
  };
  await assert.rejects(approveAbsenceRequestRecord(f.env, f.users, f.actors.dispecer, "race"), { status: 409 });
  assert.equal(f.core.sqlite.prepare("SELECT status FROM absence_requests WHERE id='race'").get().status, "rejected");
  assert.equal(f.audit.sqlite.prepare("SELECT count(*) AS n FROM absence_approval_history").get().n, 0);
  const recipients = absenceRequestForNotification({ employeeId: "fx-worker", managerId: "fx-garage", managerEmail: "stale@example.invalid" }, f.users);
  assert.equal(recipients.managerId, "fx-dispatch");
  assert.equal(recipients.managerEmail, "fx-dispatch@example.invalid");
  const invalidManager = f.users.map(actor => actor.id === "fx-dispatch" ? { ...actor, role: "pracovnik" } : actor);
  assert.equal(absenceRequestForNotification({ employeeId: "fx-worker" }, invalidManager).managerEmail, "");
});

test("cancellation cannot overwrite a concurrent decision or duplicate its history", async t => {
  const f = await fixture(t);
  for (const status of ["approved", "rejected", "cancelled"]) {
    const requestId = `cancel-race-${status}`;
    f.seedRequest(requestId);
    f.core.beforeRun = sql => {
      if (/UPDATE absence_requests\s+SET status = 'cancelled'/.test(sql)) {
        f.core.sqlite.prepare("UPDATE absence_requests SET status=? WHERE id=?").run(status, requestId);
      }
    };
    await assert.rejects(cancelAbsenceRequestRecord(f.env, f.users, f.actors.pracovnik, requestId), {
      status: 409, code: "absence_request_conflict"
    });
    assert.equal(f.core.sqlite.prepare("SELECT status FROM absence_requests WHERE id=?").get(requestId).status, status);
  }
  assert.equal(f.audit.sqlite.prepare("SELECT count(*) AS n FROM absence_approval_history").get().n, 0);

  f.core.beforeRun = null;
  for (const status of ["pending", "pending_approval", "draft"]) {
    const requestId = `cancel-valid-${status}`;
    f.seedRequest(requestId, "fx-worker", { status });
    assert.equal((await cancelAbsenceRequestRecord(f.env, f.users, f.actors.pracovnik, requestId)).status, "cancelled");
    assert.equal(f.audit.sqlite.prepare("SELECT count(*) AS n FROM absence_approval_history WHERE absence_request_id=?").get(requestId).n, 1);
  }
});

test("approval notifications exclude supervisors who cannot read the absence module", async t => {
  const f = await fixture(t);
  const request = { employeeId: "fx-worker", managerEmail: "stale@example.invalid", managerPhone: "stale-phone" };
  for (const restriction of [
    { permissions: [{ moduleId: "absence", action: "view", allowed: false }] },
    { permissions: [{ moduleId: "absence", action: "approve", allowed: false }] },
    { deniedModules: ["absence"] },
    { active: false, status: "disabled" }
  ]) {
    const users = f.users.map(actor => actor.id === "fx-dispatch" ? { ...actor, ...restriction } : actor);
    const notification = absenceRequestForNotification(request, users);
    assert.equal(notification.managerId, "");
    assert.equal(notification.managerEmail, "");
    assert.equal(notification.managerPhone, "");
    assert.equal(notification.employeeEmail, "fx-worker@example.invalid");
  }
});

test("AI employee search and summaries enforce the same personal and team scopes", async t => {
  const f = await fixture(t);
  f.seedRequest("ai-private", "fx-worker");
  for (const actor of [f.actors.ridic, f.actors.pracovnik, f.actors.readonly]) {
    const response = await f.requests(aiEmployeeSearch, actor, { suffix: "?q=Synthetic&limit=8" });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(payload.employees.map(employee => employee.id), [actor.id]);
    const other = actor.id === "fx-worker" ? "fx-driver" : "fx-worker";
    assert.equal((await f.requests(aiEmployeeSummary, actor, { id: other })).status, 403);
    assert.equal((await f.requests(aiEmployeeSummary, actor, { id: actor.id })).status, 200);
  }
  const team = await f.requests(aiEmployeeSummary, f.actors.dispecer);
  assert.equal(team.status, 200);
  assert.doesNotMatch(await team.text(), /PRIVATE ADDRESS|PRIVATE NOTE|PRIVATE CONTRACT|PRIVATE ABSENCE NOTE/);
});

test("missing personnel schema never widens worker, readonly or supervisor scope", async t => {
  const f = await fixture(t);
  f.core.sqlite.exec("DROP TABLE employee_cards");
  for (const actor of [f.actors.ridic, f.actors.readonly]) {
    assert.equal((await f.requests(employeeGet, actor)).status, 403);
    assert.equal((await f.requests(documentsGet, actor, { suffix: "/documents" })).status, 403);
  }
  const team = await f.requests(employeeGet, f.actors.dispecer);
  assert.equal(team.status, 200);
  const employee = (await team.json()).employee;
  assert.equal(employee.access.scope, "team");
  assert.equal(employee.access.canViewDocuments, false);
  assert.equal("address" in employee, false);
  assert.equal("internalNote" in employee, false);
  assert.equal((await f.requests(documentsGet, f.actors.dispecer, { suffix: "/documents" })).status, 403);
});

test("voice availability applies supplied user scope before its 300-row limit", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 305; i++) {
    f.seedRequest(`availability-other-${i}`, "fx-unrelated", {
      status: "approved", created_at: "2026-01-01T10:00:00Z"
    });
  }
  f.seedRequest("availability-own", "fx-driver", { status: "approved" });
  const own = await listEmployeeAvailabilityForSarlota(f.env, { date: "2027-01-04", userIds: ["FX-DRIVER"] });
  assert.deepEqual(own.map(item => item.employeeId), ["fx-driver"]);
  assert.equal(own[0].availability, "vacation");
  assert.deepEqual(await listEmployeeAvailabilityForSarlota(f.env, { date: "2027-01-04", userIds: ["not-present"] }), []);
  // Reaching the safety limit cannot prove that omitted contacts are available.
  for (const options of [{ date: "2027-01-04" }, { date: "2027-01-04", userIds: [] }]) {
    await assert.rejects(listEmployeeAvailabilityForSarlota(f.env, options), {
      status: 503, code: "absence_availability_unavailable"
    });
  }
});

test("voice availability distinguishes a failed query from an empty verified result", async () => {
  for (const result of [{ success: false, results: [] }, { success: true }, null]) {
    const env = { DB_CORE: { prepare() { return { bind() { return this; }, async all() { return result; } }; } } };
    await assert.rejects(listEmployeeAvailabilityForSarlota(env, { userIds: ["fx-driver"] }), {
      status: 503, code: "absence_availability_unavailable"
    });
  }
});
