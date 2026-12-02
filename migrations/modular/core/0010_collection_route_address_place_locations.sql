CREATE TABLE IF NOT EXISTS collection_route_address_place_locations (
  address_key TEXT PRIMARY KEY,
  source_address TEXT NOT NULL,
  status TEXT NOT NULL,
  latitude REAL,
  longitude REAL,
  provider_id TEXT NOT NULL DEFAULT '',
  matched_address TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  CHECK (status <> 'matched' OR (latitude IS NOT NULL AND longitude IS NOT NULL))
);
