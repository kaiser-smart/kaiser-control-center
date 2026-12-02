-- Avoid full-table scans competing with data-box archive writes.
CREATE INDEX IF NOT EXISTS idx_vehicle_tracking_gps_points_recorded_at
  ON vehicle_tracking_gps_points(recorded_at);
CREATE INDEX IF NOT EXISTS idx_vistos_evidence_events_pending_created
  ON vistos_evidence_events(created_at) WHERE delivered_at IS NULL;
