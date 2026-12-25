import { runDataBoxAutomation } from "../functions/_lib/data-box-automation-runner.js";

function configuredMode(env) {
  // Any value other than the explicit preview setting must fail closed.
  return String(env.DATA_BOX_AUTOMATION_MODE ?? "dry-run").trim() === "dry-run" ? "dry-run" : "live";
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const mode = configuredMode(env);
      const summary = await runDataBoxAutomation(env, {
        mode,
        confirmed: false,
        scheduledAt: new Date(controller.scheduledTime).toISOString(),
        triggeredBy: "cloudflare-cron"
      });

      console.log("data_box_automation_runner.completed", {
        mode: summary.mode,
        status: summary.status,
        runnerRunId: summary.runnerRunId,
        rulesTotal: summary.rulesTotal,
        dryRunCount: summary.dryRunCount,
        skippedCount: summary.skippedCount,
        failedCount: summary.failedCount,
        emailSending: "disabled",
        dataBoxSending: "disabled",
        sentMessageAiProcessing: "disabled",
        automaticArchive: "disabled"
      });
    })());
  },

  async fetch(_request, env = {}) {
    const mode = configuredMode(env);
    const ready = mode === "dry-run" && [env.DB_CORE, env.DB_AUDIT, env.DB_MESSAGES]
      .every((db) => typeof db?.prepare === "function");
    return Response.json({
      status: ready ? "ready" : "blocked",
      runner: "data-box-cloud-runner",
      mode,
      previewOnly: true,
      cron: "*/30 * * * *",
      emailSending: "disabled",
      dataBoxSending: "disabled",
      sentMessageAiProcessing: "disabled",
      automaticArchive: "disabled",
      message: "Náhled vyhodnocuje pouze přijaté zprávy DS+. E-maily a DS odpovědi nepřipravuje a sám je neodesílá."
    }, { status: ready ? 200 : 503 });
  }
};
