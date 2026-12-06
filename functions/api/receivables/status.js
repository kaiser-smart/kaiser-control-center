import { json, requireUserPermission } from "../../_lib/auth.js";
import { receivablesApiStatus } from "../../_lib/receivables-store.js";
import { getReceivablesLedgerPublicationStatus } from "../../_lib/receivables-ledger-sync.js";

export async function onRequestGet({ request, env }) {
  const { response } = await requireUserPermission(env, request, "receivables", "view");
  if (response) return response;

  return json({
    apiStatus: receivablesApiStatus(env),
    mode: "source-mirror",
    outboundEnabled: false,
    cloudRunnerEnabled: String(env.RECEIVABLES_INVOICE_SYNC_ENABLED).toLowerCase() === "true",
    ledgerPublication: await getReceivablesLedgerPublicationStatus(env),
    sourceSchedule: { timeZone: "Europe/Prague", times: ["06:30", "10:30", "14:30", "18:30"], resumeMinutes: 15 },
    message: "Ověřené faktury se automaticky promítají do přehledu. Nejasné částky zůstávají ke kontrole; komunikace a ratingy se nespouštějí."
  });
}
