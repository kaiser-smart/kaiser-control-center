import assert from "node:assert/strict";
import test from "node:test";
import { createEmployeeHomeSummary } from "../src/components/EmployeeHomeSummary.js";
import { canApproveAbsence, canCancelAbsence, canSeeAllAbsences, canSubmitAbsenceForOthers, employeeIdForUser, visibleAbsenceRequests } from "../src/data/absence.js";

const user = (role, extra = {}) => ({ id: "User_CASE/42", role, status: "active", active: true, department: "Provoz", ...extra });
const pending = (extra = {}) => ({ id: "request", employeeId: "employee-other", status: "pending_approval", createdAt: "2026-12-14T08:00:00Z", ...extra });

test("employee identity preserves exact directory IDs", () => {
  assert.equal(employeeIdForUser(user("ridic")), "User_CASE/42");
});

test("readonly and personal roles never inherit another employee's HR data from department or stale manager", () => {
  for (const role of ["ridic", "pracovnik", "readonly"]) {
    const actor = user(role);
    const own = pending({ id: "own", employeeId: actor.id, accessScope: "self" });
    const other = pending({ managerId: actor.id, department: actor.department, accessScope: "team" });
    assert.deepEqual(visibleAbsenceRequests({ requests: [other, own] }, actor), [own]);
    assert.equal(canSeeAllAbsences(actor), false);
    assert.equal(canSubmitAbsenceForOthers(actor), false);
    assert.equal(canApproveAbsence({ ...other, canApprove: true }, actor), false);
  }
});

test("supervisor approval needs the live API decision and respects explicit denial", () => {
  const actor = user("dispecer");
  const stale = pending({ managerId: actor.id, department: actor.department });
  assert.equal(canApproveAbsence(stale, actor), false);
  assert.deepEqual(visibleAbsenceRequests({ requests: [stale] }, actor), []);
  const scoped = { ...stale, accessScope: "team", canApprove: true };
  assert.deepEqual(visibleAbsenceRequests({ requests: [scoped] }, actor), [scoped]);
  assert.equal(canApproveAbsence(scoped, actor), true);
  assert.equal(canApproveAbsence({ ...scoped, canApprove: false }, actor), false);
  assert.equal(canApproveAbsence(scoped, user("dispecer", { permissions: [{ moduleId: "absence", action: "approve", allowed: false }] })), false);
  assert.equal(canApproveAbsence({ ...scoped, employeeId: actor.id }, actor), false);
  assert.equal(canCancelAbsence({ ...scoped, canCancel: false }, actor), false);
});

test("home requests only the signed-in employee's documents and displays actual authorized approvals", async () => {
  const urls = [];
  const actor = user("dispecer");
  const summary = createEmployeeHomeSummary({
    now: () => new Date("2026-12-14T09:00:00Z"),
    request: async url => {
      urls.push(url);
      if (url.includes("/pending")) return { requests: [pending({ canApprove: true }), pending({ canApprove: false }), pending({ canApprove: true, employeeId: actor.id })] };
      if (url.includes("mine=1")) return { requests: [pending({ employeeId: actor.id }), pending({ employeeId: "different" })] };
      if (url.endsWith("/documents")) return { documents: [{ name: "Školení <script>", expiresAt: "2026-12-20", type: "Školení" }] };
      if (url.endsWith("/medical-exam")) return { medicalExam: { nextExamDate: "2027-01-02" } };
      throw new Error("unexpected API");
    }
  });
  await summary.ensure(actor);
  assert.deepEqual(urls.sort(), [
    "/api/absence-requests?mine=1&limit=200", "/api/absence-requests/pending?limit=200",
    "/api/employees/User_CASE%2F42/documents", "/api/employees/User_CASE%2F42/medical-exam"
  ].sort());
  const html = summary.markup(actor);
  assert.match(html, /1 čeká na schválení/);
  assert.match(html, /1 žádost</);
  assert.match(html, /2 termíny/);
  assert.match(html, /Školení &lt;script&gt;/);
  assert.match(html, /href="\/dovolena-nemoc\/ke-schvaleni"/);
  assert.doesNotMatch(html, /<script>/);
  await summary.ensure(actor);
  assert.equal(urls.length, 4, "cached render must not refetch all APIs");
});

test("home distinguishes unavailable data from zero and never asks a worker for approvals", async () => {
  const urls = [];
  const actor = user("pracovnik");
  const summary = createEmployeeHomeSummary({ request: async url => {
    urls.push(url);
    if (url.includes("mine=1")) return { requests: [] };
    if (url.endsWith("/medical-exam")) return { medicalExam: null };
    throw new Error("unavailable");
  } });
  await summary.ensure(actor);
  const html = summary.markup(actor);
  assert.equal(urls.some(url => url.includes("/pending")), false);
  assert.match(html, /Dokumenty nedostupné/);
  assert.doesNotMatch(html, /0 termínů/);
  assert.doesNotMatch(html, /data-employee-home-approvals/);
});

test("clearing or changing the session rejects a delayed home response", async () => {
  const waiters = [];
  let changed = 0;
  const summary = createEmployeeHomeSummary({ request: url => new Promise(resolve => waiters.push({ url, resolve })), onChange: () => changed++ });
  const oldUser = user("admin");
  const pendingLoad = summary.ensure(oldUser);
  summary.clear();
  for (const waiter of waiters) waiter.resolve(waiter.url.endsWith("/documents")
    ? { documents: [{ name: "OLD ACCOUNT DOCUMENT", expiresAt: "2026-12-15" }] }
    : waiter.url.endsWith("/medical-exam") ? { medicalExam: null } : { requests: [] });
  await pendingLoad;
  assert.equal(summary.markup(oldUser), "");
  assert.equal(summary.markup(user("pracovnik", { id: "new-account" })), "");
  assert.equal(changed, 0);
});

test("home does not report zero complete deadlines when the medical source failed", async () => {
  const actor = user("pracovnik");
  const summary = createEmployeeHomeSummary({ request: async url => {
    if (url.includes("mine=1")) return { requests: [] };
    if (url.endsWith("/documents")) return { documents: [] };
    throw new Error("medical source unavailable");
  } });
  await summary.ensure(actor);
  const html = summary.markup(actor);
  assert.match(html, /Část termínů nedostupná/);
  assert.match(html, /Lékařskou prohlídku se nepodařilo načíst/);
  assert.doesNotMatch(html, /0 termínů/);
});

test("an available empty medical record and document list are a verified zero", async () => {
  const actor = user("pracovnik");
  const summary = createEmployeeHomeSummary({ request: async url => url.includes("mine=1")
    ? { requests: [] } : url.endsWith("/documents") ? { documents: [] } : { medicalExam: null } });
  await summary.ensure(actor);
  assert.match(summary.markup(actor), /0 termínů/);
  assert.doesNotMatch(summary.markup(actor), /nedostupn/);
});
