import { runReceivablesInvoiceSyncAutomation } from "../functions/_lib/receivables-invoice-sync-runner.js";
import { withReceivablesInvoiceHeartbeat } from "../functions/_lib/receivables-invoice-runner-heartbeat.js";

export default {
  async scheduled(controller, env, ctx) {
    const options = {
      scheduledTime: controller.scheduledTime,
      cron: controller.cron,
      ensureInitialSync: true,
      triggeredBy: "invoice-cloudflare-cron"
    };
    ctx.waitUntil(withReceivablesInvoiceHeartbeat(env, options,
      () => runReceivablesInvoiceSyncAutomation(env, options)).then(result => {
      console.log("receivables_invoice_sync.completed", {
        status: result.status, action: result.action, batchId: result.batchId,
        rowCount: result.rowCount, totalRows: result.totalRows, errorCode: result.errorCode
      });
    }));
  },
  async fetch() {
    return new Response("Invoice synchronization runs on its server schedule.", {
      status: 404, headers: { "Cache-Control": "no-store" }
    });
  }
};
