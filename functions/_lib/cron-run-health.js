// Read-only evidence model. A schedule or an old "running" row is not a lease.
// Lease evidence must be supplied by a trusted, run-scoped adapter; legacy audit
// tables currently provide none. This module never acquires, renews or repairs it.
// A trusted adapter must explicitly supply the reviewed per-resource heartbeat
// threshold. There is deliberately no production default or recovery permission.
const TERMINAL = new Set(["blocked", "completed", "dry_run", "error", "failed",
  "invalidated", "ok", "partial", "partial_error", "partial_failure", "processed",
  "requires_confirmation", "skipped", "success"]);
const FAILURES = new Set(["error", "failed"]);
const WARNINGS = new Set(["blocked", "invalidated", "partial", "partial_error",
  "partial_failure", "requires_confirmation"]);
const text = (value) => String(value ?? "").trim();
function time(value) {
  // Require an explicit UTC instant, not local or ambiguous timestamps.
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return NaN;
  const parsed = Date.parse(value);
  const normalized = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction = "") =>
    "." + fraction.padEnd(3, "0") + "Z");
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === normalized ? parsed : NaN;
}
function outcome(status) {
  return FAILURES.has(status) ? "ERROR" : WARNINGS.has(status) ? "WARNING" : "OK";
}
function completed(row, now) {
  const start = time(row?.started_at || row?.recorded_at);
  const end = time(row?.finished_at || row?.recorded_at);
  return TERMINAL.has(text(row?.status).toLowerCase())
    && Number.isFinite(start) && Number.isFinite(end)
    && start <= end && end <= now;
}
export function classifyCronRun(row, { observedAt, evidence = null, heartbeatMaxAgeMs } = {}) {
  const now = time(observedAt);
  let chronologyVerified = false;
  const reportedStatus = text(row?.status).toLowerCase();
  const unknown = (reason) => ({ classification: "unverified",
    healthStatus: chronologyVerified && (FAILURES.has(reportedStatus) || WARNINGS.has(reportedStatus))
      ? outcome(reportedStatus) : "NEOVĚŘENO",
    terminal: false, activityVerified: false, reason });
  if (!row || !Number.isFinite(now)) return unknown("Chybí záznam nebo ověřený čas databáze.");
  const start = time(row.started_at || row.recorded_at);
  if (!Number.isFinite(start) || start > now) return unknown("Čas zahájení chybí, je neplatný nebo leží v budoucnosti.");
  chronologyVerified = true;
  if (completed(row, now)) return { classification: "completed", terminal: true,
    healthStatus: outcome(text(row.status).toLowerCase()), activityVerified: false,
    reason: "Doložený ukončený výsledek; neprokazuje aktuální aktivitu plánovače." };
  if (text(row.finished_at)) return unknown("Stav a čas ukončení si odporují nebo nejsou ověřitelné.");

  if (FAILURES.has(reportedStatus) || WARNINGS.has(reportedStatus)) {
    return unknown("Běh hlásí neúspěch nebo omezení; ukončení není doložené.");
  }
  const counterpart = row.counterpart;
  if (text(row.dedupe_key) && text(row.resource_key)
      && text(counterpart?.dedupe_key) === text(row.dedupe_key)
      && text(counterpart?.resource_key) === text(row.resource_key)
      && completed(counterpart, now) && time(counterpart.finished_at) >= start) {
    return { classification: "completed_unclosed", terminal: false, healthStatus: "WARNING",
      activityVerified: false, counterpartId: text(counterpart.id),
      counterpartStatus: text(counterpart.status), counterpartFinishedAt: counterpart.finished_at,
      reason: "Odpovídající výsledek je ukončený, auditní záznam zůstal neuzavřený." };
  }

  // No inference from elapsed time, last_run_at, counters, cron or next_run_at.
  const e = evidence;
  if (!e || e.authoritative !== true || text(e.runId) !== text(row.id)
      || !text(row.id) || !text(row.resource_key) || text(e.resourceKey) !== text(row.resource_key)
      || !text(e.owner) || !Number.isSafeInteger(e.generation) || e.generation < 1) {
    return unknown("Chybí autoritativní důkaz vlastníka, generace a pokračování tohoto běhu.");
  }
  // The trusted adapter must provide the current generation even when a
  // waiting task has deliberately released its lease. Absence is explicit null.
  const noConcurrentOwner = e.leaseGeneration === e.generation
    && (e.leaseOwner === null || (e.leaseOwner === e.owner && time(e.leaseExpiresAt) > now));
  const wait = e.wait;
  if (noConcurrentOwner && wait && text(wait.reason) && text(wait.checkpointId)
      && wait.checkpointGeneration === e.generation && wait.checkpointCurrent === true
      && Number.isFinite(time(wait.since)) && time(wait.since) >= start && time(wait.since) <= now
      && time(wait.nextAttemptAt) > now && time(wait.nextAttemptAt) > time(wait.since)) {
    return { classification: "waiting", terminal: false, healthStatus: "OK", activityVerified: true,
      reason: "Doložené čekání s aktuálním checkpointem a budoucím pokračováním.",
      nextAttemptAt: wait.nextAttemptAt, waitReason: text(wait.reason) };
  }
  const heartbeat = time(e.heartbeatAt);
  const lease = time(e.leaseExpiresAt);
  const matched = e.leaseOwner === e.owner && e.leaseGeneration === e.generation;
  const valid = matched && Number.isFinite(heartbeat) && heartbeat >= start && heartbeat <= now
    && Number.isFinite(lease) && lease >= heartbeat
    && Number.isFinite(heartbeatMaxAgeMs) && heartbeatMaxAgeMs > 0;
  if (valid && lease > now && now - heartbeat <= heartbeatMaxAgeMs) {
    return { classification: "active", terminal: false, healthStatus: "OK", activityVerified: true,
      reason: "Platná lease a čerstvý heartbeat stejného vlastníka a generace." };
  }
  if (valid && lease <= now && now - heartbeat > heartbeatMaxAgeMs && e.fencingEnforced === true) {
    return { classification: "orphaned", terminal: false, healthStatus: "WARNING", activityVerified: true,
      reason: "Lease vypršela, heartbeat zestárl a stará generace je chráněná fencingem. Bez automatické opravy." };
  }
  return unknown("Důkazy o lease, heartbeatu či checkpointu jsou neúplné, zastaralé nebo si odporují.");
}

export function summarizeCronHealth(items, nonTerminalCount) {
  const statuses = items.map((item) => item.healthStatus);
  const currentStatus = statuses.includes("ERROR") ? "ERROR"
    : statuses.includes("WARNING") ? "WARNING"
    : !items.length || statuses.includes("NEOVĚŘENO") ? "NEOVĚŘENO" : "OK";
  return {
    currentStatus,
    // These are latest recorded outcomes, not an end-to-end scheduler heartbeat.
    activityStatus: "NEOVĚŘENO",
    status: currentStatus === "OK" && nonTerminalCount > 0 ? "WARNING" : currentStatus,
    allTerminal: nonTerminalCount === 0 && items.length > 0 && items.every((item) => item.terminal)
  };
}
