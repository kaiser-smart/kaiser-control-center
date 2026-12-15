-- KAI-35: temporary bounded staging; only a complete atomic publication reaches the CCS ledger.
CREATE TABLE IF NOT EXISTS ccs_import_staging (job_id TEXT NOT NULL, account TEXT NOT NULL, export_hash TEXT NOT NULL, lease_owner TEXT NOT NULL, source_row INTEGER NOT NULL, payload_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('accepted','review')), vehicle_id TEXT, PRIMARY KEY(job_id,export_hash,source_row));
CREATE INDEX IF NOT EXISTS ccs_import_staging_owner ON ccs_import_staging(account,job_id,export_hash,lease_owner);
