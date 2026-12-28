import { getAuditDatabase } from "./databases.js";

const RUNNER = "receivables-vistos-invoice-heartbeat";
const TRIGGER = "invoice-cloudflare-cron";
const STALE_MS = 30 * 60 * 1000;
const HISTORY_MS = 48 * 60 * 60 * 1000;
const OUTCOMES = {
  not_scheduled: ["skipped", "invoice_tick_idle", null],
  waiting: ["skipped", "invoice_tick_waiting", null],
  skipped: ["skipped", "invoice_tick_duplicate", null],
  dry_run: ["dry_run", "invoice_tick_completed", null],
  blocked: ["blocked", "invoice_tick_blocked", "receivables_invoice_tick_blocked"],
  error: ["error", "invoice_tick_failed", "receivables_invoice_tick_failed"]
};

function instant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function auditFailure() {
  // Neither raw database errors nor the work result belong in liveness logs.
  console.error("receivables_invoice_tick.audit_unavailable", { code: "receivables_invoice_tick_audit_failed" });
}

// The existing business runner remains the only authority for choosing work,
// capacity, deduplication and leases. A heartbeat failure never reruns that work.
export async function withReceivablesInvoiceHeartbeat(env, options, action) {
  const startedAt = new Date().toISOString();
  const scheduledMs = Number(options?.scheduledTime);
  let audit, id, claimed = false;
  if (options?.triggeredBy === TRIGGER && typeof options.scheduledTime === "number"
      && Number.isFinite(scheduledMs) && scheduledMs >= 0 && scheduledMs <= Date.parse(startedAt)) {
    id = `receivables-invoice-tick:${new Date(scheduledMs).toISOString()}`;
    try {
      audit = getAuditDatabase(env, { required: false });
      if (!audit) throw new Error("audit unavailable");
      const result = await audit.prepare(`INSERT OR IGNORE INTO module_automation_runner_runs
        (id,module_key,runner_name,started_at,scheduled_at,triggered_by,status,message,d1_binding,database_name,cron,time_zone,created_at)
        VALUES (?,'receivables',?,?,?,?,'running','invoice_tick_running','DB_AUDIT','SMART_ODPADY_AUDIT','*/15 * * * *','Europe/Prague',?)`)
        .bind(id, RUNNER, startedAt, new Date(scheduledMs).toISOString(), TRIGGER, startedAt).run();
      claimed = Number(result.meta?.changes) === 1;
    } catch { auditFailure(); }
  } else auditFailure();

  async function finish(outcome) {
    if (!claimed) return; // A duplicate invocation cannot replace the original tick's result.
    const [status, message, errorCode] = outcome;
    try {
      const result = await audit.prepare(`UPDATE module_automation_runner_runs SET finished_at=?,status=?,message=?,error_code=?,
        dry_run_count=?,skipped_count=?,failed_count=? WHERE id=? AND started_at=? AND status='running'`)
        .bind(new Date().toISOString(), status, message, errorCode, status === "dry_run" ? 1 : 0,
          status === "skipped" ? 1 : 0, status === "error" ? 1 : 0, id, startedAt).run();
      if (Number(result.meta?.changes) !== 1) auditFailure();
    } catch { auditFailure(); }
  }

  let result;
  try { result = await action(); }
  catch (error) { await finish(OUTCOMES.error); throw error; }
  await finish(Object.hasOwn(OUTCOMES, result?.status) ? OUTCOMES[result.status]
    : ["error", "invoice_tick_failed", "receivables_invoice_tick_outcome_unverified"]);
  return result;
}

export async function getReceivablesInvoiceHeartbeatStatus(env, { now = new Date() } = {}) {
  const nowMs = new Date(now).getTime();
  const result = { enabled: null, state: "unknown", evidence: "scheduled_tick_history", lastTickAt: null,
    lastScheduledAt: null, lastFinishedAt: null, lastStatus: null, lastErrorCode: null, reason: null };
  if (!Number.isFinite(nowMs)) return { ...result, reason: "runner_clock_unavailable" };
  const audit = getAuditDatabase(env, { required: false });
  if (!audit) return { ...result, reason: "runner_audit_unavailable" };
  let row;
  try {
    const response = await audit.prepare(`SELECT started_at,scheduled_at,finished_at,status,message,error_code
      FROM module_automation_runner_runs WHERE module_key='receivables' AND runner_name=? AND triggered_by=?
      AND started_at>=? AND started_at<=? ORDER BY started_at DESC LIMIT 1`)
      .bind(RUNNER, TRIGGER, new Date(nowMs - HISTORY_MS).toISOString(), new Date(nowMs).toISOString()).all();
    row = response.results?.[0];
  } catch { return { ...result, reason: "runner_tick_history_unavailable" }; }
  if (!row) return { ...result, reason: "runner_tick_not_observed" };
  const started = instant(row.started_at), scheduled = instant(row.scheduled_at), finished = instant(row.finished_at);
  if (started === null || scheduled === null || scheduled > started || started > nowMs
      || (row.status === "running" ? row.finished_at != null : finished === null)
      || (finished !== null && (finished < started || finished > nowMs))) {
    return { ...result, reason: "runner_tick_time_invalid" };
  }
  const outcome = row.status === "running" && row.message === "invoice_tick_running"
    ? ["running", "invoice_tick_running", null]
    : Object.values(OUTCOMES).find(value => value[0] === row.status && value[1] === row.message);
  if (!outcome || (row.error_code != null && !/^receivables_invoice_tick_[a-z_]{1,60}$/.test(row.error_code))
      || (row.status !== "error" && row.status !== "blocked" && row.error_code)) {
    return { ...result, reason: "runner_tick_outcome_unverified" };
  }
  Object.assign(result, { lastTickAt: row.started_at, lastScheduledAt: row.scheduled_at,
    lastFinishedAt: row.finished_at || null, lastStatus: row.status, lastErrorCode: row.error_code || null });
  if (nowMs - started >= STALE_MS) return { ...result, state: "stale", reason: "runner_tick_stale" };
  result.enabled = true;
  result.state = row.status === "skipped" ? "waiting" : row.status === "dry_run" ? "observed" : row.status;
  result.reason = row.status === "skipped" ? row.message.replace("invoice_tick_", "runner_tick_") : null;
  return result;
}
