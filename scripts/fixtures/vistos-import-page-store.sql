-- Isolated synthetic test schema only. Not a deployment migration.
CREATE TABLE prototype_import_batches (
 batch_id TEXT PRIMARY KEY NOT NULL, installation TEXT NOT NULL, entity TEXT NOT NULL,
 next_page INTEGER NOT NULL DEFAULT 0, row_offset INTEGER NOT NULL DEFAULT 0,
 lease_owner TEXT, lease_until TEXT, fence INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE prototype_import_records (
 identity TEXT PRIMARY KEY NOT NULL, revision TEXT NOT NULL,
 content_hash TEXT NOT NULL, schema_hash TEXT NOT NULL, field_set_hash TEXT NOT NULL,
 source_modified TEXT, tombstone INTEGER NOT NULL DEFAULT 0,
 fields_json TEXT NOT NULL CHECK(json_valid(fields_json))
);
CREATE TABLE prototype_import_pages (
 page_id TEXT PRIMARY KEY NOT NULL, batch_id TEXT NOT NULL, plan_hash TEXT NOT NULL,
 page_index INTEGER NOT NULL, row_offset INTEGER NOT NULL, next_offset INTEGER NOT NULL,
 summary_json TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0,
 UNIQUE(batch_id,page_index)
);
CREATE TABLE prototype_import_seen (
 batch_id TEXT NOT NULL, identity TEXT NOT NULL, page_id TEXT NOT NULL,
 action TEXT NOT NULL, PRIMARY KEY(batch_id,identity)
);
