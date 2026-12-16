import { getCoreDatabase } from "./databases.js";
import { hasPermission, isSupervisorRole } from "../../src/permissions.js";
import { canViewAllEmployees, canViewEmployee, canViewEmployeePrivateDetails, EMPLOYEE_EXCEL_SOURCE } from "./employees-store.js";
import { getPragueDateContext, evaluateEmployeeActivity, buildNamedayEvents, buildAnniversaryEvents, buildVacationEvents } from "./employee-events.js";

export const EMPLOYEE_EVENTS_PAGE_SIZE = 200;
const clean = value => String(value ?? "").trim();
const key = value => clean(value).toLowerCase();
const lookupSql = "lower(trim(coalesce(nullif(trim(ec.user_id), ''), ec.id)))";
// The stored aliases use only this Czech accent; match decomposed and upper-case
// forms too. This is intentionally a finite approved-type/status rule.
const normalizedSql = column => `lower(replace(replace(replace(trim(${column}), char(769), ''), 'Á', 'a'), 'á', 'a'))`;
export const EMPLOYEE_EVENTS_APPROVED_SQL = `${normalizedSql("type")} IN ('vacation', 'dovolena') AND ${normalizedSql("status")} IN ('approved', 'schvaleno')`;
// CASE is deliberately lazy: a malformed stored token such as "now" must not
// reach date() in the matching partial index, where it is non-deterministic.
export const EMPLOYEE_EVENTS_VALID_DATES_SQL = `CASE
  WHEN date_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date_to GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date_from >= '0001-01-01' AND date_from <= '9999-12-31'
    AND date_to >= '0001-01-01' AND date_to <= '9999-12-31'
  THEN date(date_from, '+0 days') = date_from
    AND date(date_to, '+0 days') = date_to AND date_from <= date_to
  ELSE 0 END`;

export class EmployeeEventsError extends Error {
  constructor(message, status = 503, code = "employee_events_unavailable") { super(message); this.status = status; this.code = code; }
}

async function rows(db, sql, bindings) {
  const result = await db.prepare(sql).bind(...bindings).all();
  if (result.success === false || !Array.isArray(result.results)) throw new EmployeeEventsError("Přehled zaměstnanců není dostupný.");
  return result.results;
}

function encode(value) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function decode(value) {
  const base = value.replaceAll("-", "+").replaceAll("_", "/");
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(base + "=".repeat((4 - base.length % 4) % 4)), c => c.charCodeAt(0)));
}
async function cursorKey(env) {
  if (!env.AUTH_SESSION_SECRET) throw new EmployeeEventsError("Stránkování přehledu není dostupné.");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(env.AUTH_SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function makeCursor(env, payload) {
  const body = encode(payload);
  const signature = await crypto.subtle.sign("HMAC", await cursorKey(env), new TextEncoder().encode(`employee-events-v1:${body}`));
  return `${body}.${Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}
async function readCursor(env, value, user, date) {
  if (!value) return "";
  if (typeof value !== "string" || value.length > 2048) throw new EmployeeEventsError("Neplatné pokračování přehledu.", 400, "invalid_cursor");
  const [body, signature, extra] = value.split(".");
  if (extra !== undefined || !body || !/^[0-9a-f]{64}$/.test(signature || "")) throw new EmployeeEventsError("Neplatné pokračování přehledu.", 400, "invalid_cursor");
  let payload;
  try {
    const bytes = Uint8Array.from(signature.match(/../g), hex => parseInt(hex, 16));
    if (!await crypto.subtle.verify("HMAC", await cursorKey(env), bytes, new TextEncoder().encode(`employee-events-v1:${body}`))) throw new Error("signature");
    payload = JSON.parse(decode(body));
  } catch { throw new EmployeeEventsError("Neplatné pokračování přehledu.", 400, "invalid_cursor"); }
  if (payload.v !== 1 || typeof payload.after !== "string" || !payload.after || payload.after.length > 200) throw new EmployeeEventsError("Neplatné pokračování přehledu.", 400, "invalid_cursor");
  if (payload.date !== date || payload.scope !== user.accessScopeVersion || payload.viewer !== key(user.id)) throw new EmployeeEventsError("Den nebo oprávnění se změnily. Obnovte přehled.", 409, "cursor_scope_changed");
  return payload.after;
}

function category(result, scope, hasMore, nextCursor, extraQuality = {}, showQuality = false) {
  const quality = { ...result.quality };
  for (const [reason, count] of Object.entries(extraQuality)) if (count > 0) quality[reason] = (quality[reason] || 0) + count;
  const dataComplete = result.complete && !Object.values(quality).some(count => count > 0);
  const complete = dataComplete && !hasMore;
  return {
    status: complete ? "ready" : "partial", scope, count: result.items.length,
    complete, dataComplete, hasMore, nextCursor, items: result.items,
    ...(!dataComplete ? { notice: "Část událostí nelze z dostupných údajů spolehlivě určit." } : {}),
    ...(showQuality && Object.keys(quality).length ? { quality } : {})
  };
}

/** Read-only projection. All directory/scope data comes from the same strict auth request. */
export async function listEmployeeEvents(env, context, options = {}) {
  const { user, users, employeeScopeRows } = context || {};
  if (!user?.id || !hasPermission(user, "absence", "view")) throw new EmployeeEventsError("Nemáte oprávnění.", 403, "forbidden");
  if (!Array.isArray(users) || !Array.isArray(employeeScopeRows)) throw new EmployeeEventsError("Ověření rozsahu není dostupné.");
  const time = getPragueDateContext(options.now || new Date());
  const after = await readCursor(env, options.cursor || "", user, time.date);
  const db = getCoreDatabase(env);
  const all = canViewAllEmployees(user), supervisor = isSupervisorRole(user);
  const directory = new Map(), duplicateUsers = new Set();
  for (const account of users) {
    const id = key(account.id); if (!id) continue;
    if (directory.has(id)) duplicateUsers.add(id);
    else directory.set(id, account);
  }
  const allowedIds = [...directory.values()].filter(account => all || key(account.id) === key(user.id) || (supervisor && key(account.managerId) === key(user.id))).map(account => key(account.id));
  const cardCounts = new Map();
  for (const row of employeeScopeRows) { const id = key(clean(row.user_id) || row.id); cardCounts.set(id, (cardCounts.get(id) || 0) + 1); }
  const scope = all ? "company" : supervisor ? "directReportsAndSelf" : "self";
  const scopeSql = all ? "1 = 1" : `(${lookupSql} IN (SELECT value FROM json_each(?2)) OR (?3 = 1 AND ${lookupSql} NOT IN (SELECT value FROM json_each(?4)) AND lower(trim(ec.manager_id)) = ?5))`;
  const bindings = all ? [after] : [after, JSON.stringify(allowedIds), supervisor ? 1 : 0, JSON.stringify([...directory.keys()]), key(user.id)];
  let candidates;
  try {
    candidates = await rows(db, `SELECT ec.id, ec.user_id, ec.first_name, ec.last_name,
      ec.employment_status, ec.start_date, ec.manager_id, ec.is_hr_only, ec.source_system, hp.departure_date
      FROM employee_cards ec LEFT JOIN employee_hr_profiles hp ON hp.employee_id = ec.id
      WHERE ec.id > ?1 AND ${scopeSql} ORDER BY ec.id ASC LIMIT ${EMPLOYEE_EVENTS_PAGE_SIZE + 1}`, bindings);
  } catch { throw new EmployeeEventsError("Zaměstnanecké údaje se nepodařilo načíst."); }
  const hasMore = candidates.length > EMPLOYEE_EVENTS_PAGE_SIZE;
  const page = candidates.slice(0, EMPLOYEE_EVENTS_PAGE_SIZE);
  const nextCursor = hasMore ? await makeCursor(env, { v: 1, date: time.date, scope: user.accessScopeVersion, viewer: key(user.id), after: page.at(-1).id }) : null;
  const employees = [];
  let ambiguous = 0;
  for (const row of page) {
    const lookup = key(clean(row.user_id) || row.id), account = directory.get(lookup);
    // A missing login account is not proof of an imported personnel-only card.
    // Orphaned legacy identities must not regain access through a stale manager.
    const hrOnly = Boolean(Number(row.is_hr_only || 0)) || clean(row.source_system) === EMPLOYEE_EXCEL_SOURCE;
    if (!account && !hrOnly) { ambiguous++; continue; }
    const employee = { id: row.id, userId: account?.id || clean(row.user_id) || row.id,
      firstName: clean(row.first_name), lastName: clean(row.last_name), employmentStatus: clean(row.employment_status),
      startDate: clean(row.start_date), departureDate: clean(row.departure_date),
      managerId: account ? clean(account.managerId) : clean(row.manager_id), hasLogin: Boolean(account) };
    if (!canViewEmployee(user, employee)) continue;
    if ((cardCounts.get(lookup) || 0) > 1 || duplicateUsers.has(lookup)) { ambiguous++; continue; }
    employee.canViewAnniversary = canViewEmployeePrivateDetails(user, employee);
    employees.push(employee);
  }
  // Missing cards are not silently replaced by accounts. Report only the scope
  // the current viewer may see; no identity list is serialized to the browser.
  const missingCards = allowedIds.filter(id => !cardCounts.has(id)).length;
  const baseQuality = { identity_ambiguous: ambiguous, employee_card_missing: missingCards };
  const permittedPeople = hasPermission(user, "employees", "view");
  const namedays = permittedPeople ? category(buildNamedayEvents(employees, time.date), scope, hasMore, nextCursor, baseQuality, all) : { status: "forbidden" };
  const anniversaryScope = all ? "company" : "self";
  const ownCardsMissing = !cardCounts.has(key(user.id)) ? 1 : 0;
  const anniversaryQuality = all ? baseQuality : { employee_card_missing: ownCardsMissing, identity_ambiguous: employees.some(e => e.canViewAnniversary) ? 0 : (cardCounts.get(key(user.id)) || 0) > 1 ? 1 : 0 };
  const anniversaries = permittedPeople ? category(buildAnniversaryEvents(employees, time.date), anniversaryScope, hasMore, nextCursor, anniversaryQuality, all) : { status: "forbidden" };
  let vacations;
  const eligible = employees.filter(employee => evaluateEmployeeActivity(employee, time.date).active);
  const absenceIds = eligible.filter(employee => employee.hasLogin).map(employee => key(employee.userId));
  const noAbsenceSource = eligible.filter(employee => !employee.hasLogin).length;
  try {
    let grouped = [];
    if (absenceIds.length) {
      const valid = "valid_interval = 1";
      // Aggregate before returning rows: overlapping requests cannot exhaust a
      // row limit and hide a different employee. The result is <= one page.
      // Invalid intervals use a separate partial index. An unknown day cannot
      // prove that this employee has no approved vacation today.
      grouped = await rows(db, `WITH candidate_requests AS (
        SELECT id, employee_id, date_from, date_to, half_day, unit, 1 AS valid_interval
        FROM absence_requests WHERE ${EMPLOYEE_EVENTS_APPROVED_SQL}
          AND ${EMPLOYEE_EVENTS_VALID_DATES_SQL}
          AND date_to >= ?1 AND date_from <= ?1
          AND lower(trim(employee_id)) IN (SELECT value FROM json_each(?2))
        UNION ALL
        SELECT id, employee_id, date_from, date_to, half_day, unit, 0 AS valid_interval
        FROM absence_requests WHERE ${EMPLOYEE_EVENTS_APPROVED_SQL}
          AND NOT coalesce((${EMPLOYEE_EVENTS_VALID_DATES_SQL}), 0)
          AND lower(trim(employee_id)) IN (SELECT value FROM json_each(?2))
      ) SELECT lower(trim(employee_id)) AS employee_key,
        min(CASE WHEN ${valid} THEN id END) AS id,
        min(CASE WHEN ${valid} THEN date_from END) AS date_from,
        max(CASE WHEN ${valid} THEN date_to END) AS date_to,
        min(CASE WHEN ${valid} THEN half_day END) AS min_half,
        max(CASE WHEN ${valid} THEN half_day END) AS max_half,
        sum(CASE WHEN ${valid} THEN 1 ELSE 0 END) AS request_count,
        sum(CASE WHEN ${valid} AND (half_day IS NULL OR half_day IN (0, 1, '0', '1', '')) THEN 0 WHEN ${valid} THEN 1 ELSE 0 END) AS invalid_half_count,
        min(CASE WHEN ${valid} THEN unit END) AS min_unit,
        max(CASE WHEN ${valid} THEN unit END) AS max_unit,
        sum(CASE WHEN ${valid} THEN 0 ELSE 1 END) AS invalid_count
        FROM candidate_requests
        GROUP BY lower(trim(employee_id))`, [time.date, JSON.stringify(absenceIds)]);
    }
    const requestItems = grouped.filter(row => row.id).map(row => ({ id: row.id, employeeId: row.employee_key,
      type: "vacation", status: "approved", dateFrom: row.date_from, dateTo: row.date_to,
      halfDay: row.max_half, unit: row.min_unit === row.max_unit ? row.min_unit : "unclear" }));
    const result = buildVacationEvents(employees, requestItems, time.date);
    const unclear = new Set(grouped.filter(row => row.min_half !== row.max_half || row.min_unit !== row.max_unit
      || Number(row.invalid_half_count) > 0 || (Number(row.request_count) > 1 && Number(row.max_half) === 1)).map(row => row.employee_key));
    for (const employee of employees) if (unclear.has(key(employee.userId))) {
      const item = result.items.find(item => item.employeeId === employee.id);
      if (item && item.halfDay !== null) { item.halfDay = null; result.complete = false; result.quality.vacation_duration_unclear = (result.quality.vacation_duration_unclear || 0) + 1; }
    }
    vacations = category(result, scope, hasMore, nextCursor, { ...baseQuality, absence_source_missing: noAbsenceSource, invalid_absence_date: grouped.reduce((sum, row) => sum + Number(row.invalid_count || 0), 0) }, all);
  } catch {
    vacations = { status: "unavailable", scope, count: null, complete: false, dataComplete: false, hasMore, nextCursor, items: [], notice: "Dovolené se nepodařilo načíst. Zkuste to znovu." };
  }
  return { ...time, refreshAfterSeconds: 300, accessScopeVersion: user.accessScopeVersion,
    hasMore, nextCursor, categories: { namedays, vacations, anniversaries } };
}
