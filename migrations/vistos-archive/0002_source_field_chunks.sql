-- Apply only to DB_VISTOS_ARCHIVE. Never apply this target-only table to DB_ARCHIVE.
-- The original nine-table logical migration manifest and all original columns stay unchanged.
CREATE TABLE IF NOT EXISTS vistos_source_field_chunks (
  record_id TEXT NOT NULL,
  installation TEXT NOT NULL,
  fields_sha256 TEXT NOT NULL CHECK(length(fields_sha256)=64),
  chunk_index INTEGER NOT NULL CHECK(chunk_index>=0 AND chunk_index<16),
  payload BLOB NOT NULL CHECK(typeof(payload)='blob' AND length(payload)>0 AND length(payload)<=262144),
  PRIMARY KEY(record_id,fields_sha256,chunk_index)
);
