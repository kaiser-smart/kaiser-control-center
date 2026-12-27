// D1 can reject a busy batch or lose its reply after committing it. Retry only
// this transient condition, after verifying the exact durable cursor transition.
export const PUBLICATION_OVERLOAD_RECOVERIES = 2;
// The observed D1 rejection names a 10-second resource window. Do not retry
// inside that same window. This is a minimum delay, not proof of recovery;
// the unchanged invocation time/attempt budgets may defer to the next cron.
export const PUBLICATION_OVERLOAD_BASE_DELAY_MS = 10_500;

export function isPublicationOverload(error) {
  return /\bD1(?:_ERROR| DB)?\b[\s\S]*\boverloaded\b/i.test(String(error?.message || ""));
}

export function publicationPageOutcome(before, after, page, owner, now = Date.now()) {
  if (!before || !after || !Array.isArray(page) || after.status !== "publishing"
      || after.lease_owner !== owner || Date.parse(after.lease_expires_at) <= now
      || !Number.isFinite(Date.parse(after.lease_expires_at))) return "unverified";
  for (const field of ["id", "source_version", "source_batch_id", "mapping_revision", "finance_revision", "source_synced_through", "total_rows"]) {
    if (after[field] !== before[field]) return "unverified";
  }
  const increments = {
    revision: 1,
    processed_rows: page.length,
    published_rows: page.filter(row => !row.excluded).length,
    review_count: page.filter(row => row.review).length,
    excluded_rows: page.filter(row => row.excluded).length
  };
  if (Object.keys(increments).every(field => Number(after[field]) === Number(before[field]))
      && Number(after.last_row_number) === Number(before.last_row_number)) return "not_committed";
  if (!page.length) return "unverified";
  return Object.entries(increments).every(([field, amount]) => Number(after[field]) === Number(before[field]) + amount)
    && Number(after.last_row_number) === page.at(-1).rowNumber ? "committed" : "unverified";
}
