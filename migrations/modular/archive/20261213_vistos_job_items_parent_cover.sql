-- Bind item reads to their exact parent and company before loading source payloads.
-- source_id,id retain the existing deterministic page order.
CREATE INDEX IF NOT EXISTS idx_vistos_job_items_parent_cover
ON vistos_source_records (installation, parent_id, company_id, source_id, id)
WHERE entity = 'ServiceListItem';
