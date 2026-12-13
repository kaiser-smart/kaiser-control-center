-- TARGET ONLY: smart-odpady-vistos-archive / DB_VISTOS_ARCHIVE.
-- Never apply this file to SMART_ODPADY_ARCHIVE; original rows remain unchanged.

-- Source evidence, not a second accounting ledger. No production activation.
CREATE TABLE IF NOT EXISTS vistos_source_records (
  id TEXT PRIMARY KEY, installation TEXT NOT NULL, entity TEXT NOT NULL, source_id TEXT NOT NULL,
  company_id TEXT, number TEXT, customer TEXT, place TEXT, service TEXT,
  planned_start TEXT, planned_end TEXT, planned_day TEXT, status TEXT NOT NULL DEFAULT 'unverified',
  driver_id TEXT, vehicle_ids_json TEXT NOT NULL DEFAULT '[]', parent_id TEXT,
  unassigned INTEGER NOT NULL DEFAULT 1, needs_review INTEGER NOT NULL DEFAULT 1,
  fields_json TEXT NOT NULL, fingerprint TEXT NOT NULL, source_modified TEXT,
  received_at TEXT NOT NULL, detail_at TEXT, mapping_version TEXT NOT NULL,
  UNIQUE(installation, entity, source_id)
);
CREATE INDEX IF NOT EXISTS vistos_source_company_date ON vistos_source_records(entity, company_id, planned_start, source_id);
CREATE INDEX IF NOT EXISTS vistos_source_status_date ON vistos_source_records(entity, company_id, status, planned_start);
CREATE INDEX IF NOT EXISTS vistos_source_driver ON vistos_source_records(entity, company_id, driver_id);
CREATE INDEX IF NOT EXISTS vistos_source_parent ON vistos_source_records(installation, entity, parent_id);
CREATE INDEX IF NOT EXISTS vistos_source_modified ON vistos_source_records(installation, entity, source_modified);
CREATE TABLE IF NOT EXISTS vistos_sync_checkpoints (
  id TEXT PRIMARY KEY, installation TEXT NOT NULL, entity TEXT NOT NULL, mode TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1, offset INTEGER NOT NULL DEFAULT 0,
  expected_count INTEGER, last_source_id TEXT, status TEXT NOT NULL DEFAULT 'queued',
  window_from TEXT, window_to TEXT, confirmed_through TEXT, last_success_at TEXT,
  lease_owner TEXT, lease_until TEXT, error_code TEXT, comparison_json TEXT, updated_at TEXT NOT NULL,
  UNIQUE(installation,entity,mode)
);
CREATE TABLE IF NOT EXISTS vistos_sync_seen (
  checkpoint_id TEXT NOT NULL, generation INTEGER NOT NULL, source_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
  PRIMARY KEY(checkpoint_id,generation,source_id)
);
CREATE TABLE IF NOT EXISTS vistos_sync_entity_locks (
  resource TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at TEXT NOT NULL
);
-- Transactional delivery queue for ARCHIVE -> AUDIT. Replay uses event ID.
CREATE TABLE IF NOT EXISTS vistos_evidence_events (
  id TEXT PRIMARY KEY, record_id TEXT, company_id TEXT, kind TEXT NOT NULL, actor TEXT NOT NULL,
  before_fingerprint TEXT, after_fingerprint TEXT, changed_fields_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, delivered_at TEXT
);
CREATE TABLE IF NOT EXISTS job_execution_evidence (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL, company_id TEXT NOT NULL, revision INTEGER NOT NULL,
  fingerprint TEXT NOT NULL, evidence_json TEXT NOT NULL, assignment_status TEXT NOT NULL,
  coverage_status TEXT NOT NULL, created_at TEXT NOT NULL, use_for_payroll INTEGER NOT NULL DEFAULT 0 CHECK(use_for_payroll=0),
  UNIQUE(job_id, fingerprint), UNIQUE(job_id,revision)
);
CREATE TABLE IF NOT EXISTS vistos_tcars_trip_days (
  installation TEXT NOT NULL, vehicle_id TEXT NOT NULL, local_day TEXT NOT NULL,
  status TEXT NOT NULL, trips_json TEXT NOT NULL DEFAULT '[]', read_at TEXT, error_code TEXT,
  PRIMARY KEY(installation,vehicle_id,local_day)
);





CREATE TABLE IF NOT EXISTS vistos_execution_checks (
  job_id TEXT PRIMARY KEY, checked_at TEXT NOT NULL, error_code TEXT
);
CREATE TABLE IF NOT EXISTS vistos_detail_refresh_queue (
  installation TEXT NOT NULL, entity TEXT NOT NULL, source_id TEXT NOT NULL, requested_at TEXT NOT NULL,
  PRIMARY KEY(installation,entity,source_id)
);

-- The jobs runner and UI repeatedly read fingerprints and timestamps for every
-- parent. Cover those columns without fetching large source fields_json rows.
-- Only ServiceList headers are indexed (about 90k at the 2026-12-05 incident),
-- not the much larger item/GPS tables. No data or checkpoint is changed.
CREATE INDEX IF NOT EXISTS idx_vistos_job_parent_queue_cover
  ON vistos_source_records(installation, company_id, source_id, fingerprint, planned_day, received_at)
  WHERE entity = 'ServiceList';

-- The detail queue repeatedly scanned ~286k archive rows and sorted them.
-- Match its predicate/order so mailbox archive upserts share a smaller workload.
CREATE INDEX IF NOT EXISTS idx_vistos_source_records_pending_detail
  ON vistos_source_records(installation, COALESCE(detail_at,''), received_at DESC)
  WHERE entity IN ('ServiceList','ServiceListItem')
    AND (detail_at IS NULL OR detail_at<source_modified);

CREATE TABLE IF NOT EXISTS vistos_archive_migration_state (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='active'), migration_id TEXT NOT NULL UNIQUE,
  phase TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
  freeze_started_at TEXT NOT NULL, tables_json TEXT NOT NULL,
  verified_at TEXT, activated_at TEXT, manifest_hash TEXT, writes_started_at TEXT,
  lease_owner TEXT, lease_until TEXT, updated_at TEXT NOT NULL
);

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

-- Match the existing shared-source index for pending audit delivery.
CREATE INDEX IF NOT EXISTS idx_vistos_evidence_events_pending_created
  ON vistos_evidence_events(created_at) WHERE delivered_at IS NULL;
