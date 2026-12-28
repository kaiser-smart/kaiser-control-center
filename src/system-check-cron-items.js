const STATUSES = new Set(["OK", "WARNING", "ERROR", "NEOVĚŘENO"]);
const statusOf = (value) => STATUSES.has(value) ? value : "NEOVĚŘENO";
const sourceLabels = {
  moduleRunners: "Plánovače", moduleAutomations: "Automatizace", dataBoxPlus: "DS Plus",
  vehicleHistory: "GPS historie", vehicleAnalytics: "GPS analytika",
  tripPairing: "Párování jízd", orwii: "ORWII", archives: "Archivace"
};

export function systemCheckCronItems(data, formatDateTime) {
  const health = data?.cronHealth || {};
  const items = Array.isArray(health.items) ? health.items : [];
  const evidence = health.nonTerminalEvidence || {};
  const rows = [{
    label: "Poslední evidované výsledky",
    status: statusOf(health.currentStatus),
    detail: health.note || "Výsledky cloudových běhů zatím nejsou dostupné."
  }, {
    label: "Aktuální aktivita plánovačů",
    status: statusOf(health.activityStatus),
    detail: "Ukončený výsledek ani plán cronů neprokazuje, že plánovač nyní běží. Chybí společný důkaz lease a heartbeatu."
  }, {
    label: "Neuzavřená evidence",
    status: statusOf(evidence.status),
    detail: Number.isSafeInteger(health.nonTerminalCount)
      ? `${health.nonTerminalCount} řádků · podrobnosti ${evidence.sampledCount ?? 0}/${health.nonTerminalCount}${evidence.truncated ? " · omezený vzorek" : ""}${evidence.changedDuringRead ? " · evidence se během čtení změnila" : ""} · ${evidence.note || "Klasifikace není dostupná."}`
      : health.note || "Počet ani stav neuzavřených záznamů není ověřený."
  }];
  if (health.nonTerminalBySource) {
    rows.push({ label: "Neuzavřené řádky podle zdroje", status: statusOf(evidence.status),
      detail: Object.entries(sourceLabels).map(([key, label]) =>
        `${label}: ${health.nonTerminalBySource[key] ?? "neověřeno"}`).join(" · ") });
  }
  if (evidence.classificationCounts?.completed_unclosed) {
    rows.push({ label: "Doložené dokončení s neuzavřeným auditem", status: "WARNING",
      detail: `${evidence.classificationCounts.completed_unclosed} řádků má odpovídající ukončený výsledek. Auditní záznamy zůstaly beze změny.` });
  }
  return rows.concat(items.map((item) => ({
    label: item.label || item.key || "Cloudový běh",
    status: statusOf(item.healthStatus),
    detail: `${item.status || "neznámý"} · zahájeno ${item.startedAt ? formatDateTime(item.startedAt) : "nedoloženo"} · ukončeno ${item.finishedAt ? formatDateTime(item.finishedAt) : "nedoloženo"}${item.schedule ? ` · plán ${item.schedule}` : ""}${item.reason ? ` · ${item.reason}` : ""}${item.message ? ` · ${item.message}` : ""}`
  })));
}
