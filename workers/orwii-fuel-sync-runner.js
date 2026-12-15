import { runOrwiiFuelSyncAutomation, verifyOrwiiFuelRecoveryHistory } from "../functions/_lib/orwii-fuel-store.js";
import { runOrwiiHistoryReview } from "../functions/_lib/orwii-history-review.js";

const ORWII_FUEL_SYNC_CRON = "17 * * * *";

export async function executeOrwiiScheduled(controller, env, { sync = runOrwiiFuelSyncAutomation, review = runOrwiiHistoryReview, verifyRecovery = verifyOrwiiFuelRecoveryHistory, log = console.log } = {}) {
  const recoveryOnly = controller.cron === "*/5 * * * *";
  if (controller.cron !== ORWII_FUEL_SYNC_CRON && !(recoveryOnly && env.ORWII_RECOVERY_MODE === "enabled")) return { status: "skipped", reason: "unknown_cron" };
  const deadline = Date.now() + 120_000;
  let summary = null, historyReview = null;
  for (let batch = 0; batch < (recoveryOnly ? 4 : 1) && Date.now() < deadline; batch++) {
    summary = await sync(env, { scheduledTime: controller.scheduledTime, recoveryOnly, triggeredBy: "cloudflare-cron" });
    log("orwii_fuel_sync.completed", summary);
    if (recoveryOnly && summary.reason === "recovery_caught_up") log("orwii_fuel_sync.historical_verification", await verifyRecovery(env));
    if (summary.status !== "completed") break;
    if (!recoveryOnly) {
      historyReview = await review(env, { recentRunId: summary.runId, deadline });
      // Only safe counts and phase are logged. Source/employee identities and
      // the original source response never leave the read-only comparison.
      log("orwii_fuel_sync.history_review", { status: historyReview.status, reason: historyReview.reason || historyReview.errorCode || null,
        day: historyReview.day || null, sourceCount: historyReview.sourceCount ?? null, storedCount: historyReview.storedCount ?? null,
        missingCount: historyReview.missingCount ?? null, unexpectedCount: historyReview.unexpectedCount ?? null, changedCount: historyReview.changedCount ?? null });
    }
  }
  return { summary, historyReview };
}

export default {
  async scheduled(controller, env, ctx) {
    const recoveryOnly = controller.cron === "*/5 * * * *";
    if (controller.cron !== ORWII_FUEL_SYNC_CRON && !(recoveryOnly && env.ORWII_RECOVERY_MODE === "enabled")) {
      console.log("orwii_fuel_sync.skipped_unknown_cron", { cron: controller.cron });
      return;
    }
    ctx.waitUntil((async () => {
      try {
        await executeOrwiiScheduled(controller, env);
      } catch (error) {
        console.error("orwii_fuel_sync.failed", {
          code: /^orwii_[a-z0-9_]{1,90}$/.test(error?.code || "") ? error.code : "orwii_sync_failed"
        });
      }
    })());
  },

  async fetch() {
    return Response.json({
      status: "ready",
      mode: "cloud-scheduled-sync",
      cron: ORWII_FUEL_SYNC_CRON,
      writes: "D1 audit mirror only",
      fleetMatching: "d1-master-aliases",
      historicalReprocessing: "automatic",
      historicalSourceReview: "opt-in-after-successful-recent-sync",
      externalWrites: "disabled",
      manualRun: "disabled",
      message: "ORWII tankování se čte každou hodinu v minutě 17 a ukládá se do D1 včetně auditu běhů."
    });
  }
};
