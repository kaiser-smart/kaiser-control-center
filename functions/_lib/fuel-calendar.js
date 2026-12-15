export const FUEL_TIME_ZONE = "Europe/Prague";
const dayFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: FUEL_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const partsFormatter = new Intl.DateTimeFormat("en-GB", { timeZone: FUEL_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export function fuelLocalDay(value) {
  if (value == null || value === "") return "";
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const parts = Object.fromEntries(dayFormatter.formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function fuelShiftDay(day, days) {
  const date = new Date(`${day}T12:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) throw new RangeError("Neplatný kalendářní den.");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function fuelDayStartUtc(day) {
  fuelShiftDay(day, 0);
  const [year, month, date] = day.split("-").map(Number);
  if (year < 1900) throw new RangeError("Kalendář podporuje provozní údaje od roku 1900.");
  const target = Date.UTC(year, month - 1, date);
  let instant = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = Object.fromEntries(partsFormatter.formatToParts(new Date(instant)).map(part => [part.type, Number(part.value)]));
    const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const next = instant + target - localAsUtc;
    if (next === instant) return new Date(instant).toISOString();
    instant = next;
  }
  throw new RangeError("Hranici českého dne se nepodařilo určit.");
}

export function fuelPeriodRange(period = "30d", now = new Date()) {
  if (!["today", "7d", "30d", "12m", "all"].includes(period)) throw new RangeError("Neplatné období statistik PHM.");
  const to = fuelLocalDay(now);
  if (!to) throw new RangeError("Neplatný čas přehledu.");
  const days = period === "today" ? 0 : period === "7d" ? 6 : period === "12m" ? 364 : 29;
  const from = period === "all" ? "" : fuelShiftDay(to, -days);
  return { from, to, startUtc: from ? fuelDayStartUtc(from) : "", endUtc: fuelDayStartUtc(fuelShiftDay(to, 1)), timeZone: FUEL_TIME_ZONE };
}
