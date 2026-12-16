import { DEFAULT_CZECH_NAMEDAYS } from "./czech-namedays.js";

export const EMPLOYEE_EVENTS_TIME_ZONE = "Europe/Prague";
export const EMPLOYEE_ANNIVERSARY_YEARS = Object.freeze([5, 10, 15, 20]);

const pragueDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: EMPLOYEE_EVENTS_TIME_ZONE,
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});
const nameCollator = new Intl.Collator("cs-CZ", { sensitivity: "base", numeric: true });
const nonPersonCalendarLabels = new Set([
  "Nový rok", "Tři králové", "Svátek práce", "Den vítězství", "Jan Hus", "Boží hod vánoční"
].map(normalizeEventName));
const calendarNames = new Set(Object.values(DEFAULT_CZECH_NAMEDAYS)
  .flat().map(normalizeEventName).filter(name => name && !nonPersonCalendarLabels.has(name)));

function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function identity(value) {
  return cleanString(value).toLowerCase();
}

export function normalizeEventName(value) {
  return cleanString(value).normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("cs-CZ");
}

/** Date-only values must be real Gregorian dates; Date.parse normalizes some invalid days. */
export function parseIsoDate(value) {
  const iso = cleanString(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) return null;
  return { iso, year, month, day };
}

function requireDate(value) {
  const date = parseIsoDate(value);
  if (!date) throw new RangeError("employee_events_date_invalid");
  return date;
}

function pragueDateAt(milliseconds) {
  const parts = Object.fromEntries(pragueDateFormatter.formatToParts(new Date(milliseconds))
    .filter(part => ["year", "month", "day"].includes(part.type)).map(part => [part.type, part.value]));
  return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
}

/** Find the next civil-day boundary instead of adding 24 hours across DST. */
export function getPragueDateContext(now = new Date()) {
  const instant = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  const milliseconds = instant.getTime();
  if (!Number.isFinite(milliseconds)) throw new RangeError("employee_events_clock_invalid");
  const date = requireDate(pragueDateAt(milliseconds)).iso;
  let low = Math.floor(milliseconds / 1000);
  let high = low + 27 * 60 * 60;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (pragueDateAt(middle * 1000) === date) low = middle;
    else high = middle;
  }
  return {
    date,
    timeZone: EMPLOYEE_EVENTS_TIME_ZONE,
    generatedAt: instant.toISOString(),
    nextRolloverAt: new Date(high * 1000).toISOString()
  };
}

/** Login activity/hasLogin is deliberately irrelevant to employment activity. */
export function evaluateEmployeeActivity(employee, today) {
  const day = requireDate(today).iso;
  const provided = value => value !== undefined && value !== null && value !== "";
  const hasStart = provided(employee?.startDate) && !(typeof employee.startDate === "string" && !employee.startDate.trim());
  const hasDeparture = provided(employee?.departureDate) && !(typeof employee.departureDate === "string" && !employee.departureDate.trim());
  const start = hasStart ? parseIsoDate(employee.startDate) : null;
  const departure = hasDeparture ? parseIsoDate(employee.departureDate) : null;
  if ((hasStart && !start) || (hasDeparture && !departure) || (start && departure && departure.iso < start.iso)) {
    return { active: false, complete: false, reasons: ["employment_data_invalid"] };
  }
  const status = identity(employee?.employmentStatus);
  if (!["active", "inactive"].includes(status)) {
    return { active: false, complete: false, reasons: ["employment_status_unknown"] };
  }
  if (start && start.iso > day) return { active: false, complete: true, reasons: [] };
  if (status === "inactive") {
    return departure && departure.iso >= day
      ? { active: false, complete: false, reasons: ["employment_conflict"] }
      : { active: false, complete: true, reasons: [] };
  }
  if (departure && departure.iso < day) {
    return { active: false, complete: false, reasons: ["employment_conflict"] };
  }
  return { active: true, complete: true, reasons: [] };
}

function result() {
  return { items: [], complete: true, quality: {} };
}

function issue(output, reason) {
  output.complete = false;
  output.quality[reason] = (output.quality[reason] || 0) + 1;
}

function employeeSignature(employee) {
  return JSON.stringify([
    identity(employee?.id), identity(employee?.userId), cleanString(employee?.firstName), cleanString(employee?.lastName),
    identity(employee?.employmentStatus), cleanString(employee?.startDate), cleanString(employee?.departureDate)
  ]);
}

function uniqueEmployees(employees, output) {
  const grouped = new Map();
  for (const employee of employees || []) {
    const id = identity(employee?.id);
    if (!id) { issue(output, "employee_identity_missing"); continue; }
    const prior = grouped.get(id);
    if (!prior) grouped.set(id, { employee, signature: employeeSignature(employee), conflict: false });
    else if (prior.signature !== employeeSignature(employee)) prior.conflict = true;
  }
  const unique = [];
  for (const group of grouped.values()) {
    if (group.conflict) issue(output, "employee_identity_conflict");
    else unique.push(group.employee);
  }
  return unique;
}

function activeEmployees(employees, date, output) {
  return uniqueEmployees(employees, output).filter(employee => {
    const activity = evaluateEmployeeActivity(employee, date);
    activity.reasons.forEach(reason => issue(output, reason));
    return activity.active;
  });
}

function eventFor(kind, employee, date, output) {
  const firstName = cleanString(employee.firstName);
  const lastName = cleanString(employee.lastName);
  if (!firstName || !lastName) { issue(output, "missing_display_name"); return null; }
  const employeeId = cleanString(employee.id);
  return {
    id: `${kind}:${employeeId}:${date}`,
    employeeId,
    displayName: `${firstName} ${lastName}`
  };
}

function sorted(output) {
  output.items.sort((left, right) => nameCollator.compare(left.displayName, right.displayName)
    || left.employeeId.localeCompare(right.employeeId));
  return output;
}

/** Input must already be scoped by the caller; quality contains no names or raw dates. */
export function buildNamedayEvents(employees, today) {
  const date = requireDate(today).iso;
  const output = result();
  const names = new Set((DEFAULT_CZECH_NAMEDAYS[date.slice(5)] || [])
    .map(normalizeEventName).filter(name => !nonPersonCalendarLabels.has(name)));
  for (const employee of activeEmployees(employees, date, output)) {
    const name = normalizeEventName(employee.firstName);
    if (!name) { issue(output, "missing_first_name"); continue; }
    if (!calendarNames.has(name)) { issue(output, "unmatched_first_name"); continue; }
    if (!names.has(name)) continue;
    const event = eventFor("nameday", employee, date, output);
    if (event) output.items.push(event);
  }
  return sorted(output);
}

/** An operational view of a direct report is not permission to reveal tenure. */
export function buildAnniversaryEvents(employees, today) {
  const date = requireDate(today);
  const output = result();
  const permitted = (employees || []).filter(employee => employee?.canViewAnniversary === true);
  for (const employee of activeEmployees(permitted, date.iso, output)) {
    const start = parseIsoDate(employee.startDate);
    if (!start) { issue(output, "missing_start_date"); continue; }
    const years = date.year - start.year;
    if (start.month !== date.month || start.day !== date.day || !EMPLOYEE_ANNIVERSARY_YEARS.includes(years)) continue;
    const event = eventFor("anniversary", employee, date.iso, output);
    if (event) output.items.push({ ...event, years });
  }
  return sorted(output);
}

export function isApprovedVacation(request) {
  return ["vacation", "dovolena"].includes(normalizeEventName(request?.type))
    && ["approved", "schvaleno"].includes(normalizeEventName(request?.status));
}

function requestHalfDay(request) {
  const value = request?.halfDay;
  if ([true, 1, "1"].includes(value)) return true;
  if ([false, 0, "0", undefined, null, ""].includes(value)) return false;
  return null;
}

export function buildVacationEvents(employees, requests, today) {
  const date = requireDate(today).iso;
  const output = result();
  const byAccount = new Map();
  const conflictedAccounts = new Set();
  for (const employee of activeEmployees(employees, date, output)) {
    const userId = identity(employee.userId);
    if (!userId) continue; // Coverage of HR-only people is an explicit store-level source condition.
    if (byAccount.has(userId)) conflictedAccounts.add(userId);
    else byAccount.set(userId, employee);
  }
  for (const id of conflictedAccounts) { byAccount.delete(id); issue(output, "employee_identity_conflict"); }

  const byEmployee = new Map();
  for (const request of requests || []) {
    const employee = byAccount.get(identity(request?.employeeId));
    if (!employee || !isApprovedVacation(request)) continue;
    const from = parseIsoDate(request.dateFrom);
    const to = parseIsoDate(request.dateTo);
    if (!from || !to || from.iso > to.iso) { issue(output, "vacation_data_invalid"); continue; }
    if (from.iso > date || to.iso < date) continue;
    const event = eventFor("vacation", employee, date, output);
    if (!event) continue;
    let halfDay = requestHalfDay(request);
    const unit = identity(request.unit) || "days";
    if (unit !== "days" || (halfDay && from.iso !== to.iso)) halfDay = null;
    const key = identity(employee.id);
    let group = byEmployee.get(key);
    if (!group) {
      group = { event, requests: new Map() };
      byEmployee.set(key, group);
    }
    const requestId = identity(request.id);
    if (!requestId) { issue(output, "vacation_identity_missing"); halfDay = null; }
    const signature = JSON.stringify([from.iso, to.iso, halfDay]);
    const dedupeKey = requestId || signature;
    const prior = group.requests.get(dedupeKey);
    if (prior && prior.signature !== signature) group.requests.set(dedupeKey, { signature, halfDay: null });
    else if (!prior) group.requests.set(dedupeKey, { signature, halfDay });
  }
  for (const { event, requests: grouped } of byEmployee.values()) {
    const durations = [...grouped.values()].map(item => item.halfDay);
    // Two half-day requests have no time-of-day data proving they cover the same or different halves.
    const halfDay = durations.length === 1 ? durations[0] : durations.every(item => item === false) ? false : null;
    if (halfDay === null) issue(output, "vacation_duration_unclear");
    output.items.push({ ...event, halfDay });
  }
  return sorted(output);
}
