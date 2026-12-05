-- The default jobs page evaluates a day/interval OR predicate and summary
-- counts over every scoped ServiceList header. Keep these reads in a
-- compact index instead of fetching the much larger fields_json records.
-- Match the existing single-company term order so LIMIT can stop after the
-- requested page without sorting or fetching rejected rows from the table.
-- No payload, source row, checkpoint, or company scope is changed.
CREATE INDEX IF NOT EXISTS idx_vistos_job_list_cover
  ON vistos_source_records(
    installation, company_id,
    COALESCE(planned_start, planned_day) IS NULL,
    COALESCE(planned_start, planned_day), source_id, id,
    planned_day, planned_start, planned_end, status, unassigned, needs_review
  )
  WHERE entity = 'ServiceList';
