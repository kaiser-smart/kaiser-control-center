import { dataBoxDigestWindow } from "../functions/_lib/data-box-digest-window.js";

function enabled(env) {
  return String(env.DATA_BOX_DAILY_DIGEST_ENABLED || "").toLowerCase() === "true";
}

function origin(env) {
  const url = new URL(env.APP_BASE_URL || "https://smart-odpady.ai");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !["", "/"].includes(url.pathname)) throw new TypeError("Invalid application origin.");
  return url.origin;
}

export async function runScheduledDataBoxDigest(controller, env, { fetchImpl = fetch, logger = console } = {}) {
  if (!enabled(env) || !dataBoxDigestWindow(controller.scheduledTime).due) return;
  const token = String(env.DATA_BOX_DAILY_DIGEST_TOKEN || "").trim();
  if (token.length < 32) {
    logger.error("data_box_daily_digest.token_missing");
    return;
  }
  try {
    const response = await fetchImpl(`${origin(env)}/api/data-box-plus/internal-daily-digest`, {
      method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{}", signal: AbortSignal.timeout(240_000)
    });
    const result = await response.json().catch(() => ({}));
    // Whitelist primitive operational metadata; never log a response payload,
    // scoped link, recipient list, secret or provider response body.
    const status = ["disabled", "not_due", "composing", "sending", "accepted", "unknown", "failed"].includes(result.status) ? result.status : "unavailable";
    const detail = {
      httpStatus: response.status, status,
      providerAccepted: result.providerAccepted === true,
      deliveryConfirmed: false,
      requiresReview: result.requiresReview === true,
      messageCount: Number.isSafeInteger(result.messageCount) ? result.messageCount : undefined,
      warningCount: Number.isSafeInteger(result.warningCount) ? result.warningCount : undefined
    };
    if (!response.ok || detail.requiresReview) logger.error("data_box_daily_digest.review", detail);
    else logger.log("data_box_daily_digest.completed", detail);
  } catch {
    // Do not call again in this invocation. The next cron call consults the
    // durable run state, which blocks replay of sending/unknown/accepted runs.
    logger.error("data_box_daily_digest.request_uncertain");
  }
}


export async function runScheduledDataBoxMorningCheck(controller, env, { fetchImpl = fetch, logger = console } = {}) {
  if (String(env.DATA_BOX_MORNING_CHECK_ENABLED || "").toLowerCase() !== "true") return;
  const token = String(env.DATA_BOX_DAILY_DIGEST_TOKEN || "").trim();
  if (token.length < 32) { logger.error("data_box_morning_check.token_missing"); return; }
  try {
    const response = await fetchImpl(`${origin(env)}/api/data-box-plus/internal-daily-digest`, {
      method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "morning-check" }), signal: AbortSignal.timeout(240_000)
    });
    const result = await response.json().catch(() => ({}));
    const status = ["healthy", "waiting", "attention", "unverifiable"].includes(result.status) ? result.status : "unavailable";
    let recoveryAvailable = false;
    let recoveryStatus;
    try {
      recoveryAvailable = (await env.DATA_BOX_SYNC_RECOVERY?.probe())?.available === true;
      const hour = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Prague", hour: "2-digit", hourCycle: "h23" }).format(new Date(controller.scheduledTime));
      if (recoveryAvailable && hour === "08" && result.active === false && result.status !== "unverifiable" && result.issues?.includes("scheduler_stale")) {
        const recovery = await env.DATA_BOX_SYNC_RECOVERY.recover();
        recoveryStatus = ["not_due", "not_needed", "already_running", "recent_attempt", "duplicate_prevented", "success", "partial", "failed", "uncertain", "configuration_missing"].includes(recovery?.status) ? recovery.status : "unavailable";
      }
    } catch { recoveryStatus = "unavailable"; }
    const detail = {
      httpStatus: response.status, status, recoveryAvailable, recoveryStatus,
      checkedAt: /^\d{4}-\d{2}-\d{2}T/.test(result.checkedAt || "") ? result.checkedAt : undefined,
      mailboxCount: Array.isArray(result.mailboxes) ? result.mailboxes.length : undefined,
      issueCount: Array.isArray(result.issues) ? result.issues.length : undefined,
      dailyFinalized: result.dailyFinalized === true, duplicatePrevented: result.duplicatePrevented === true,
      notificationStatus: ["not_needed", "sending", "accepted", "failed", "unknown"].includes(result.notification?.status) ? result.notification.status : undefined
    };
    if (!response.ok || !recoveryAvailable || ["failed", "uncertain", "unavailable", "configuration_missing"].includes(recoveryStatus) || ["attention", "unverifiable", "unavailable"].includes(status)) logger.error("data_box_morning_check.review", detail);
    else logger.log("data_box_morning_check.completed", detail);
  } catch { logger.error("data_box_morning_check.request_uncertain"); }
}

export default {
  scheduled(controller, env, context) {
    context.waitUntil(runScheduledDataBoxDigest(controller, env));
    context.waitUntil(runScheduledDataBoxMorningCheck(controller, env));
  },
  fetch() {
    return Response.json({ service: "data-box-daily-digest", schedule: "Po–Pá 09:00 Europe/Prague", morningCheck: "Denně 08:00 Europe/Prague", healthIntervalMinutes: 5, status: "runner_available" }, { headers: { "Cache-Control": "no-store" } });
  }
};
