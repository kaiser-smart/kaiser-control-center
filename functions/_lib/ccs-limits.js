// Bounded monthly ingestion. The source reader, UI proof and storage path must
// use the same ceiling; exceeding it never completes a partial month.
export const CCS_EXPORT_MAX_ROWS = 5000;
export const CCS_EXPORT_MAX_BYTES = 4 * 1024 * 1024;
export const CCS_ATOMIC_ROW_LIMIT = 500;
export const CCS_STAGING_ROWS_PER_STATEMENT = 12;
export const CCS_STAGING_BATCH_ROWS = 120;
export const CCS_STAGING_BATCH_BYTES = 256 * 1024;
export const CCS_STAGING_MAX_ROW_BYTES = 64 * 1024;
export const CCS_STAGING_MAX_PLAN_BYTES = 16 * 1024 * 1024;
