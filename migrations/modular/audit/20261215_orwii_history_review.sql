-- KAI-35: opt-in, read-only rechecks of older ORWII source windows.
-- Does not rewrite ARCHIVE transactions, CORE identities or recent sync runs.
CREATE TABLE IF NOT EXISTS fleet_orwii_history_review_state (
  account_id TEXT PRIMARY KEY NOT NULL,
  history_from TEXT NOT NULL,
  next_day TEXT NOT NULL,
  cycle INTEGER NOT NULL DEFAULT 1 CHECK(cycle >= 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  lease_run_id TEXT,
  lease_until TEXT,
  last_run_id TEXT,
  last_checked_at TEXT,
  last_error_code TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fleet_orwii_history_review_runs (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  recent_run_id TEXT NOT NULL,
  window_day TEXT NOT NULL,
  cycle INTEGER NOT NULL CHECK(cycle >= 1),
  status TEXT NOT NULL CHECK(status IN ('running','matched','changed','error','abandoned')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  source_count INTEGER CHECK(source_count IS NULL OR source_count >= 0),
  stored_count INTEGER CHECK(stored_count IS NULL OR stored_count >= 0),
  missing_count INTEGER CHECK(missing_count IS NULL OR missing_count >= 0),
  unexpected_count INTEGER CHECK(unexpected_count IS NULL OR unexpected_count >= 0),
  changed_count INTEGER CHECK(changed_count IS NULL OR changed_count >= 0),
  source_sha256 TEXT,
  stored_sha256 TEXT,
  error_code TEXT,
  ownership_guard INTEGER NOT NULL DEFAULT 1 CHECK(ownership_guard = 1),
  UNIQUE(account_id, recent_run_id),
  FOREIGN KEY(account_id) REFERENCES fleet_orwii_history_review_state(account_id)
);
CREATE INDEX IF NOT EXISTS idx_orwii_history_review_scope_window
  ON fleet_orwii_history_review_runs(account_id,window_day,cycle,started_at);
CREATE INDEX IF NOT EXISTS idx_orwii_history_review_scope_started
  ON fleet_orwii_history_review_runs(account_id,started_at DESC,id DESC);
CREATE TRIGGER IF NOT EXISTS fleet_orwii_history_review_final_immutable
BEFORE UPDATE ON fleet_orwii_history_review_runs
WHEN OLD.status <> 'running' OR NEW.id <> OLD.id OR NEW.account_id <> OLD.account_id
  OR NEW.recent_run_id <> OLD.recent_run_id OR NEW.window_day <> OLD.window_day
  OR NEW.cycle <> OLD.cycle OR NEW.started_at <> OLD.started_at
BEGIN SELECT RAISE(ABORT,'orwii_history_review_final_immutable'); END;
