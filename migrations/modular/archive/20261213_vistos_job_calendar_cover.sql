-- Calendar ranges are inclusive and indexed by end date so expired jobs are skipped.
-- Keep stats columns in the index; do not read large source payloads for counts.
CREATE INDEX IF NOT EXISTS idx_vistos_job_calendar_cover
ON vistos_source_records (
  installation, company_id, planned_end, planned_start,
  status, unassigned, needs_review, planned_day
)
WHERE entity = 'ServiceList';
