import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { accessScopeVersion, createSessionCookie, requireUserPermission } from "../functions/_lib/auth.js";
import { listEmployeeEvents } from "../functions/_lib/employee-events-store.js";
import { createEmployeeEventsHandler, onRequest as employeeEventsRoute } from "../functions/api/home/employee-events.js";
import { onRequestGet as identityGet } from "../functions/api/me.js";

// Every SQL statement below runs in a new, in-memory SQLite database. The D1
// adapter refuses writes and excessive binding counts on the request path.
// Fixture inserts deliberately bypass that adapter. No remote bindings exist.
class ReadOnlySqliteD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    this.queries = [];
    this.failSelect = null;
  }

  prepare(sql) {
    assert.match(sql.trim(), /^(?:SELECT|WITH)\b/i, "the feed must only prepare SELECT statements");
    assert.doesNotMatch(sql, /\b(?:CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|ATTACH|DETACH|VACUUM)\b|\bREPLACE\s+INTO\b/i,
      "a GET must not mutate schema, data or audit history");
    const database = this;
    let values = [];
    const execute = method => {
      database.queries.push({ sql, values: [...values], method });
      const failure = database.failSelect?.(sql, values);
      if (failure === "throw") throw new Error("Synthetic source unavailable");
      if (failure === "unsuccessful") return { success: false, results: [] };
      const statement = database.sqlite.prepare(sql);
      if (method === "all") return { success: true, results: statement.all(...values) };
      return statement.get(...values) ?? null;
    };
    return {
      bind(...bindings) {
        assert.ok(bindings.length <= 100, "D1 accepts at most 100 bound parameters");
        values = bindings;
        return this;
      },
      async all() { return execute("all"); },
      async first(column) { const result = execute("first"); return column ? result?.[column] ?? null : result; },
      async run() { assert.fail("the feed attempted a write"); }
    };
  }

  async batch() { assert.fail("the feed attempted a batch mutation"); }
}

const NOW = "2026-12-15T10:00:00.000Z";
const TODAY = "2026-12-15";
const CATEGORIES = ["namedays", "vacations", "anniversaries"];
const COMPANY_ROLES = ["admin", "management", "kancelar"];
const migration = path => readFileSync(new URL(`../migrations/${path}`, import.meta.url), "utf8");
const schemas = migration("modular/core/0003_remaining_core_schema.sql")
  .match(/CREATE TABLE IF NOT EXISTS (?:users|employee_cards|employee_hr_profiles)\s*\([\s\S]*?\);/g).join("\n");
const actor = (id, role, extra = {}) => ({
  id, role, name: `Radan ${id}`, email: `${id}@example.invalid`, phone: "PRIVATE PHONE",
  active: true, status: "active", managerId: "", department: "Synthetic shared department", permissions: [], ...extra
});

function fixture(t, { minimal = false, legacyNullableDates = false } = {}) {
  const core = new ReadOnlySqliteD1();
  core.sqlite.exec(schemas);
  const absenceSchema = migration("modular/core/0002_absence_core.sql");
  // A weaker historical constraint lets the failure fixture exercise NULLs as
  // well as malformed non-null dates. Production migrations are not modified.
  core.sqlite.exec(legacyNullableDates ? absenceSchema.replace(/(date_(?:from|to) TEXT) NOT NULL/g, "$1") : absenceSchema);
  t.after(() => core.sqlite.close());
  const actors = {
    admin: actor("fx-admin", "admin"),
    ...(!minimal && {
      management: actor("fx-management", "management"),
      kancelar: actor("fx-office", "kancelar"),
      dispecer: actor("fx-dispatch", "dispecer"),
      garazmistr: actor("fx-garage", "garazmistr"),
      ridic: actor("fx-driver", "ridic", { managerId: "fx-dispatch" }),
      pracovnik: actor("fx-worker", "pracovnik", { managerId: "fx-dispatch" }),
      readonly: actor("fx-readonly", "readonly"),
      unrelated: actor("fx-unrelated", "pracovnik", { managerId: "fx-garage" })
    })
  };
  const users = [];
  const env = { APP_ENV: "test", AUTH_SESSION_SECRET: "isolated-kai25-synthetic-secret", DB_CORE: core };
  for (const binding of ["DB_ARCHIVE", "DB_AUDIT", "DB_LEGACY", "DB", "SMART_ODPADY_DOCUMENTS"]) {
    Object.defineProperty(env, binding, { get() { assert.fail(`the feed accessed forbidden binding ${binding}`); } });
  }

  const insert = (table, fields) => core.sqlite.prepare(
    `INSERT INTO ${table} (${Object.keys(fields).join(",")}) VALUES (${Object.keys(fields).map(() => "?").join(",")})`
  ).run(...Object.values(fields));
  const seedCard = (person, extra = {}) => {
    const row = {
      id: `card-${person.id}`, user_id: person.id, first_name: "Radan", last_name: person.id,
      role: person.role, manager_id: person.managerId || "", department: "Stale card department",
      employment_status: "active", start_date: "2021-12-15", email: "PRIVATE EMAIL", phone: "PRIVATE PHONE",
      address: "PRIVATE ADDRESS", internal_note: "PRIVATE PERSONNEL NOTE", employment_type: "PRIVATE CONTRACT",
      created_at: "2026-01-01", updated_at: "2026-01-01", ...extra
    };
    insert("employee_cards", row);
    insert("employee_hr_profiles", { employee_id: row.id, departure_date: null, bank_account: "PRIVATE BANK ACCOUNT", updated_at: NOW });
    return row.id;
  };
  const seedUser = (person, { card = true, cardFields = {} } = {}) => {
    users.push(person);
    insert("users", {
      id: person.id, name: person.name, email: person.email, phone: person.phone, role: person.role,
      active: person.active === false ? 0 : 1, status: person.status, manager_id: person.managerId,
      department: person.department, permissions_json: JSON.stringify(person.permissions || []),
      denied_modules_json: person.deniedModules ? JSON.stringify(person.deniedModules) : null,
      created_at: "2026-01-01", updated_at: "2026-01-01"
    });
    if (card) seedCard(person, cardFields);
    return person;
  };
  const seedVacation = (id, employeeId, extra = {}) => insert("absence_requests", {
    id, employee_id: employeeId, employee_name: "PRIVATE STALE ABSENCE NAME", type: "vacation",
    status: "approved", date_from: TODAY, date_to: TODAY, half_day: 0, unit: "days",
    manager_id: "fx-garage", note: "PRIVATE ABSENCE NOTE", rejection_reason: "PRIVATE REJECTION",
    approver_id: "PRIVATE APPROVER", created_at: NOW, updated_at: NOW, ...extra
  });
  for (const person of Object.values(actors)) {
    seedUser(person, { cardFields: person.id === "fx-worker" ? { manager_id: "fx-garage" } : {} });
    seedVacation(`vacation-${person.id}`, person.id);
  }

  const context = async person => {
    const employeeScopeRows = core.sqlite.prepare("SELECT id,user_id,manager_id FROM employee_cards ORDER BY id").all();
    const directoryIds = new Set(users.map(item => item.id.trim().toLowerCase()));
    const personnel = employeeScopeRows.map(row => {
      const accountId = String(String(row.user_id || "").trim() || row.id).trim().toLowerCase();
      return [row.id, accountId, directoryIds.has(accountId) ? "" : row.manager_id];
    });
    return { user: { ...person, accessScopeVersion: await accessScopeVersion(users, personnel) }, users, employeeScopeRows };
  };
  const request = async (person, { query = "", method = "GET", now = NOW, cookie, requestEnv = env } = {}) => {
    const value = cookie !== undefined ? cookie : person ? (await createSessionCookie(env, person)).split(";")[0] : "";
    const req = new Request(`https://test.invalid/api/home/employee-events${query}`, { method, headers: value ? { Cookie: value } : {} });
    return createEmployeeEventsHandler({ now: () => new Date(now) })({ env: requestEnv, request: req });
  };
  const list = async (person, options = {}) => listEmployeeEvents(env, await context(person), { now: new Date(NOW), ...options });
  return { core, env, actors, users, seedCard, seedUser, seedVacation, context, request, list };
}

function ids(result, category) {
  return (result.categories[category].items || []).map(item => item.employeeId).sort();
}

function assertPrivateNoStore(response) {
  const cache = response.headers.get("Cache-Control") || "";
  assert.match(cache, /(?:^|,)\s*private\s*(?:,|$)/i);
  assert.match(cache, /(?:^|,)\s*no-store\s*(?:,|$)/i);
}

function assertMinimalEvents(result) {
  for (const category of CATEGORIES) {
    for (const item of result.categories[category].items || []) {
      const allowed = ["id", "employeeId", "displayName", ...(category === "vacations" ? ["halfDay"] : []), ...(category === "anniversaries" ? ["years"] : [])];
      assert.deepEqual(Object.keys(item).sort(), allowed.sort(), `minimal ${category} event projection`);
    }
  }
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /PRIVATE|start_date|startDate|departure_date|departureDate|permissions_json|manager_id|managerId|rejection_reason|bank_account/);
}

function assertBusinessBudget(f, maximum = 2) {
  assert.ok(f.core.queries.length <= maximum, `expected <= ${maximum} SELECTs, got ${f.core.queries.length}`);
  for (const query of f.core.queries) {
    assert.doesNotMatch(query.sql, /\bSELECT\s+(?:\w+\.)?\*/i, "business SQL must use a narrow projection");
    assert.ok(query.values.length <= 100);
  }
}

test("all eight roles use current self/direct-report/company scope; tenure stays private", async t => {
  const f = fixture(t);
  for (const role of ["admin", "management", "kancelar", "dispecer", "garazmistr", "ridic", "pracovnik", "readonly"]) {
    f.core.queries.length = 0;
    const result = await f.list(f.actors[role]);
    const expectedAccounts = COMPANY_ROLES.includes(role) ? f.users.map(person => person.id)
      : role === "dispecer" ? ["fx-dispatch", "fx-driver", "fx-worker"]
        : role === "garazmistr" ? ["fx-garage", "fx-unrelated"] : [f.actors[role].id];
    const expectedCards = expectedAccounts.map(id => `card-${id}`).sort();
    assert.deepEqual(ids(result, "namedays"), expectedCards, role);
    assert.deepEqual(ids(result, "vacations"), expectedCards, role);
    assert.deepEqual(ids(result, "anniversaries"), COMPANY_ROLES.includes(role) ? expectedCards : [`card-${f.actors[role].id}`], role);
    for (const category of CATEGORIES) {
      assert.equal(result.categories[category].count, result.categories[category].items.length);
      assert.equal(result.categories[category].status, "ready", `${role}/${category}`);
      assert.equal(result.categories[category].complete, true);
    }
    assertMinimalEvents(result);
    assertBusinessBudget(f);
  }
});

test("the real cookie handler reads one strict directory snapshot and only CORE", async t => {
  const f = fixture(t);
  const response = await f.request(f.actors.dispecer);
  assert.equal(response.status, 200);
  assertPrivateNoStore(response);
  const result = await response.json();
  assert.deepEqual(ids(result, "namedays"), ["card-fx-dispatch", "card-fx-driver", "card-fx-worker"]);
  assert.deepEqual(ids(result, "anniversaries"), ["card-fx-dispatch"]);
  assert.equal(result.date, TODAY);
  assert.equal(result.timeZone, "Europe/Prague");
  assert.equal(result.generatedAt, NOW);
  assert.equal(result.nextRolloverAt, "2026-12-15T23:00:00.000Z");
  assert.equal(result.refreshAfterSeconds, 300);
  assert.match(result.accessScopeVersion, /^[a-f0-9]{64}$/);
  assert.equal(f.core.queries.filter(query => /\bFROM\s+users\b/i.test(query.sql)).length, 1);
  assert.ok(f.core.queries.length <= 4, "two auth SELECTs plus at most two business SELECTs");
  assertMinimalEvents(result);
});

test("the auth context is opt-in and does not change existing permission response or user shapes", async t => {
  const f = fixture(t);
  const cookie = (await createSessionCookie(f.env, f.actors.pracovnik)).split(";")[0];
  const req = new Request("https://test.invalid/api/home/employee-events", { headers: { Cookie: cookie } });
  const standard = await requireUserPermission(f.env, req, "absence", "view");
  assert.deepEqual(Object.keys(standard).sort(), ["response", "user"]);
  assert.equal(standard.user.users, undefined);
  assert.equal(standard.user.employeeScopeRows, undefined);
  const context = await requireUserPermission(f.env, req, "absence", "view", { includeDirectory: true });
  assert.equal(context.response, null);
  assert.ok(Array.isArray(context.users));
  assert.ok(Array.isArray(context.employeeScopeRows));
  assert.equal(context.user.users, undefined);
  assert.equal(context.user.employeeScopeRows, undefined);
});

test("a cleared current manager overrides stale card/request managers and shared department", async t => {
  const f = fixture(t);
  f.actors.pracovnik.managerId = "";
  f.core.sqlite.prepare("UPDATE users SET manager_id='' WHERE id='fx-worker'").run();
  const dispatcher = await f.list(f.actors.dispecer);
  const garage = await f.list(f.actors.garazmistr);
  for (const category of CATEGORIES) {
    assert.ok(!ids(dispatcher, category).includes("card-fx-worker"));
    assert.ok(!ids(garage, category).includes("card-fx-worker"));
  }
  const response = await f.request(f.actors.dispecer);
  assert.equal(response.status, 200);
  assert.ok(!ids(await response.json(), "vacations").includes("card-fx-worker"));
});

test("stable card ids differ from account ids; vacation joins never fall back to an arbitrary card id", async t => {
  const f = fixture(t);
  f.core.sqlite.prepare("DELETE FROM absence_requests WHERE employee_id='fx-worker'").run();
  f.seedVacation("wrong-identity", "card-fx-worker");
  const result = await f.list(f.actors.pracovnik);
  assert.deepEqual(ids(result, "namedays"), ["card-fx-worker"]);
  assert.deepEqual(ids(result, "vacations"), []);
  f.seedVacation("valid-account", "  FX-WORKER  ");
  assert.deepEqual(ids(await f.list(f.actors.pracovnik), "vacations"), ["card-fx-worker"]);
});

test("HR-only active cards appear in permitted people events without inventing complete vacation coverage", async t => {
  const f = fixture(t);
  const hr = actor("hr-synthetic", "pracovnik", { managerId: "fx-dispatch" });
  const cardId = f.seedCard(hr, { id: "hr-only-card", user_id: "hr-only-card", is_hr_only: 1, source_system: "synthetic", source_employee_key: "synthetic-01" });
  f.seedVacation("unsupported-hr-vacation", cardId);
  const admin = await f.list(f.actors.admin);
  const dispatcher = await f.list(f.actors.dispecer);
  assert.ok(ids(admin, "namedays").includes(cardId));
  assert.ok(ids(admin, "anniversaries").includes(cardId));
  assert.ok(ids(dispatcher, "namedays").includes(cardId));
  assert.ok(!ids(dispatcher, "anniversaries").includes(cardId));
  for (const result of [admin, dispatcher]) {
    assert.ok(!ids(result, "vacations").includes(cardId));
    assert.equal(result.categories.vacations.status, "partial");
    assert.equal(result.categories.vacations.complete, false);
  }
  assert.ok(!ids(await f.list(f.actors.readonly), "namedays").includes(cardId));
});

test("an orphan account reference is not promoted to an HR-only identity by a stale card manager", async t => {
  const f = fixture(t);
  const unknown = actor("unknown-account", "pracovnik", { managerId: "fx-dispatch" });
  const cardId = f.seedCard(unknown, { id: "orphan-account-card", is_hr_only: 0, source_system: null });
  for (const viewer of [f.actors.admin, f.actors.dispecer]) {
    const result = await f.list(viewer);
    for (const category of CATEGORIES) assert.ok(!ids(result, category).includes(cardId));
    assert.equal(result.categories.namedays.status, "partial");
  }
});

test("empty user_id can use a unique current account whose id equals the card id", async t => {
  const f = fixture(t);
  f.core.sqlite.prepare("DELETE FROM employee_cards WHERE user_id='fx-worker'").run();
  f.seedCard(f.actors.pracovnik, { id: "fx-worker", user_id: "" });
  const result = await f.list(f.actors.pracovnik);
  for (const category of CATEGORIES) assert.deepEqual(ids(result, category), ["fx-worker"]);
});

test("disabled subject login does not terminate employment; a disabled viewer cannot authenticate", async t => {
  const f = fixture(t);
  f.actors.pracovnik.active = false;
  f.actors.pracovnik.status = "disabled";
  f.core.sqlite.prepare("UPDATE users SET active=0,status='disabled' WHERE id='fx-worker'").run();
  const result = await f.list(f.actors.admin);
  for (const category of CATEGORIES) assert.ok(ids(result, category).includes("card-fx-worker"));
  const response = await f.request(f.actors.pracovnik);
  assert.equal(response.status, 401);
  assertPrivateNoStore(response);
});

test("ambiguous normalized card/account bindings never expose either identity", async t => {
  const f = fixture(t);
  f.seedCard(f.actors.pracovnik, { id: "duplicate-worker-card", user_id: " FX-WORKER " });
  const result = await f.list(f.actors.dispecer);
  for (const category of ["namedays", "vacations"]) {
    assert.ok(!ids(result, category).includes("card-fx-worker"));
    assert.ok(!ids(result, category).includes("duplicate-worker-card"));
    assert.equal(result.categories[category].status, "partial");
  }
  assertMinimalEvents(result);
});

test("unverified structured data stays partial without leaking missing data outside the viewer's scope", async t => {
  const f = fixture(t);
  f.core.sqlite.prepare("UPDATE employee_cards SET first_name='',start_date=NULL WHERE user_id='fx-worker'").run();
  const worker = await f.list(f.actors.pracovnik);
  assert.deepEqual(ids(worker, "namedays"), []);
  assert.deepEqual(ids(worker, "anniversaries"), []);
  assert.equal(worker.categories.namedays.status, "partial");
  assert.equal(worker.categories.anniversaries.status, "partial");
  const unrelated = await f.list(f.actors.readonly);
  for (const category of CATEGORIES) assert.equal(unrelated.categories[category].status, "ready");
});

test("only approved vacation aliases overlapping Prague today are selected", async t => {
  const f = fixture(t, { minimal: true });
  f.core.sqlite.prepare("DELETE FROM absence_requests").run();
  const cases = [
    ["canonical", { type: "vacation", status: "approved" }, true],
    ["czech", { type: "dovolená", status: "schváleno" }, true],
    ["upper-czech", { type: " DOVOLENÁ ", status: " SCHVÁLENO " }, true],
    ["plain-czech", { type: "dovolena", status: "schvaleno" }, true],
    ["inclusive-start", { date_from: TODAY, date_to: "2026-12-17" }, true],
    ["inclusive-end", { date_from: "2026-12-13", date_to: TODAY }, true],
    ["recorded", { status: "recorded" }, false],
    ["pending", { status: "pending_approval" }, false],
    ["draft", { status: "draft" }, false],
    ["cancelled", { status: "cancelled" }, false],
    ["rejected", { status: "rejected" }, false],
    ["sick", { type: "sick" }, false],
    ["doctor", { type: "doctor" }, false],
    ["care", { type: "care" }, false],
    ["unpaid", { type: "unpaid_leave" }, false],
    ["compensatory", { type: "compensatory_leave" }, false],
    ["other", { type: "other" }, false],
    ["yesterday", { date_from: "2026-12-14", date_to: "2026-12-14" }, false],
    ["tomorrow", { date_from: "2026-12-16", date_to: "2026-12-16" }, false],
    ["invalid-date", { date_from: "2026-02-31", date_to: TODAY }, false]
  ];
  for (const [id, fields] of cases) {
    f.seedUser(actor(`case-${id}`, "pracovnik"));
    f.seedVacation(`request-${id}`, `case-${id}`, fields);
  }
  f.core.queries.length = 0;
  const result = await f.list(f.actors.admin);
  assert.deepEqual(ids(result, "vacations"), cases.filter(([, , included]) => included).map(([id]) => `card-case-${id}`).sort());
  assertBusinessBudget(f);
});

test("approved vacations with unknown dates cannot masquerade as a complete zero", async t => {
  const f = fixture(t, { legacyNullableDates: true });
  f.core.sqlite.prepare("DELETE FROM absence_requests").run();
  f.seedVacation("unknown-date", "fx-worker", { date_from: null });
  for (const [from, to] of [[null, TODAY], [TODAY, null], ["2026-99-01", "2026-99-02"], ["2026-02-31", "2026-02-31"], ["2026-12-17", "2026-12-13"], ["", ""]]) {
    f.core.sqlite.prepare("UPDATE absence_requests SET date_from=?,date_to=? WHERE id='unknown-date'").run(from, to);
    f.core.queries.length = 0;
    const result = await f.list(f.actors.pracovnik);
    assert.deepEqual(ids(result, "vacations"), [], String(from));
    assert.equal(result.categories.vacations.count, 0);
    assert.equal(result.categories.vacations.status, "partial", `${String(from)} to ${String(to)}`);
    assert.equal(result.categories.vacations.complete, false);
    assertBusinessBudget(f);
  }
  const unrelated = await f.list(f.actors.readonly);
  assert.equal(unrelated.categories.vacations.status, "ready", "an out-of-scope invalid row must not leak via quality state");
  f.core.sqlite.prepare("UPDATE absence_requests SET status='recorded' WHERE id='unknown-date'").run();
  assert.equal((await f.list(f.actors.pracovnik)).categories.vacations.status, "ready", "recorded absences do not affect approved-vacation coverage");
});

test("overlapping requests deduplicate people and uncertain half-days remain uncertain", async t => {
  const f = fixture(t);
  f.core.sqlite.prepare("DELETE FROM absence_requests").run();
  f.seedVacation("worker-full-one", "fx-worker");
  f.seedVacation("worker-full-two", "fx-worker", { date_from: "2026-12-14" });
  f.seedVacation("driver-half", "fx-driver", { half_day: 1 });
  f.seedVacation("read-only-multiday-half", "fx-readonly", { half_day: 1, date_from: "2026-12-14" });
  const result = await f.list(f.actors.admin);
  assert.equal(result.categories.vacations.items.length, 3);
  const durations = new Map(result.categories.vacations.items.map(item => [item.employeeId, item.halfDay]));
  assert.equal(durations.get("card-fx-worker"), false);
  assert.equal(durations.get("card-fx-driver"), true);
  assert.equal(durations.get("card-fx-readonly"), null);
  assert.equal(result.categories.vacations.status, "partial");
  assertMinimalEvents(result);
});

test("two separate half-day approvals on the same day do not invent a known duration", async t => {
  const f = fixture(t);
  f.core.sqlite.prepare("DELETE FROM absence_requests").run();
  f.seedVacation("first-half-without-time", "fx-worker", { half_day: 1 });
  f.seedVacation("second-half-without-time", "fx-worker", { half_day: 1 });
  const result = await f.list(f.actors.pracovnik);
  assert.deepEqual(ids(result, "vacations"), ["card-fx-worker"]);
  assert.equal(result.categories.vacations.items[0].halfDay, null);
  assert.equal(result.categories.vacations.status, "partial");
});

test("an invalid stored half-day flag is not coerced to a confirmed half-day", async t => {
  const f = fixture(t);
  f.core.sqlite.prepare("DELETE FROM absence_requests").run();
  f.seedVacation("invalid-half-flag", "fx-worker", { half_day: 2 });
  for (const value of [2, "unknown"]) {
    f.core.sqlite.prepare("UPDATE absence_requests SET half_day=? WHERE id='invalid-half-flag'").run(value);
    const result = await f.list(f.actors.pracovnik);
    assert.deepEqual(ids(result, "vacations"), ["card-fx-worker"]);
    assert.equal(result.categories.vacations.items[0].halfDay, null, String(value));
    assert.equal(result.categories.vacations.status, "partial");
  }
});

test("scope precedes the 200-person page cap and uses bounded JSON bindings", async t => {
  const f = fixture(t);
  for (let i = 0; i < 250; i++) f.seedUser(actor(`aaa-unrelated-${String(i).padStart(3, "0")}`, "pracovnik", { managerId: "fx-garage" }));
  f.core.queries.length = 0;
  const result = await f.list(f.actors.dispecer);
  assert.deepEqual(ids(result, "namedays"), ["card-fx-dispatch", "card-fx-driver", "card-fx-worker"]);
  assert.equal(result.hasMore, false);
  assertBusinessBudget(f);
});

test("1100 overlapping requests for one person cannot hide another person's approved vacation", async t => {
  const f = fixture(t);
  f.core.sqlite.prepare("DELETE FROM absence_requests").run();
  for (let i = 0; i < 1100; i++) f.seedVacation(`duplicate-${String(i).padStart(4, "0")}`, "fx-driver");
  f.seedVacation("last-distinct-person", "fx-worker");
  f.core.queries.length = 0;
  const result = await f.list(f.actors.dispecer);
  assert.deepEqual(ids(result, "vacations"), ["card-fx-driver", "card-fx-worker"]);
  assert.equal(result.categories.vacations.count, 2);
  assert.equal(result.categories.vacations.status, "ready");
  assertBusinessBudget(f);
});

test("451 employees paginate without silent loss, duplicate people or per-person queries", async t => {
  const f = fixture(t, { minimal: true });
  for (let i = 0; i < 450; i++) {
    const person = f.seedUser(actor(`scale-${String(i).padStart(4, "0")}`, "pracovnik"));
    f.seedVacation(`scale-vacation-${i}`, person.id);
  }
  const seen = Object.fromEntries(CATEGORIES.map(category => [category, new Set()]));
  let cursor = "";
  let pages = 0;
  do {
    f.core.queries.length = 0;
    const result = await f.list(f.actors.admin, { cursor });
    pages++;
    assert.ok(pages <= 3, "pagination must finish in three pages");
    assertBusinessBudget(f);
    assert.ok(result.categories.namedays.items.length <= 200);
    for (const category of CATEGORIES) {
      const section = result.categories[category];
      assert.equal(section.count, section.items.length);
      assert.equal(section.nextCursor, result.nextCursor);
      assert.equal(section.hasMore, result.hasMore);
      for (const id of ids(result, category)) {
        assert.ok(!seen[category].has(id), `${category}: ${id} appeared on two pages`);
        seen[category].add(id);
      }
    }
    cursor = result.nextCursor || "";
    assert.equal(Boolean(cursor), result.hasMore);
  } while (cursor);
  assert.equal(pages, 3);
  for (const category of CATEGORIES) assert.equal(seen[category].size, 451, category);
});

test("missing/invalid sessions, denied grants and forbidden HTTP methods never return events", async t => {
  const f = fixture(t);
  for (const cookie of ["", "kaiser_session=invalid"]) {
    f.core.queries.length = 0;
    const response = await f.request(null, { cookie });
    assert.equal(response.status, 401);
    assertPrivateNoStore(response);
    assert.equal(f.core.queries.length, 0);
  }
  f.core.sqlite.prepare("UPDATE users SET permissions_json=? WHERE id='fx-dispatch'")
    .run(JSON.stringify([{ moduleId: "absence", action: "view", allowed: false }]));
  const denied = await f.request(f.actors.dispecer);
  assert.equal(denied.status, 403);
  assertPrivateNoStore(denied);
  assert.equal((await denied.json()).categories, undefined);
  const post = await employeeEventsRoute({ request: new Request("https://test.invalid/api/home/employee-events", { method: "POST" }), env: f.env });
  assert.equal(post.status, 405);
  assertPrivateNoStore(post);
});

test("the generic Pages route delegates GET and rejects all non-GET methods", async t => {
  const f = fixture(t);
  const cookie = (await createSessionCookie(f.env, f.actors.pracovnik)).split(";")[0];
  const response = await employeeEventsRoute({ env: f.env, request: new Request("https://test.invalid/api/home/employee-events", { headers: { Cookie: cookie } }) });
  assert.equal(response.status, 200);
  assertPrivateNoStore(response);
  assert.equal((await response.json()).timeZone, "Europe/Prague");
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
    const denied = await employeeEventsRoute({ env: f.env, request: new Request("https://test.invalid/api/home/employee-events", { method, headers: { Cookie: cookie } }) });
    assert.equal(denied.status, 405, method);
    assert.equal(denied.headers.get("Allow"), "GET");
    assertPrivateNoStore(denied);
  }
});

test("all request selectors except one cursor are rejected; client time cannot affect Prague dates", async t => {
  const f = fixture(t);
  for (const query of ["?date=2001-01-01", "?userId=fx-admin", "?scope=company", "?companyId=other", "?limit=999", "?category=anniversaries", "?cursor=a&cursor=b", "?cursor=malformed"]) {
    const response = await f.request(f.actors.pracovnik, { query });
    assert.equal(response.status, 400, query);
    assertPrivateNoStore(response);
    assert.equal((await response.json()).categories, undefined);
  }
  const response = await f.request(f.actors.pracovnik, { now: "2026-12-14T23:05:00.000Z" });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.date, TODAY);
  assert.deepEqual(ids(result, "namedays"), ["card-fx-worker"]);
});

test("cursor authentication binds the page to the server date, current scope and viewer", async t => {
  const f = fixture(t, { minimal: true });
  for (let i = 0; i < 205; i++) f.seedUser(actor(`cursor-${String(i).padStart(4, "0")}`, "pracovnik"));
  const initial = await f.request(f.actors.admin);
  assert.equal(initial.status, 200);
  const { nextCursor } = await initial.json();
  assert.ok(nextCursor);
  const query = `?cursor=${encodeURIComponent(nextCursor)}`;
  const continuation = await f.request(f.actors.admin, { query });
  assert.equal(continuation.status, 200);
  const tomorrow = await f.request(f.actors.admin, { query, now: "2026-12-16T10:00:00.000Z" });
  assert.equal(tomorrow.status, 409);
  assertPrivateNoStore(tomorrow);
  const other = await f.request(f.users.find(person => person.id.startsWith("cursor-")), { query });
  assert.equal(other.status, 409);
  f.core.sqlite.prepare("UPDATE users SET manager_id='changed-manager' WHERE id='cursor-0000'").run();
  const changedScope = await f.request(f.actors.admin, { query });
  assert.equal(changedScope.status, 409);
  assertPrivateNoStore(changedScope);
  const index = Math.floor(nextCursor.length / 2);
  const tampered = `${nextCursor.slice(0, index)}${nextCursor[index] === "A" ? "B" : "A"}${nextCursor.slice(index + 1)}`;
  const forged = await f.request(f.actors.admin, { query: `?cursor=${encodeURIComponent(tampered)}` });
  assert.equal(forged.status, 400);
  assertPrivateNoStore(forged);
});

test("relinking a card changes the /me scope and invalidates cursors while stale linked managers do not", async t => {
  const f = fixture(t, { minimal: true });
  for (let i = 0; i < 205; i++) f.seedUser(actor(`linked-${String(i).padStart(4, "0")}`, "pracovnik"));
  f.seedUser(actor("relink-target", "pracovnik"), { card: false });
  const cookie = (await createSessionCookie(f.env, f.actors.admin)).split(";")[0];
  const identity = async () => {
    const response = await identityGet({ env: f.env, request: new Request("https://test.invalid/api/me", { headers: { Cookie: cookie } }) });
    assert.equal(response.status, 200);
    return (await response.json()).user;
  };
  const before = await identity();
  const first = await (await f.request(f.actors.admin)).json();
  assert.equal(first.accessScopeVersion, before.accessScopeVersion);
  assert.ok(first.nextCursor);
  const query = `?cursor=${encodeURIComponent(first.nextCursor)}`;

  f.core.sqlite.prepare("UPDATE employee_cards SET manager_id='stale-manager-only' WHERE id='card-linked-0000'").run();
  assert.equal((await identity()).accessScopeVersion, before.accessScopeVersion, "a linked card manager is not authoritative");
  assert.equal((await f.request(f.actors.admin, { query })).status, 200);

  f.core.sqlite.prepare("UPDATE employee_cards SET user_id='relink-target' WHERE id='card-linked-0000'").run();
  const after = await identity();
  assert.notEqual(after.accessScopeVersion, before.accessScopeVersion, "identity bindings are part of the current authorization scope");
  const expired = await f.request(f.actors.admin, { query });
  assert.equal(expired.status, 409);
  assertPrivateNoStore(expired);
  const refreshed = await (await f.request(f.actors.admin)).json();
  assert.equal(refreshed.accessScopeVersion, after.accessScopeVersion);
});

test("directory and personnel-scope failures lock access instead of falling back", async t => {
  const f = fixture(t);
  for (const failure of ["throw", "unsuccessful"]) {
    f.core.failSelect = sql => /\bFROM\s+users\b/i.test(sql) ? failure : null;
    const response = await f.request(f.actors.admin);
    assert.equal(response.status, 503, failure);
    assertPrivateNoStore(response);
    assert.equal((await response.json()).categories, undefined);
  }
  f.core.failSelect = sql => /SELECT\s+id,\s*user_id,\s*manager_id\s+FROM\s+employee_cards/i.test(sql) ? "throw" : null;
  const scopeFailure = await f.request(f.actors.admin);
  assert.equal(scopeFailure.status, 503);
  assertPrivateNoStore(scopeFailure);
  const missingCore = await f.request(f.actors.admin, { requestEnv: { APP_ENV: "production", AUTH_SESSION_SECRET: f.env.AUTH_SESSION_SECRET } });
  assert.equal(missingCore.status, 503);
  assertPrivateNoStore(missingCore);
});

test("profile-source failure is 503; absence failure preserves safe categories with an unavailable count", async t => {
  const f = fixture(t);
  f.core.failSelect = sql => /\bemployee_hr_profiles\b/i.test(sql) ? "throw" : null;
  const unavailablePeople = await f.request(f.actors.pracovnik);
  assert.equal(unavailablePeople.status, 503);
  assertPrivateNoStore(unavailablePeople);
  for (const failure of ["throw", "unsuccessful"]) {
    f.core.failSelect = sql => /\bFROM\s+absence_requests\b/i.test(sql) ? failure : null;
    const response = await f.request(f.actors.pracovnik);
    assert.equal(response.status, 200);
    assertPrivateNoStore(response);
    const result = await response.json();
    assert.deepEqual(ids(result, "namedays"), ["card-fx-worker"]);
    assert.deepEqual(ids(result, "anniversaries"), ["card-fx-worker"]);
    assert.equal(result.categories.vacations.status, "unavailable");
    assert.equal(result.categories.vacations.count, null);
    assert.equal(result.categories.vacations.complete, false);
    assert.deepEqual(result.categories.vacations.items, []);
    assertMinimalEvents(result);
  }
});
