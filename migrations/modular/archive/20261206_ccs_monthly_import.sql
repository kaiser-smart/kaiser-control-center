-- Additive monthly CCS receipts and sanitized Worker configuration heartbeat.
CREATE TABLE IF NOT EXISTS ccs_runner_state (account TEXT PRIMARY KEY, seen_at TEXT NOT NULL, source_configured INTEGER NOT NULL CHECK(source_configured IN (0,1)), channel TEXT, setup_reason TEXT);
CREATE TABLE IF NOT EXISTS ccs_completed_periods (account TEXT NOT NULL, from_date TEXT NOT NULL, to_date TEXT NOT NULL, job_id TEXT NOT NULL, file_hash TEXT NOT NULL, completed_at TEXT NOT NULL, evidence_json TEXT NOT NULL, PRIMARY KEY(account,from_date,to_date));
CREATE INDEX IF NOT EXISTS ccs_jobs_period ON ccs_jobs(account,from_date,to_date,status);
CREATE INDEX IF NOT EXISTS ccs_events_account_action_time ON ccs_events(account,action,created_at);
