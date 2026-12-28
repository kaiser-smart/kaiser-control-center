import assert from "node:assert/strict";
import test from "node:test";
import { createAbsenceRequestsView, dateRange, requestWeek } from "../src/components/AbsenceRequests.js";

const user = { id: "viewer", role: "admin", name: "Test" };
const pending = {
  id: "first", employeeId: user.id, managerName: "Vedoucí A", type: "Dovolená",
  dateFrom: "2027-01-05", dateTo: "2027-01-06", status: "Čeká na schválení"
};
const ready = { status: "ready", rows: [] };
const view = createAbsenceRequestsView({
  escapeHtml: text => String(text).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  durationLabel: () => "2 dny", timeLabel: () => "", detailHref: id => "/detail/" + id,
  queueNotice: queue => queue.status === "ready" ? "" : "Nelze načíst",
  route: tab => "/" + tab
});
function render({ approvals = ready, requests = [pending], state, canCreate = true, own } = {}) {
  return view.personal({ user, inbox: { own: own || { ...ready, rows: requests }, approvals },
    requests, filters: "", state, canCreate, period: "leden 2027" });
}

test("Czech date labels and Monday–Sunday week correctly span calendar boundaries", () => {
  assert.equal(dateRange(pending.dateFrom, pending.dateTo), "5.–6. ledna 2027");
  assert.equal(dateRange("2027-02-01"), "1. února 2027");
  assert.equal(dateRange("2027-01-31", "2027-02-03"), "31. ledna – 3. února 2027");
  assert.equal(dateRange("2026-12-31", "2027-01-02"), "31. prosince 2026 – 2. ledna 2027");
  const week = requestWeek(pending);
  assert.deepEqual(week.map(day => day.label + " " + day.number), ["Po 4", "Út 5", "St 6", "Čt 7", "Pá 8", "So 9", "Ne 10"]);
  assert.deepEqual(week.filter(day => day.selected).map(day => day.iso), [pending.dateFrom, pending.dateTo]);
  assert.equal(requestWeek(pending, -1)[0].iso, "2026-12-28");
  assert.equal(requestWeek(pending, 1)[6].iso, "2027-01-17");
  assert.equal(requestWeek({ dateFrom: "2028-02-29" })[1].number, 29);
  assert.equal(requestWeek({ dateFrom: "2027-03-28" }, 1)[0].iso, "2027-03-29");
  assert.equal(requestWeek({ dateFrom: "2027-10-31" }, 1)[0].iso, "2027-11-01");
  assert.deepEqual(requestWeek({}), []);
});

test("my pending leave and an empty personal approval queue are distinct", () => {
  const page = render();
  assert.match(page, /Moje dovolená/);
  assert.match(page, /Nemáte co schvalovat\./);
  assert.match(page, /Schvaluje Vedoucí A/);
  assert.match(page, /1 čeká/);
  assert.match(page, /0 žádostí/);
  assert.doesNotMatch(page, /data-absence-(approve|reject)|tým/i);
  assert.doesNotMatch(render({ approvals: null, canCreate: false }), /Moje schvalování|K rozhodnutí|data-absence-new-type/);
});

test("no false empty state or approval count on errors and incomplete results", () => {
  const failed = { status: "error", rows: [] };
  const page = render({ approvals: failed, own: failed, requests: [] });
  assert.match(page, /Nelze načíst/);
  assert.doesNotMatch(page, /Nemáte co schvalovat|data-count=|data-absence-open|žádné žádosti/);
  assert.doesNotMatch(render({ approvals: { ...ready, limited: true } }), /Nemáte co schvalovat/);
  assert.doesNotMatch(render({ requests: [] }), /data-absence-open/);
});

test("only the expanded request provides a detail link and selected dates", () => {
  const closed = { ...pending, id: "second", type: "Nemoc", status: "Zamítnuto" };
  const page = render({ requests: [pending, closed], state: { id: closed.id, weeks: 0 } });
  assert.match(page, /Moje nemoc/);
  assert.match(page, /href="\/detail\/second"/);
  assert.match(page, /is-inactive/);
  assert.doesNotMatch(page, /is-selected|Schvaluje Vedoucí|href="\/detail\/first"/);
  assert.doesNotMatch(render({ state: { id: pending.id, collapsed: true } }), /data-absence-open|leave-days/);
  const hostile = render({ requests: [{ ...pending, employeeName: "<img>", managerName: "<script>" }] });
  assert.doesNotMatch(hostile, /<img>|<script>/);
  assert.match(hostile, /&lt;script&gt;/);
});
