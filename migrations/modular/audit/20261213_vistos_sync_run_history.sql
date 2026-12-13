-- Bounded latest-run reads for capacity coalescing, health and the event log.
-- Additive index only; no run, checkpoint, approval or source record is changed.
CREATE INDEX IF NOT EXISTS vistos_sync_run_history
  ON vistos_sync_runs(installation, started_at DESC, id DESC);
