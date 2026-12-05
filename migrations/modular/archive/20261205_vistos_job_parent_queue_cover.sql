-- The jobs runner and UI repeatedly read fingerprints and timestamps for every
-- parent. Cover those columns without fetching large source fields_json rows.
-- Only ServiceList headers are indexed (about 90k at the 2026-12-05 incident),
-- not the much larger item/GPS tables. No data or checkpoint is changed.
CREATE INDEX IF NOT EXISTS idx_vistos_job_parent_queue_cover
  ON vistos_source_records(installation, company_id, source_id, fingerprint, planned_day, received_at)
  WHERE entity = 'ServiceList';
