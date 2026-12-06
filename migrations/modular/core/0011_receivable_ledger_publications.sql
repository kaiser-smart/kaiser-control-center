-- Durable progress for publishing the verified Vistos mirror into CORE.
CREATE TABLE IF NOT EXISTS receivable_ledger_publications (
 id TEXT PRIMARY KEY CHECK(id='vistos'),
 source_batch_id TEXT NOT NULL,
 source_version TEXT NOT NULL,
 mapping_revision TEXT NOT NULL DEFAULT '',
 source_synced_through TEXT,
 finance_revision TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN('publishing','published','published_with_review','error')),
 last_row_number INTEGER NOT NULL DEFAULT 0 CHECK(last_row_number>=0),
 processed_rows INTEGER NOT NULL DEFAULT 0 CHECK(processed_rows>=0),
 published_rows INTEGER NOT NULL DEFAULT 0 CHECK(published_rows>=0),
 review_count INTEGER NOT NULL DEFAULT 0 CHECK(review_count>=0),
 excluded_rows INTEGER NOT NULL DEFAULT 0 CHECK(excluded_rows>=0),
 total_rows INTEGER NOT NULL CHECK(total_rows>=0),
 revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
 lease_owner TEXT,
 lease_expires_at TEXT,
 started_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 last_error TEXT,
 published_source_version TEXT,
 published_source_synced_through TEXT,
 published_at TEXT,
 published_total_rows INTEGER NOT NULL DEFAULT 0,
 published_review_count INTEGER NOT NULL DEFAULT 0,
 CHECK(processed_rows=published_rows+excluded_rows),
 CHECK(processed_rows<=total_rows),
 CHECK(review_count<=processed_rows)
);
CREATE TABLE IF NOT EXISTS receivable_ledger_publication_reviews (
 source_version TEXT NOT NULL,
 source_batch_id TEXT NOT NULL,
 row_number INTEGER NOT NULL CHECK(row_number>0),
 source_invoice_id TEXT,
 reasons_json TEXT NOT NULL DEFAULT '[]',
 finance_json TEXT NOT NULL DEFAULT '{}',
 excluded INTEGER NOT NULL DEFAULT 0 CHECK(excluded IN(0,1)),
 created_at TEXT NOT NULL,
 PRIMARY KEY(source_version,row_number)
);
CREATE INDEX IF NOT EXISTS idx_receivable_publication_review_invoice
 ON receivable_ledger_publication_reviews(source_invoice_id,source_version);
