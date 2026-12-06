// Calendar scheduling is independent of the portal's unverified transaction timezone.
export const CCS_TIMEZONE = 'Europe/Prague';
export const CCS_CRON = '0 6,7 5 * *';
export const CCS_RECOVERY_CRON = '*/15 * * * *';
export const CCS_MONTHLY_SCHEDULE = { frequency: 'monthly', dayOfMonth: 5, hour: 8, localTime: '08:00', timezone: CCS_TIMEZONE, recoveryMinutes: 15 };

const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: CCS_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
const failure = () => Object.assign(new Error('ccs_invalid_period'), { code: 'ccs_invalid_period' });
const parts = now => {
  if (!Number.isFinite(now)) throw failure();
  return Object.fromEntries(formatter.formatToParts(new Date(now)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
};
const date = (year, month, day) => new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
function dueAt(year, month) {
  const naive = Date.UTC(year, month - 1, 5, 8);
  for (const offset of [60, 120]) {
    const instant = naive - offset * 60000, local = parts(instant);
    if (local.year === year && local.month === month && local.day === 5 && local.hour === 8 && local.minute === 0) return instant;
  }
  throw failure();
}
function validDate(value) {
  return typeof value === 'string' && /^(20\d\d|2100)-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

export function ccsWindow(_state, now = Date.now(), input = {}) {
  const local = parts(now), currentStart = date(local.year, local.month, 1);
  const previous = new Date(Date.UTC(local.year, local.month - 2, 1));
  let from = date(previous.getUTCFullYear(), previous.getUTCMonth() + 1, 1);
  let to = date(local.year, local.month, 0);
  if (input.from !== undefined || input.to !== undefined) {
    if (!validDate(input.from) || !validDate(input.to) || input.from > input.to || input.to >= currentStart) throw failure();
    from = input.from; to = input.to;
  }
  const first = new Date(`${from}T00:00:00Z`);
  const month = from.endsWith('-01') && to === date(first.getUTCFullYear(), first.getUTCMonth() + 2, 0) ? from.slice(0, 7) : null;
  return { from, to, month, full: false };
}

export function ccsMonthlyDue(now = Date.now()) {
  const local = parts(now);
  return now >= dueAt(local.year, local.month);
}

export function nextCcsRun(now = Date.now()) {
  const local = parts(now), due = dueAt(local.year, local.month);
  if (now < due) return new Date(due).toISOString();
  const next = new Date(Date.UTC(local.year, local.month, 1));
  return new Date(dueAt(next.getUTCFullYear(), next.getUTCMonth() + 1)).toISOString();
}

export function ccsPeriodJobId(account, window) {
  return window.month ? `month:${account}:${window.month}` : `range:${account}:${window.from}:${window.to}`;
}

export function nextCcsUnrequestedMonth(completedPeriods, jobs, now = Date.now()) {
  const previous = ccsWindow(null, now), latestMonthIsDue = ccsMonthlyDue(now);
  // Before the fifth, older overdue months can recover immediately. The newly
  // closed month still waits for its own term and a new account starts no history.
  if (!latestMonthIsDue && !completedPeriods.length) return null;
  const target = latestMonthIsDue ? previous : ccsWindow(null, Date.parse(`${previous.from}T12:00:00Z`));
  const known = window => jobs.some(job => job.from_date === window.from && job.to_date === window.to);
  if (!completedPeriods.length) return known(target) ? null : target;
  const first = completedPeriods.map(period => period.from_date).sort()[0];
  if (!validDate(first)) throw failure();
  let cursor = first.slice(0, 7) + '-01';
  if (cursor < first) cursor = date(Number(cursor.slice(0, 4)), Number(cursor.slice(5, 7)) + 1, 1);
  // Only months at/after the first proven source period are eligible. No
  // invented account history and no full-history replay after downtime.
  for (let count = 0; cursor <= target.from && count < 1200; count++) {
    const year = Number(cursor.slice(0, 4)), month = Number(cursor.slice(5, 7));
    const window = { from: cursor, to: date(year, month + 1, 0), month: cursor.slice(0, 7), full: false };
    const complete = completedPeriods.some(period => period.from_date <= window.from && period.to_date >= window.to);
    if (!complete && !known(window)) return window;
    cursor = date(year, month + 1, 1);
  }
  return null;
}
