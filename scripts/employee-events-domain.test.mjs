import assert from "node:assert/strict";
import test from "node:test";
import {
  parseIsoDate,
  getPragueDateContext,
  evaluateEmployeeActivity,
  buildNamedayEvents,
  buildAnniversaryEvents,
  buildVacationEvents,
  isApprovedVacation
} from "../functions/_lib/employee-events.js";

const TODAY = "2026-12-15";
const employee = (overrides = {}) => ({
  id: "demo-card-01", userId: "demo-account-01", firstName: "Radana", lastName: "Ukázková",
  employmentStatus: "active", startDate: "2016-12-15", departureDate: "", canViewAnniversary: true,
  ...overrides
});
const vacation = (overrides = {}) => ({
  id: "demo-leave-01", employeeId: "demo-account-01", type: "vacation", status: "approved",
  dateFrom: TODAY, dateTo: TODAY, halfDay: false, unit: "days", ...overrides
});

test("date-only validation rejects rollover, timestamps, zero years and non-string values", () => {
  for (const date of ["2024-02-29", "2000-02-29", "0001-01-01", "2026-12-31"]) {
    assert.equal(parseIsoDate(date)?.iso, date);
  }
  for (const date of ["2026-02-29", "1900-02-29", "2100-02-29", "2026-02-31", "2026-04-31",
    "0000-01-01", "10000-01-01", "2026-00-01", "2026-13-01", "2026-12-00", "2026-1-01",
    "2026-12-15T00:00:00Z", "15. 12. 2026", null, undefined, 20261215, {}, []]) {
    assert.equal(parseIsoDate(date), null, String(date));
  }
});

test("Prague civil date and next midnight are independent of device/host timezone", () => {
  const oldZone = process.env.TZ;
  try {
    process.env.TZ = "Pacific/Honolulu";
    for (const [instant, date, next] of [
      ["2026-12-15T22:59:59.999Z", "2026-12-15", "2026-12-15T23:00:00.000Z"],
      ["2026-12-15T23:00:00.000Z", "2026-12-16", "2026-12-16T23:00:00.000Z"],
      ["2026-06-15T21:59:59.999Z", "2026-06-15", "2026-06-15T22:00:00.000Z"],
      ["2026-06-15T22:00:00.000Z", "2026-06-16", "2026-06-16T22:00:00.000Z"],
      ["2026-12-31T23:00:00.000Z", "2027-01-01", "2027-01-01T23:00:00.000Z"]
    ]) {
      assert.deepEqual(getPragueDateContext(new Date(instant)), {
        date, timeZone: "Europe/Prague", generatedAt: instant, nextRolloverAt: next
      });
    }
  } finally {
    if (oldZone === undefined) delete process.env.TZ;
    else process.env.TZ = oldZone;
  }
});

test("Prague rollover correctly spans both the 23-hour and 25-hour DST days", () => {
  const spring = getPragueDateContext(new Date("2026-03-28T23:00:00.000Z"));
  assert.equal(spring.date, "2026-03-29");
  assert.equal(spring.nextRolloverAt, "2026-03-29T22:00:00.000Z");
  assert.equal((Date.parse(spring.nextRolloverAt) - Date.parse(spring.generatedAt)) / 3_600_000, 23);
  const autumn = getPragueDateContext(new Date("2026-10-24T22:00:00.000Z"));
  assert.equal(autumn.date, "2026-10-25");
  assert.equal(autumn.nextRolloverAt, "2026-10-25T23:00:00.000Z");
  assert.equal((Date.parse(autumn.nextRolloverAt) - Date.parse(autumn.generatedAt)) / 3_600_000, 25);
  for (const instant of ["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"]) {
    assert.equal(getPragueDateContext(new Date(instant)).nextRolloverAt, autumn.nextRolloverAt);
  }
});

test("invalid clocks and invalid query dates fail explicitly", () => {
  for (const value of [new Date(NaN), NaN, "not-a-date"]) {
    assert.throws(() => getPragueDateContext(value), /clock_invalid/);
  }
  for (const fn of [buildNamedayEvents, buildAnniversaryEvents]) {
    assert.throws(() => fn([], "2026-02-31"), /date_invalid/);
  }
  assert.throws(() => buildVacationEvents([], [], "2026-02-31"), /date_invalid/);
});

test("active employment remains active without login or a known start date", () => {
  for (const overrides of [
    { hasLogin: false, isHrOnly: true, userId: "" },
    { active: false, status: "disabled" },
    { startDate: null }, { startDate: "" }
  ]) {
    assert.deepEqual(evaluateEmployeeActivity(employee(overrides), TODAY), { active: true, complete: true, reasons: [] });
    assert.equal(buildNamedayEvents([employee(overrides)], TODAY).items.length, 1);
  }
});

test("employment dates are inclusive and future/ended relations never create events", () => {
  assert.equal(evaluateEmployeeActivity(employee({ startDate: TODAY, departureDate: TODAY }), TODAY).active, true);
  assert.deepEqual(evaluateEmployeeActivity(employee({ startDate: "2026-12-16" }), TODAY), { active: false, complete: true, reasons: [] });
  const ended = employee({ employmentStatus: "inactive", departureDate: "2026-12-14" });
  assert.deepEqual(evaluateEmployeeActivity(ended, TODAY), { active: false, complete: true, reasons: [] });
  assert.equal(buildNamedayEvents([ended], TODAY).items.length, 0);
  assert.equal(buildAnniversaryEvents([ended], TODAY).items.length, 0);
  assert.equal(buildVacationEvents([ended], [vacation()], TODAY).items.length, 0);
});

test("contradictory or invalid employment data yields no asserted active employee", () => {
  for (const overrides of [
    { startDate: "2026-02-31" }, { startDate: 20261215 }, { departureDate: "2026-13-15" },
    { startDate: "2016-12-15", departureDate: "2015-12-15" },
    { employmentStatus: "inactive", departureDate: "2026-12-31" },
    { employmentStatus: "active", departureDate: "2026-12-14" },
    { employmentStatus: "" }, { employmentStatus: "unknown" }
  ]) {
    const activity = evaluateEmployeeActivity(employee(overrides), TODAY);
    assert.equal(activity.active, false);
    assert.equal(activity.complete, false);
    assert.ok(activity.reasons.every(reason => !reason.includes("start_date")));
  }
});

test("namedays compare the exact structured name while retaining display diacritics", () => {
  const named = employee({ firstName: "  ŠÁRKA  ", lastName: "  Ukázková  " });
  const output = buildNamedayEvents([named], "2026-06-30");
  assert.equal(output.items[0].displayName, "ŠÁRKA Ukázková");
  assert.equal(output.complete, true);
  assert.equal(buildNamedayEvents([employee({ firstName: "Sarka" })], "2026-06-30").items.length, 1);
  const two = [employee({ firstName: "Jan" }), employee({ id: "demo-card-02", firstName: "Jana" })];
  assert.deepEqual(buildNamedayEvents(two, "2026-06-24").items.map(item => item.displayName), ["Jan Ukázková"]);
});

test("all names for a day and separate employees with the same name are included", () => {
  const people = [employee(), employee({ id: "demo-card-02", userId: "demo-account-02", firstName: "Radan" }),
    employee({ id: "demo-card-03", userId: "demo-account-03" })];
  const output = buildNamedayEvents(people, TODAY);
  assert.equal(output.items.length, 3);
  assert.equal(new Set(output.items.map(item => item.employeeId)).size, 3);
  assert.equal(output.complete, true);
});

test("calendar observance labels never become personal nameday matches", () => {
  for (const [day, name] of [
    ["01-01", "Nový rok"], ["01-06", "Tři králové"], ["05-01", "Svátek práce"],
    ["05-08", "Den vítězství"], ["07-06", "Jan Hus"], ["12-25", "Boží hod vánoční"]
  ]) {
    const people = [employee({ firstName: name }), employee({ id: "jan", firstName: "Jan" })];
    assert.equal(buildNamedayEvents(people, `2026-${day}`).items.length, 0);
  }
});

test("the existing calendar retains both Petr dates and the leap-day name", () => {
  const petr = employee({ firstName: "Petr" });
  assert.equal(buildNamedayEvents([petr], "2026-02-22").items.length, 1);
  assert.equal(buildNamedayEvents([petr], "2026-06-29").items.length, 1);
  const horymir = employee({ firstName: "Horymír" });
  assert.equal(buildNamedayEvents([horymir], "2024-02-29").items.length, 1);
  assert.equal(buildNamedayEvents([horymir], "2025-02-28").items.length, 0);
  assert.equal(buildNamedayEvents([horymir], "2025-03-01").items.length, 0);
});

test("unresolved or missing structured names produce partial, never inferred namedays", () => {
  for (const firstName of ["", "Ing. Radana", "Radana Radan", "Radana-Radan", "Unknown"]) {
    const output = buildNamedayEvents([employee({ firstName, email: "radana@example.test", name: "Radana Ukázková" })], TODAY);
    assert.equal(output.items.length, 0);
    assert.equal(output.complete, false);
  }
  const output = buildNamedayEvents([employee({ lastName: "" })], TODAY);
  assert.equal(output.items.length, 0);
  assert.equal(output.quality.missing_display_name, 1);
});

test("exact duplicate cards are deduplicated and conflicting same-ID cards are withheld", () => {
  assert.equal(buildNamedayEvents([employee(), employee()], TODAY).items.length, 1);
  const conflict = buildNamedayEvents([employee(), employee({ firstName: "Radan" })], TODAY);
  assert.equal(conflict.items.length, 0);
  assert.equal(conflict.complete, false);
  assert.equal(conflict.quality.employee_identity_conflict, 1);
});

test("anniversaries occur only at the four milestones and on the precise month/day", () => {
  const people = [0, 1, 4, 5, 6, 10, 15, 20, 25].map(years => employee({
    id: `demo-card-${years}`, userId: `demo-account-${years}`, startDate: `${2026 - years}-12-15`
  }));
  assert.deepEqual(buildAnniversaryEvents(people, TODAY).items.map(item => item.years).sort((a, b) => a - b), [5, 10, 15, 20]);
  assert.equal(buildAnniversaryEvents(people, "2026-12-14").items.length, 0);
  assert.equal(buildAnniversaryEvents(people, "2026-12-16").items.length, 0);
});

test("anniversary privacy is explicit and quality never reveals forbidden start-date gaps", () => {
  const denied = [employee({ canViewAnniversary: false }), employee({ id: "missing-private", canViewAnniversary: false, startDate: "" })];
  assert.deepEqual(buildAnniversaryEvents(denied, TODAY), { items: [], complete: true, quality: {} });
  assert.equal(buildAnniversaryEvents([employee({ canViewAnniversary: undefined })], TODAY).items.length, 0);
  const missing = buildAnniversaryEvents([employee({ startDate: "" })], TODAY);
  assert.equal(missing.items.length, 0);
  assert.equal(missing.complete, false);
  assert.equal(missing.quality.missing_start_date, 1);
  assert.equal(buildNamedayEvents([employee({ startDate: "" })], TODAY).complete, true);
});

test("leap-day employment anniversaries are never silently shifted", () => {
  const person = employee({ startDate: "2020-02-29" });
  assert.equal(buildAnniversaryEvents([person], "2025-02-28").items.length, 0);
  assert.equal(buildAnniversaryEvents([person], "2025-03-01").items.length, 0);
  assert.equal(buildAnniversaryEvents([person], "2040-02-29").items[0].years, 20);
});

test("only known approved-vacation pairs qualify; pending, recorded and other types do not", () => {
  for (const request of [vacation(), vacation({ type: "Dovolená", status: "Schváleno" }), vacation({ type: "dovolena", status: "schvaleno" })]) {
    assert.equal(isApprovedVacation(request), true);
  }
  const excluded = [
    ...["draft", "pending", "pending_approval", "recorded", "rejected", "cancelled", "", "yes"].map(status => vacation({ status })),
    ...["sick", "doctor", "care", "home_office", "compensatory_leave", "unpaid_leave", "other", ""].map(type => vacation({ type }))
  ];
  excluded.forEach(request => assert.equal(isApprovedVacation(request), false));
  assert.deepEqual(buildVacationEvents([employee()], excluded, TODAY), { items: [], complete: true, quality: {} });
});

test("vacations use verified account IDs, not matching card IDs or historical name snapshots", () => {
  const person = employee({ id: "card-distinct", userId: "account-distinct" });
  const output = buildVacationEvents([person], [
    vacation({ employeeId: "card-distinct" }),
    vacation({ id: "valid", employeeId: "ACCOUNT-DISTINCT", employeeName: "Stale snapshot" })
  ], TODAY);
  assert.deepEqual(output.items, [{ id: `vacation:card-distinct:${TODAY}`, employeeId: "card-distinct", displayName: "Radana Ukázková", halfDay: false }]);
});

test("out-of-scope requests neither create events nor reveal diagnostic counts", () => {
  const output = buildVacationEvents([employee()], [vacation({ employeeId: "unknown-account", dateFrom: "broken" })], TODAY);
  assert.deepEqual(output, { items: [], complete: true, quality: {} });
});

test("vacation intervals include both ends, weekends and year boundaries", () => {
  for (const date of ["2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"]) {
    assert.equal(buildVacationEvents([employee()], [vacation({ dateFrom: "2026-12-18", dateTo: "2026-12-21" })], date).items.length, 1);
  }
  for (const date of ["2026-12-17", "2026-12-22"]) {
    assert.equal(buildVacationEvents([employee()], [vacation({ dateFrom: "2026-12-18", dateTo: "2026-12-21" })], date).items.length, 0);
  }
  assert.equal(buildVacationEvents([employee()], [vacation({ dateFrom: "2026-12-31", dateTo: "2027-01-02" })], "2027-01-01").items.length, 1);
});

test("invalid approved intervals are partial rather than a proven zero", () => {
  for (const overrides of [
    { dateFrom: "2026-02-31" }, { dateTo: "" }, { dateFrom: "2026-12-16", dateTo: "2026-12-15" }
  ]) {
    const output = buildVacationEvents([employee()], [vacation(overrides)], TODAY);
    assert.equal(output.items.length, 0);
    assert.equal(output.complete, false);
    assert.equal(output.quality.vacation_data_invalid, 1);
  }
});

test("a valid one-day half-day is preserved without invented hours", () => {
  const output = buildVacationEvents([employee()], [vacation({ halfDay: 1 })], TODAY);
  assert.equal(output.items[0].halfDay, true);
  assert.equal(output.complete, true);
  assert.deepEqual(Object.keys(output.items[0]).sort(), ["displayName", "employeeId", "halfDay", "id"]);
});

test("multi-day half-days or unsupported units preserve the event but mark length uncertain", () => {
  for (const overrides of [
    { halfDay: true, dateFrom: "2026-12-14", dateTo: "2026-12-16" },
    { unit: "hours" }, { halfDay: "unknown" }
  ]) {
    const output = buildVacationEvents([employee()], [vacation(overrides)], TODAY);
    assert.equal(output.items.length, 1);
    assert.equal(output.items[0].halfDay, null);
    assert.equal(output.complete, false);
    assert.equal(output.quality.vacation_duration_unclear, 1);
  }
});

test("overlapping approved vacations count the person once without summing unknown halves", () => {
  const full = buildVacationEvents([employee()], [vacation(), vacation({ id: "second" })], TODAY);
  assert.equal(full.items.length, 1);
  assert.equal(full.items[0].halfDay, false);
  assert.equal(full.complete, true);
  const duplicate = buildVacationEvents([employee()], [vacation({ halfDay: true }), vacation({ halfDay: true })], TODAY);
  assert.equal(duplicate.items[0].halfDay, true);
  for (const secondHalfDay of [true, false]) {
    const uncertain = buildVacationEvents([employee()], [vacation({ halfDay: true }), vacation({ id: "second", halfDay: secondHalfDay })], TODAY);
    assert.equal(uncertain.items.length, 1);
    assert.equal(uncertain.items[0].halfDay, null);
    assert.equal(uncertain.complete, false);
  }
});

test("ambiguous account-to-card mappings cannot assign a vacation to either card", () => {
  const output = buildVacationEvents([employee(), employee({ id: "another-card" })], [vacation()], TODAY);
  assert.equal(output.items.length, 0);
  assert.equal(output.quality.employee_identity_conflict, 1);
});

test("outputs contain only event fields and allow different event types for one person", () => {
  const person = employee({ email: "sensitive@example.test", address: "private address", internalNote: "do not reveal", dateOfBirth: "1980-12-15" });
  const groups = [buildNamedayEvents([person], TODAY), buildAnniversaryEvents([person], TODAY), buildVacationEvents([person], [vacation({ note: "private reason" })], TODAY)];
  assert.equal(new Set(groups.map(group => group.items[0].id)).size, 3);
  for (const serialized of groups.map(group => JSON.stringify(group))) {
    for (const forbidden of ["sensitive@example.test", "private address", "do not reveal", "1980-12-15", "2016-12-15", "private reason", "demo-account-01"]) {
      assert.equal(serialized.includes(forbidden), false);
    }
  }
});

test("builders do not mutate caller-owned employees or requests", () => {
  const person = Object.freeze(employee());
  const request = Object.freeze(vacation());
  const people = Object.freeze([person]);
  const requests = Object.freeze([request]);
  buildNamedayEvents(people, TODAY);
  buildAnniversaryEvents(people, TODAY);
  buildVacationEvents(people, requests, TODAY);
  assert.equal(person.startDate, "2016-12-15");
  assert.equal(request.halfDay, false);
});
