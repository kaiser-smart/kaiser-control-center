export const COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS = 60 * 60 * 1000;

// Source time, never the time at which the browser fetched the cached snapshot.
export function collectionRoutesSnapshotHealth(createdAt, now = Date.now()) {
  const text = String(createdAt || "").trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)
    ? `${text.replace(" ", "T")}Z` : text;
  const timestamp = Date.parse(normalized);
  const ageMs = Number(now) - timestamp;
  const fresh = Number.isFinite(ageMs) && ageMs >= -5 * 60 * 1000 && ageMs <= COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS;
  return {
    status: fresh ? "fresh" : Number.isFinite(timestamp) ? "stale" : "unknown",
    canCreateDraft: fresh,
    ageMs: Number.isFinite(ageMs) ? ageMs : null,
    message: fresh ? "Podklady jsou aktuální."
      : "Podklady z Vistosu jsou starší než hodinu nebo nemají ověřený čas. Novou trasu nelze uložit. Nejdříve je nutné obnovit zdrojový snímek; opětovné načtení obrazovky jeho stáří nezmění."
  };
}
