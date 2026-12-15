-- KAI-35: independent, documented identity decisions. No source fuel rows,
-- legacy aliases or production assignments are rewritten by this migration.
CREATE TABLE IF NOT EXISTS fleet_fuel_identity_scopes (
  source TEXT NOT NULL CHECK(source IN ('orwii','ccs')),
  account_id TEXT NOT NULL CHECK(length(account_id) BETWEEN 1 AND 160),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
  PRIMARY KEY(source, account_id)
);

CREATE TABLE IF NOT EXISTS fleet_fuel_identity_assignments (
  id TEXT PRIMARY KEY NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('orwii','ccs')),
  account_id TEXT NOT NULL CHECK(length(account_id) BETWEEN 1 AND 160),
  external_system TEXT NOT NULL,
  external_key TEXT NOT NULL CHECK(length(external_key) BETWEEN 1 AND 160),
  target_type TEXT NOT NULL CHECK(target_type IN ('vehicle','person')),
  target_id TEXT NOT NULL CHECK(length(target_id) BETWEEN 1 AND 160),
  valid_from TEXT NOT NULL CHECK(length(valid_from)=24 AND julianday(valid_from) IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ',valid_from)=valid_from),
  valid_to TEXT CHECK(valid_to IS NULL OR (length(valid_to)=24 AND strftime('%Y-%m-%dT%H:%M:%fZ',valid_to)=valid_to AND julianday(valid_to)>julianday(valid_from))),
  evidence_id TEXT NOT NULL CHECK(length(evidence_id) BETWEEN 8 AND 2000),
  confirmed_by_user_id TEXT NOT NULL CHECK(length(confirmed_by_user_id)>0),
  confirmed_at TEXT NOT NULL,
  updated_by_user_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('confirmed','revoked')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  FOREIGN KEY(source, account_id) REFERENCES fleet_fuel_identity_scopes(source, account_id),
  CHECK((source='orwii' AND target_type='vehicle' AND external_system IN ('orwii_vehicle_id','orwii_fuel_chip'))
     OR (source='orwii' AND target_type='person' AND external_system IN ('orwii_driver_id','orwii_driver_chip'))
     OR (source='ccs' AND target_type='vehicle' AND external_system='ccs_card')),
  CHECK(external_system<>'ccs_card' OR (length(external_key)=19 AND external_key NOT GLOB '*[^0-9]*')),
  CHECK(external_system NOT IN ('orwii_fuel_chip','orwii_driver_chip') OR external_key NOT GLOB '*[^a-z0-9]*')
);
CREATE INDEX IF NOT EXISTS idx_fleet_fuel_identity_scope_key
  ON fleet_fuel_identity_assignments(source,account_id,external_system,external_key,target_type,status,valid_from);
CREATE INDEX IF NOT EXISTS idx_fleet_fuel_identity_target
  ON fleet_fuel_identity_assignments(target_type,target_id,valid_from);

-- Protect overlap in the database itself, including two concurrent writers.
-- Adjacent intervals are valid: [from,to), with the end excluded.
CREATE TRIGGER IF NOT EXISTS fleet_fuel_identity_insert_overlap
BEFORE INSERT ON fleet_fuel_identity_assignments
WHEN NEW.status='confirmed' AND EXISTS (
  SELECT 1 FROM fleet_fuel_identity_assignments old
  WHERE old.status='confirmed' AND old.source=NEW.source AND old.account_id=NEW.account_id
    AND old.external_system=NEW.external_system AND old.external_key=NEW.external_key
    AND old.target_type=NEW.target_type
    AND old.valid_from < COALESCE(NEW.valid_to,'9999-12-31T23:59:59.999Z')
    AND (old.valid_to IS NULL OR old.valid_to > NEW.valid_from)
)
BEGIN SELECT RAISE(ABORT,'fuel_identity_assignment_overlap'); END;

CREATE TRIGGER IF NOT EXISTS fleet_fuel_identity_update_overlap
BEFORE UPDATE ON fleet_fuel_identity_assignments
WHEN NEW.status='confirmed' AND EXISTS (
  SELECT 1 FROM fleet_fuel_identity_assignments old
  WHERE old.id<>NEW.id AND old.status='confirmed' AND old.source=NEW.source AND old.account_id=NEW.account_id
    AND old.external_system=NEW.external_system AND old.external_key=NEW.external_key
    AND old.target_type=NEW.target_type
    AND old.valid_from < COALESCE(NEW.valid_to,'9999-12-31T23:59:59.999Z')
    AND (old.valid_to IS NULL OR old.valid_to > NEW.valid_from)
)
BEGIN SELECT RAISE(ABORT,'fuel_identity_assignment_overlap'); END;

-- A correction cannot silently replace a target, a source key or its evidence.
-- Closing or revoking is versioned; any replacement must be a new decision.
CREATE TRIGGER IF NOT EXISTS fleet_fuel_identity_immutable_decision
BEFORE UPDATE ON fleet_fuel_identity_assignments
WHEN NEW.id<>OLD.id OR NEW.source<>OLD.source OR NEW.account_id<>OLD.account_id
 OR NEW.external_system<>OLD.external_system OR NEW.external_key<>OLD.external_key
 OR NEW.target_type<>OLD.target_type OR NEW.target_id<>OLD.target_id
 OR NEW.valid_from<>OLD.valid_from OR NEW.evidence_id<>OLD.evidence_id
 OR NEW.confirmed_by_user_id<>OLD.confirmed_by_user_id OR NEW.confirmed_at<>OLD.confirmed_at
 OR NEW.version<>OLD.version+1 OR OLD.status<>'confirmed'
 OR (OLD.valid_to IS NOT NULL AND (NEW.valid_to IS NULL OR NEW.valid_to>OLD.valid_to))
BEGIN SELECT RAISE(ABORT,'fuel_identity_decision_immutable'); END;
CREATE TRIGGER IF NOT EXISTS fleet_fuel_identity_no_delete
BEFORE DELETE ON fleet_fuel_identity_assignments
BEGIN SELECT RAISE(ABORT,'fuel_identity_history_required'); END;

CREATE TABLE IF NOT EXISTS fleet_fuel_identity_events (
  request_id TEXT PRIMARY KEY NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  source TEXT NOT NULL,
  account_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create','close','revoke')),
  actor_user_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  scope_version INTEGER NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  preview_json TEXT NOT NULL,
  FOREIGN KEY(assignment_id) REFERENCES fleet_fuel_identity_assignments(id)
);
CREATE INDEX IF NOT EXISTS idx_fleet_fuel_identity_events_assignment
  ON fleet_fuel_identity_events(assignment_id,scope_version);
CREATE TRIGGER IF NOT EXISTS fleet_fuel_identity_events_no_update
BEFORE UPDATE ON fleet_fuel_identity_events
BEGIN SELECT RAISE(ABORT,'fuel_identity_history_required'); END;
CREATE TRIGGER IF NOT EXISTS fleet_fuel_identity_events_no_delete
BEFORE DELETE ON fleet_fuel_identity_events
BEGIN SELECT RAISE(ABORT,'fuel_identity_history_required'); END;

CREATE TABLE IF NOT EXISTS fleet_fuel_identity_fence_checks (
  id TEXT PRIMARY KEY NOT NULL,
  valid INTEGER NOT NULL CHECK(valid=1)
);
