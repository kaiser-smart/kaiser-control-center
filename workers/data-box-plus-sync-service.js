import { WorkerEntrypoint } from "cloudflare:workers";
import { syncDataBoxPlus } from "./data-box-plus-sync-runner.js";
import { recoverDataBoxSync } from "./data-box-sync-recovery.js";
export { default } from "./data-box-plus-sync-runner.js";

// This named entrypoint is available only through an account service binding;
// the existing public/default fetch handler continues to return metadata only.
export class DataBoxSyncRecovery extends WorkerEntrypoint {
  probe() { return { available: true, version: 1 }; }
  async recover() {
    const token = String(this.env.DATA_BOX_PLUS_SYNC_TOKEN || "").trim();
    if (!token) return { status: "configuration_missing" };
    return recoverDataBoxSync(this.env, () => syncDataBoxPlus(this.env, token, new Date().toISOString()));
  }
}
