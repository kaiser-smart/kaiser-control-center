-- TARGET ONLY: the existing DB_VISTOS_ARCHIVE binding.
-- Cover scoped entity counts without reading the much larger source payloads.
-- No source record, checkpoint, permission or API contract is changed.
CREATE INDEX IF NOT EXISTS idx_vistos_module_scope
  ON vistos_source_records(installation, entity, company_id, source_id, id);
