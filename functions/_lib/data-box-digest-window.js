export const DATA_BOX_DIGEST_TIME_ZONE = "Europe/Prague";
const DAY_MS = 86_400_000;
const formatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: DATA_BOX_DIGEST_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
});

function date(value) {
  const result = value === undefined ? new Date() : new Date(value);
  if (!Number.isFinite(result.getTime())) throw new TypeError("Neplatný čas denního přehledu.");
  return result;
}

function localParts(value) {
  const result = {};
  for (const part of formatter.formatToParts(date(value))) {
    if (part.type !== "literal") result[part.type] = Number(part.value);
  }
  return result;
}

function calendarDate(parts, shift = 0) {
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day) + shift * DAY_MS);
}

function key(value) {
  return value.toISOString().slice(0, 10);
}

// Convert a Prague wall-clock instant, using its own offset rather than today's
// offset. Midnight on a DST weekend and Monday 09:00 can have different offsets.
function zonedInstant(calendar, hour = 0) {
  const target = Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth(), calendar.getUTCDate(), hour);
  let candidate = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = localParts(candidate);
    const observed = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const correction = target - observed;
    candidate += correction;
    if (correction === 0) return new Date(candidate).toISOString();
  }
  throw new TypeError("Český kalendářní čas se nepodařilo převést.");
}

export function dataBoxDigestWindow(value) {
  const parts = localParts(value);
  const calendar = calendarDate(parts);
  const weekday = calendar.getUTCDay();
  const days = weekday === 1 ? 3 : 1;
  const start = calendarDate(parts, -days);
  return {
    timeZone: DATA_BOX_DIGEST_TIME_ZONE,
    runDate: key(calendar),
    weekday,
    due: weekday >= 1 && weekday <= 5 && parts.hour === 9,
    scheduledAt: zonedInstant(calendar, 9),
    startDate: key(start),
    endDate: key(calendarDate(parts, -1)),
    periodStart: zonedInstant(start),
    periodEnd: zonedInstant(calendar),
    days
  };
}

export function nextDataBoxDigestRun(value) {
  const current = date(value);
  const parts = localParts(current);
  for (let shift = 0; shift <= 7; shift += 1) {
    const calendar = calendarDate(parts, shift);
    const weekday = calendar.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const scheduledAt = zonedInstant(calendar, 9);
    if (Date.parse(scheduledAt) > current.getTime()) return scheduledAt;
  }
  throw new TypeError("Další běh denního přehledu není dostupný.");
}

export function dataBoxDigestDateLabel(dateKey, options = {}) {
  // Noon keeps a date-only value safely within the intended local calendar day.
  return new Intl.DateTimeFormat("cs-CZ", {
    timeZone: DATA_BOX_DIGEST_TIME_ZONE, day: "numeric", month: "long", year: "numeric", ...options
  }).format(new Date(`${dateKey}T12:00:00Z`));
}

export function dataBoxDigestPeriodLabel(window) {
  return window.days === 3
    ? `${dataBoxDigestDateLabel(window.startDate)} – ${dataBoxDigestDateLabel(window.endDate)}`
    : dataBoxDigestDateLabel(window.startDate, { weekday: "long" });
}
