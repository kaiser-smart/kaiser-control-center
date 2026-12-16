-- KAI-35: detect every committed transaction change across report/export pages.
-- Apply to DB_ARCHIVE before deploying the read model. Source data is unchanged.
CREATE TABLE IF NOT EXISTS fleet_orwii_fuel_revision (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0)
);
INSERT OR IGNORE INTO fleet_orwii_fuel_revision(id, revision) VALUES(1, 0);
CREATE TRIGGER IF NOT EXISTS fleet_orwii_fuel_revision_insert
AFTER INSERT ON fleet_orwii_fuel_transactions BEGIN
  UPDATE fleet_orwii_fuel_revision SET revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS fleet_orwii_fuel_revision_update
AFTER UPDATE ON fleet_orwii_fuel_transactions BEGIN
  UPDATE fleet_orwii_fuel_revision SET revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS fleet_orwii_fuel_revision_delete
AFTER DELETE ON fleet_orwii_fuel_transactions BEGIN
  UPDATE fleet_orwii_fuel_revision SET revision = revision + 1 WHERE id = 1;
END;
