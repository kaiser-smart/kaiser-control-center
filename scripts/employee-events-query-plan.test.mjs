import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  listEmployeeEvents,
  EMPLOYEE_EVENTS_APPROVED_SQL,
  EMPLOYEE_EVENTS_VALID_DATES_SQL
} from "../functions/_lib/employee-events-store.js";

const migration = path => readFileSync(new URL(`../migrations/modular/core/${path}`, import.meta.url), "utf8");
const eventIndexes = migration("0012_employee_events_indexes.sql");
const baseSchema = migration("0003_remaining_core_schema.sql");
const cardSchema = baseSchema.match(/CREATE TABLE IF NOT EXISTS (?:employee_cards|employee_hr_profiles)\s*\([\s\S]*?\);/g).join("\n");
const cardIndexes = baseSchema.match(/CREATE INDEX IF NOT EXISTS idx_employee_cards_[\s\S]*?;/g).join("\n");
const NOW = new Date("2026-12-15T10:00:00.000Z");
const TODAY = "2026-12-15";
const number = value => String(value).padStart(6, "0");
const aliases = [
  ["vacation", "approved"], [" dovolená ", " schváleno "], ["DOVOLENÁ", "SCHVÁLENO"],
  ["dovolena", "schvaleno"], ["DOVOLENA\u0301", "SCHVA\u0301LENO"]
];

class QueryPlanD1 {
  constructor() { this.sqlite = new DatabaseSync(":memory:"); this.queries = []; }
  prepare(sql) {
    assert.match(sql.trim(), /^(?:SELECT|WITH)\b/i, "the actual endpoint must only read");
    let values = [];
    const database = this;
    return {
      bind(...bindings) { values = bindings; assert.ok(values.length <= 100); return this; },
      async all() {
        const start = performance.now();
        const results = database.sqlite.prepare(sql).all(...values);
        database.queries.push({ sql, values: [...values], elapsed: performance.now() - start });
        return { success: true, results };
      }
    };
  }
}

function fixture(t) {
  const db = new QueryPlanD1();
  t.after(() => db.sqlite.close());
  db.sqlite.exec(cardSchema + "\n" + cardIndexes);
  db.sqlite.exec(migration("0002_absence_core.sql"));
  const users = [];
  const people = 6000;
  const insertCard = db.sqlite.prepare(`INSERT INTO employee_cards
    (id,user_id,first_name,last_name,manager_id,employment_status,start_date,is_hr_only,source_system,created_at,updated_at)
    VALUES (?,?,?,?,?,'active','2016-12-15',?,?,?,?)`);
  const insertAbsence = db.sqlite.prepare(`INSERT INTO absence_requests
    (id,employee_id,employee_name,type,status,date_from,date_to,half_day,unit,created_at,updated_at)
    VALUES (?,?,'Synthetic fixture',?,?,?,?,0,'days',?,?)`);
  const leave = (id, userId, type, status, from, to) => insertAbsence.run(id, userId, type, status, from, to, TODAY, TODAY);
  db.sqlite.exec("BEGIN");
  for (let i = 0; i < people; i++) {
    const id = `account-${number(i)}`;
    const managerId = i % 200 === 7 ? "account-000001" : "other-manager";
    const role = i === 0 ? "admin" : i === 1 ? "dispecer" : "pracovnik";
    users.push({ id, role, name: `Radan Fixture ${number(i)}`, managerId, active: true, status: "active", permissions: [] });
    insertCard.run(`card-${number(i)}`, id, "Radan", `Fixture ${number(i)}`, managerId, 0, null, TODAY, TODAY);
    // 120,000 approved historical rows, all outside today's overlap. The new
    // date index must skip that history without relying on a wall-clock limit.
    for (let year = 2000; year < 2020; year++) {
      const [type, status] = aliases[(i + year) % aliases.length];
      leave(`history-${number(i)}-${year}`, id, type, status, `${year}-12-15`, `${year}-12-18`);
    }
    if (i % 30 === 0 || i === people - 1) {
      const [type, status] = aliases[Math.floor(i / 30) % aliases.length];
      leave(`current-${number(i)}`, ` ${id.toUpperCase()} `, type, status, TODAY, TODAY);
    }
    if (i % 50 === 0) {
      const [type, status] = aliases[Math.floor(i / 50) % aliases.length];
      leave(`invalid-${number(i)}`, id, type, status, "2000-02-31", "2000-03-10");
    }
  }
  // All non-canonical aliases also have a valid overlapping request on page 1.
  for (let i = 0; i < aliases.length; i++) {
    leave(`alias-${i}`, `account-${number(i)}`, ...aliases[i], TODAY, TODAY);
  }
  leave("future", "account-000000", "vacation", "approved", "2030-01-01", "2030-01-31");
  leave("pending-invalid", "account-000000", "vacation", "pending", "", "");
  leave("doctor-invalid", "account-000000", "doctor", "approved", "", "");
  for (let i = 0; i < 3; i++) {
    insertCard.run(`hr-${number(i)}`, `excel-${number(i)}`, "Radan", `Personnel ${i}`, "account-000001", 1, "employee-excel", TODAY, TODAY);
  }
  db.sqlite.exec("COMMIT");
  const employeeScopeRows = db.sqlite.prepare("SELECT id,user_id,manager_id FROM employee_cards ORDER BY id").all();
  const env = { DB_CORE: db, AUTH_SESSION_SECRET: "query-plan-synthetic-secret" };
  const list = async user => {
    db.queries = [];
    const result = await listEmployeeEvents(env, {
      user: { ...user, accessScopeVersion: "synthetic-large-directory-v1" }, users, employeeScopeRows
    }, { now: NOW });
    assert.equal(db.queries.length, 2, "one employee and one approved-vacation SELECT per populated page");
    assert.notEqual(result.categories.vacations.status, "unavailable");
    return { result, queries: [...db.queries] };
  };
  return { db, users, list };
}

const plan = (db, query) => db.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.values).map(row => row.detail);
const queryTimes = result => result.queries.map(query => Number(query.elapsed.toFixed(2)));

test("DB_CORE event indexes preserve results and bound actual query plans on 120k+ synthetic history", async t => {
  const f = fixture(t);
  const actors = { company: f.users[0], team: f.users[1], self: f.users.at(-1) };
  const before = {};
  for (const [scope, actor] of Object.entries(actors)) before[scope] = await f.list(actor);
  const historicalCount = f.db.sqlite.prepare("SELECT count(*) AS count FROM absence_requests WHERE id LIKE 'history-%'").get().count;
  assert.equal(historicalCount, 120000);

  const unindexedVacations = plan(f.db, before.company.queries[1]);
  assert.ok(unindexedVacations.some(row => /SCAN absence_requests/.test(row)), "baseline should demonstrate the unindexed historical scan");
  f.db.sqlite.exec(eventIndexes);
  // Reapplying local DDL checks migration idempotency; nothing runs remotely.
  f.db.sqlite.exec(eventIndexes);
  const after = {};
  for (const [scope, actor] of Object.entries(actors)) {
    after[scope] = await f.list(actor);
    assert.deepEqual(after[scope].result, before[scope].result, `${scope}: indexes must not change authorization or events`);
    const vacationPlan = plan(f.db, after[scope].queries[1]);
    assert.ok(vacationPlan.some(row => /SEARCH absence_requests USING INDEX idx_absence_requests_events_approved_dates.*<expr>=\?.*date_to>\?/.test(row)), vacationPlan.join("\n"));
    assert.ok(vacationPlan.some(row => /SEARCH absence_requests USING INDEX idx_absence_requests_events_invalid_dates.*<expr>=\?/.test(row)), vacationPlan.join("\n"));
    assert.ok(!vacationPlan.some(row => /SCAN absence_requests\b/.test(row)), vacationPlan.join("\n"));
    assert.equal(after[scope].queries[1].values.length, 2, "JSON scope keeps bindings independent of employee count");
    t.diagnostic(`${scope} SQL ms [employees, vacations], before ${JSON.stringify(queryTimes(before[scope]))}, indexed ${JSON.stringify(queryTimes(after[scope]))}; timings are local observations, not a D1 latency guarantee`);
  }
  const companyPlan = plan(f.db, after.company.queries[0]);
  assert.ok(companyPlan.some(row => /SEARCH ec USING INDEX sqlite_autoindex_employee_cards_1 \(id>\?\)/.test(row)), companyPlan.join("\n"));
  for (const scope of ["team", "self"]) {
    const employeePlan = plan(f.db, after[scope].queries[0]);
    assert.ok(employeePlan.some(row => /SEARCH ec USING INDEX idx_employee_cards_events_identity.*<expr>=\?.*id>\?/.test(row)), employeePlan.join("\n"));
    assert.ok(employeePlan.some(row => /SEARCH ec USING INDEX idx_employee_cards_events_manager.*<expr>=\?.*id>\?/.test(row)), employeePlan.join("\n"));
  }
  assert.equal(after.company.result.categories.vacations.quality.invalid_absence_date, 4, "only the current authorized employee page contributes diagnostics");
  for (let i = 0; i < aliases.length; i++) {
    assert.ok(after.company.result.categories.vacations.items.some(item => item.employeeId === `card-${number(i)}`), `alias ${i} remains indexed and visible`);
  }
  assert.deepEqual(after.self.result.categories.vacations.items.map(item => item.employeeId), ["card-005999"]);
});

test("invalid-interval partial index includes every malformed scoped approved request and excludes unrelated types", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  // Legacy schemas may allow NULL dates even though current core/0002 forbids
  // them. This isolated fixture verifies that the diagnostic index covers both.
  db.exec(`CREATE TABLE employee_cards(id TEXT, user_id TEXT, manager_id TEXT);
    CREATE TABLE absence_requests(id TEXT, employee_id TEXT, type TEXT, status TEXT, date_from TEXT, date_to TEXT);`);
  const insert = db.prepare("INSERT INTO absence_requests VALUES (?, 'account', ?, ?, ?, ?)");
  const invalid = [[null, TODAY], [TODAY, null], ["", ""], ["2000-02-31", "2000-03-10"],
    ["2027-01-02", "2027-01-01"], ["0000-01-01", TODAY], [TODAY, "10000-01-01"], ["broken", "broken"],
    ["now", TODAY], ["NOW", TODAY], [TODAY, "now"], [TODAY, "NOW"], ["today", "today"],
    ["2026-2-01", "2026-2-01"], ["2451545.0", "2451545.0"]];
  const insertInvalid = prefix => invalid.map((dates, i) => {
    const id = `${prefix}-${number(i)}`;
    insert.run(id, ...aliases[i % aliases.length], ...dates);
    return id;
  });
  // Migration must accept malformed existing history, including SQLite's
  // non-deterministic "now" date token. It must remain safe for later writes.
  const expected = insertInvalid("before-index");
  insert.run("good-historical", "vacation", "approved", "2000-02-29", "2000-03-01");
  insert.run("good-today", "vacation", "approved", TODAY, TODAY);
  insert.run("pending-bad", "vacation", "pending", "", "");
  insert.run("doctor-bad", "doctor", "approved", "", "");
  db.exec(eventIndexes);
  db.exec(eventIndexes);
  expected.push(...insertInvalid("after-index"));
  const query = { sql: `SELECT id FROM absence_requests WHERE ${EMPLOYEE_EVENTS_APPROVED_SQL}
    AND NOT coalesce((${EMPLOYEE_EVENTS_VALID_DATES_SQL}), 0)
    AND lower(trim(employee_id)) IN (SELECT value FROM json_each(?1)) ORDER BY id`, values: ['["account"]'] };
  const queryPlan = plan({ sqlite: db }, query);
  assert.ok(queryPlan.some(row => /SEARCH absence_requests USING INDEX idx_absence_requests_events_invalid_dates/.test(row)), queryPlan.join("\n"));
  assert.deepEqual(db.prepare(query.sql).all(...query.values).map(row => row.id), expected.sort());
});
