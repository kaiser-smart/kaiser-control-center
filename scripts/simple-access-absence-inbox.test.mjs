import test from "node:test";
import assert from "node:assert/strict";
import {
  assignedToMe, awaitingDecision, canBrowseTeam, createAbsenceInbox, decisionText, INBOX_LIMIT
} from "../src/components/AbsenceInbox.js";

const user = { id: "actor", role: "admin", active: true, status: "active" };
const own = { employeeId: user.id, status: "pending_approval", managerName: "Vedoucí A", canApprove: false };
const direct = { ...own, employeeId: "worker", managerId: "actor", canApprove: true };
const additional = { ...direct, managerId: "another" };
const flush = () => new Promise(resolve => setImmediate(resolve));

test("personal, assigned and other actionable requests never share a count", async () => {
  const calls = [];
  const inbox = createAbsenceInbox({
    onChange() {},
    request: async url => {
      calls.push(url);
      return { requests: [
        { ...own, employeeId: "ACTOR", canApprove: true },
        { ...own, status: "rejected" }, direct, additional,
        { ...direct, canApprove: false }, { ...direct, status: "approved" },
        { ...direct, accessScope: "self" }
      ] };
    }
  });
  const result = inbox.ensure(user);
  assert.equal(result.own.status, "loading");
  await flush();
  assert.equal(inbox.ensure(user), result);
  assert.deepEqual(calls, ["/api/absence-requests?mine=1&limit=200", "/api/absence-requests/pending?limit=200"]);
  assert.equal(result.own.rows.length, 2);
  assert.equal(result.own.rows.filter(awaitingDecision).length, 1);
  assert.deepEqual(result.approvals.rows, [direct, additional]);
  assert.deepEqual(result.approvals.rows.filter(item => assignedToMe(item, user)), [direct]);
  assert.equal(decisionText(own, user), "Schvaluje Vedoucí A");
  assert.equal(decisionText(direct, user), "Čeká na vaše rozhodnutí");
  assert.match(decisionText(additional, user), /Můžete také rozhodnout/);
  assert.equal(decisionText({ ...own, managerName: "", approverName: "Původní" }, user), "Schvalovatel není určen");
  for (const status of ["rejected", "approved", "recorded", "cancelled"]) {
    assert.equal(decisionText({ ...own, status }, user), "");
  }
});

test("permissions suppress unauthorized requests and team controls", async () => {
  const paths = [];
  const inbox = createAbsenceInbox({ onChange() {}, request: async url => { paths.push(url); return { requests: [] }; } });
  for (const role of ["pracovnik", "ridic", "readonly"]) {
    const actor = { ...user, role };
    assert.equal(inbox.ensure(actor).approvals, null);
    assert.equal(canBrowseTeam(actor), false);
  }
  assert.equal(inbox.ensure({ ...user, role: "dispecer", permissions: [{ moduleId: "absence", action: "approve", allowed: false }] }).approvals, null);
  assert.equal(inbox.ensure({ ...user, role: "dispecer", permissions: [{ moduleId: "absence", action: "view", allowed: false }] }), null);
  await flush();
  assert.ok(paths.every(url => url.includes("mine=1")));
});

test("an unavailable queue stays distinct from a verified zero and a bounded list", async () => {
  let now = 0;
  let mode = "error";
  const inbox = createAbsenceInbox({ now: () => now, onChange() {}, request: async url => {
    if (url.includes("mine=1")) return { requests: Array(INBOX_LIMIT).fill(own) };
    if (mode === "error") throw Error("offline");
    if (mode === "waiting") return { requests: [], apiStatus: "waiting" };
    return { requests: [], apiStatus: "ready" };
  } });
  const first = inbox.ensure(user);
  await flush();
  assert.equal(first.approvals.status, "error");
  assert.equal(first.own.limited, true);
  assert.equal(inbox.ensure(user), first);
  now = 61000;
  mode = "waiting";
  const second = inbox.ensure(user);
  await flush();
  assert.equal(second.approvals.status, "error");
  mode = "ready";
  inbox.clear();
  const last = inbox.ensure(user);
  await flush();
  assert.equal(last.approvals.status, "ready");
  assert.equal(last.approvals.rows.length, 0);
});

test("responses that outlive a session or change of permissions are discarded", async () => {
  const pending = [];
  let renders = 0;
  const inbox = createAbsenceInbox({ onChange: () => renders++, request: () => new Promise(resolve => pending.push(resolve)) });
  const before = inbox.ensure(user);
  const after = inbox.ensure({ ...user, role: "pracovnik" });
  pending[0]({ requests: [own] });
  pending[1]({ requests: [direct] });
  await flush();
  assert.equal(renders, 0);
  assert.equal(before.own.rows.length, 0);
  assert.equal(after.approvals, null);
  inbox.clear();
  pending[2]({ requests: [own] });
  await flush();
  assert.equal(renders, 0);
});
