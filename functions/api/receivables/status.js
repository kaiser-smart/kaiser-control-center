import { json, requireUserPermission } from "../../_lib/auth.js";
import { receivablesApiStatus } from "../../_lib/receivables-store.js";
import { getReceivablesLedgerPublicationStatus } from "../../_lib/receivables-ledger-sync.js";
import { getReceivablesInvoiceRunnerStatus } from "../../_lib/receivables-invoice-runner-status.js";

export async function onRequestGet({ request, env }) {
  const { response } = await requireUserPermission(env, request, "receivables", "view");
  if (response) return response;

  const [cloudRunner, ledgerPublication] = await Promise.all([
    getReceivablesInvoiceRunnerStatus(env),
    getReceivablesLedgerPublicationStatus(env)
  ]);

  return json({
    apiStatus: receivablesApiStatus(env),
    mode: "source-mirror",
    outboundEnabled: false,
    cloudRunnerEnabled: cloudRunner.enabled,
    cloudRunner,
    ledgerPublication,
    sourceSchedule: { timeZone: "Europe/Prague", times: ["06:30", "10:30", "14:30", "18:30"], resumeMinutes: 15 },
    message: "Stav plánovaných běhů a publikace faktur je uveden odděleně. Nejasné částky zůstávají ke kontrole; komunikace a ratingy se nespouštějí."
  });
}

