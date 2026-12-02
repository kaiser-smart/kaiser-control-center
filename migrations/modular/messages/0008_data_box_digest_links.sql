-- Read-only, revocable capabilities issued by the daily DS digest.
-- Raw bearer tokens are never stored. No changes to existing app permissions.
CREATE TABLE IF NOT EXISTS data_box_digest_links (
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL UNIQUE
    CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  message_id TEXT NOT NULL,
  digest_run_id TEXT NOT NULL,
  attachment_ids_json TEXT NOT NULL
    CHECK (json_valid(attachment_ids_json) AND json_type(attachment_ids_json) = 'array'),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > created_at),
  revoked_at TEXT,
  revoked_by TEXT,
  FOREIGN KEY (message_id) REFERENCES data_box_plus_messages(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_data_box_digest_links_run
  ON data_box_digest_links(digest_run_id, revoked_at);

CREATE INDEX IF NOT EXISTS idx_data_box_digest_links_message
  ON data_box_digest_links(message_id, created_at);

CREATE INDEX IF NOT EXISTS idx_data_box_digest_links_expiry
  ON data_box_digest_links(expires_at);
