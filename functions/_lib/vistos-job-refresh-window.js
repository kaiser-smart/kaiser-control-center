const HOUR=3600000;
export const JOB_REFRESH_INTERVAL_MS=15*60000;
// Source Modified has no verified timezone. A full-day margin on both sides
// avoids interpreting it as UTC or guessing Europe/Prague, including DST changes.
const CLOCK_MARGIN=24*HOUR,OVERLAP=48*HOUR,MAX_WINDOW=90*24*HOUR;
const wall=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'Z'))&&new Date(value+'Z').toISOString().slice(0,19)===value;
const stamp=ms=>new Date(ms).toISOString().slice(0,19);
export function recentJobsRefreshEnabled(rules={}) {
  return rules.recentRefreshVerified===true&&rules.priorityFilterVerified===true&&rules.detailOnImport===true&&rules.detailVerified===true;
}
export function recentJobsRefreshDue(checkpoint,now) {
  return !checkpoint||checkpoint.status!=='compared'||!checkpoint.last_success_at||Date.parse(checkpoint.last_success_at)<=Date.parse(now)-JOB_REFRESH_INTERVAL_MS;
}
export function recentJobsRefreshWindow(rules,checkpoint,now) {
  const baseline=rules.recentRefreshFrom||rules.priorityWindow?.from;
  const confirmed=checkpoint.confirmed_through;
  if(!wall(baseline)||(confirmed&&!wall(confirmed))||!Number.isFinite(Date.parse(now)))throw Object.assign(Error('vistos_recent_refresh_window_invalid'),{code:'vistos_recent_refresh_window_invalid'});
  const from=Math.max(Date.parse(baseline+'Z'),confirmed?Date.parse(confirmed+'Z')-OVERLAP:-Infinity);
  const to=Math.min(Date.parse(now)+CLOCK_MARGIN,from+MAX_WINDOW);
  if(to<=from||to-CLOCK_MARGIN<=(confirmed?Date.parse(confirmed+'Z'):-Infinity))throw Object.assign(Error('vistos_recent_refresh_clock_reversed'),{code:'vistos_recent_refresh_clock_reversed'});
  return {from:stamp(from),to:stamp(to)};
}
export function recentJobsConfirmedThrough(windowTo) {
  if(!wall(windowTo))throw Object.assign(Error('vistos_recent_refresh_window_invalid'),{code:'vistos_recent_refresh_window_invalid'});
  return stamp(Date.parse(windowTo+'Z')-CLOCK_MARGIN);
}
