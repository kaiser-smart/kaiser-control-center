-- One immutable schedule key per Prague date. A durable 'sending' marker is
-- written BEFORE SendGrid is called; uncertain sends are never retried.
CREATE TABLE IF NOT EXISTS data_box_daily_digest_runs (
  id TEXT PRIMARY KEY NOT NULL,
  run_date TEXT NOT NULL UNIQUE,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('composing', 'sending', 'accepted', 'unknown', 'failed')),
  claim_owner TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  lease_until TEXT,
  retryable INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1)),
  retry_after TEXT,
  recipients_hash TEXT NOT NULL,
  recipient_count INTEGER NOT NULL,
  mailbox_count INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  warning_count INTEGER NOT NULL DEFAULT 0,
  attachment_count INTEGER NOT NULL DEFAULT 0,
  unavailable_attachment_count INTEGER NOT NULL DEFAULT 0,
  audit_id TEXT,
  provider_message_id TEXT,
  provider_http_status INTEGER,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  send_started_at TEXT,
  accepted_at TEXT,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_data_box_daily_digest_status
  ON data_box_daily_digest_runs(status, run_date);
