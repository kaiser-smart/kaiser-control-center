-- Isolated one-shot test controller only; not a production migration.
CREATE TABLE isolated_protocol_control(
 id TEXT PRIMARY KEY NOT NULL,scope TEXT NOT NULL,status TEXT NOT NULL,
 started_at TEXT,finished_at TEXT,report_json TEXT
);
