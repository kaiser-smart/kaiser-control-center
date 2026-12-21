import { getAuditDatabase } from "./databases.js";
import { getReceivablesInvoiceHeartbeatStatus } from "./receivables-invoice-runner-heartbeat.js";

const INTERVAL_SECONDS = 15 * 60;
const STALE_AFTER_SECONDS = 2 * INTERVAL_SECONDS;
const HISTORY_SECONDS = 48 * 60 * 60;
const RUN_LIMIT = 16;
const RUNNER = "receivables-vistos-invoice-sync";
const TRIGGER = "invoice-cloudflare-cron";

function instant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function safeCode(value) {
  return typeof value === "string" && /^[a-z0-9_]{1,120}$/.test(value) ? value : null;
}

// Persisted scheduled attempts are evidence of execution, not configuration
// authority or proof of source completeness. Inactive/missing evidence is unknown,
// never a claim that the separate Worker is disabled by a Pages environment flag.
async function getWorkStatus(env, { now = new Date() } = {}) {
  const nowMs = new Date(now).getTime();
  const flag = String(env?.RECEIVABLES_INVOICE_SYNC_ENABLED ?? "").toLowerCase();
  const result = {
    enabled: null,
    state: "unknown",
    evidence: "scheduled_attempt_history",
    pagesExecutionFlag: flag === "true" ? true : flag === "false" ? false : null,
    intervalSeconds: INTERVAL_SECONDS,
    staleAfterSeconds: STALE_AFTER_SECONDS,
    historyLimit: RUN_LIMIT,
    historySince: Number.isFinite(nowMs) ? new Date(nowMs - HISTORY_SECONDS * 1000).toISOString() : null,
    observedAt: Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : null,
    lastAttemptAt: null,
    lastFinishedAt: null,
    lastSuccessfulAttemptAt: null,
    lastStatus: null,
    lastErrorCode: null,
    reason: null
  };
  if (!Number.isFinite(nowMs)) return { ...result, reason: "runner_clock_unavailable" };
  const audit = getAuditDatabase(env, { required: false });
  if (!audit) return { ...result, reason: "runner_audit_unavailable" };
  let rows;
  try {
    // The existing (module_key, started_at) index bounds this metadata-only read.
    // No provider calls, archive scans, migration, business writes or retry here.
    ({ results: rows = [] } = await audit.prepare(`SELECT started_at,scheduled_at,finished_at,status,error_code
      FROM module_automation_runner_runs
      WHERE module_key='receivables' AND runner_name=? AND triggered_by=?
        AND scheduled_at IS NOT NULL AND started_at>=? AND started_at<=?
      ORDER BY started_at DESC LIMIT ${RUN_LIMIT}`)
      .bind(RUNNER, TRIGGER, result.historySince, result.observedAt).all());
  } catch {
    return { ...result, reason: "runner_history_unavailable" };
  }
  if (!rows.length) return { ...result, reason: "runner_attempt_not_observed" };
  const last = rows[0], started = instant(last.started_at), scheduled = instant(last.scheduled_at);
  if (started === null || scheduled === null || started > nowMs || scheduled > nowMs
      || scheduled > started || started < nowMs - HISTORY_SECONDS * 1000) {
    return { ...result, reason: "runner_attempt_time_invalid" };
  }
  const finished = instant(last.finished_at);
  if (last.finished_at != null && (finished === null || finished < started || finished > nowMs)) {
    return { ...result, reason: "runner_attempt_time_invalid" };
  }
  result.lastAttemptAt = last.started_at;
  result.lastFinishedAt = last.finished_at || null;
  result.lastStatus = ["running", "dry_run", "error", "blocked", "skipped"].includes(last.status) ? last.status : "unknown";
  result.lastErrorCode = safeCode(last.error_code);
  const success = rows.find(row => {
    const start = instant(row.started_at), schedule = instant(row.scheduled_at), end = instant(row.finished_at);
    return row.status === "dry_run" && !row.error_code && start !== null && schedule !== null && end !== null
      && schedule <= start && start <= end && end <= nowMs && start >= nowMs - HISTORY_SECONDS * 1000;
  });
  result.lastSuccessfulAttemptAt = success?.finished_at || null;
  if (nowMs - started >= STALE_AFTER_SECONDS * 1000) {
    return { ...result, state: "stale", reason: "runner_attempt_stale" };
  }
  if (result.lastStatus === "unknown" || (last.status === "dry_run" && finished === null)) {
    return { ...result, reason: "runner_attempt_outcome_unverified" };
  }
  result.enabled = true;
  result.state = last.status === "error" || last.error_code ? "error"
    : last.status === "running" ? "running" : last.status === "blocked" ? "blocked"
      : last.status === "skipped" ? "waiting" : "observed";
  return result;
}

export async function getReceivablesInvoiceRunnerStatus(env, options = {}) {
  const now = options.now ?? new Date();
  const [work, heartbeat] = await Promise.all([
    getWorkStatus(env, { now }), getReceivablesInvoiceHeartbeatStatus(env, { now })
  ]);
  // Keep the last work attempt/success intact. Fresh idle ticks prove liveness,
  // not a new successful import, and cannot hide a recorded work error.
  const workFailed = work.lastStatus === "error" || work.lastErrorCode !== null;
  if (heartbeat.lastTickAt || (heartbeat.state === "unknown" && heartbeat.reason !== "runner_tick_not_observed" && work.enabled === true)) {
    return { ...work, heartbeat, workState: work.state, evidence: "scheduled_tick_history",
      enabled: heartbeat.enabled,
      state: heartbeat.state === "stale" ? "stale" : workFailed ? "error" : heartbeat.state,
      reason: heartbeat.state !== "stale" && workFailed ? "runner_last_work_failed" : heartbeat.reason };
  }
  // During rollout, retain positive legacy work evidence; missing/invalid tick
  // evidence stays explicitly unknown in heartbeat instead of inventing a tick.
  return { ...work, heartbeat, workState: work.state };
}
