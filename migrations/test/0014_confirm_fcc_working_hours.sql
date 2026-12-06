-- Owner-confirmed FCC reception hours; preserve all other TEST operational settings.
UPDATE collection_route_here_settings
SET config_json = json_set(config_json,
  '$.dumpSites[' || (SELECT key FROM json_each(config_json, '$.dumpSites') WHERE json_extract(value, '$.id') = 'fcc-brno' LIMIT 1) || '].openingHours',
  'Po–Pá 06:00–14:00; soboty, neděle a české svátky zavřeno.',
  '$.dumpSites[' || (SELECT key FROM json_each(config_json, '$.dumpSites') WHERE json_extract(value, '$.id') = 'fcc-brno' LIMIT 1) || '].operatingSchedule',
  json('{"id":"fcc-brno","opensAt":"06:00","closesAt":"14:00","timezone":"Europe/Prague","weekdays":[1,2,3,4,5],"closedOnCzechHolidays":true,"confirmedBy":"owner","confirmedOn":"2026-12-06"}')),
updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE scope = 'test'
AND EXISTS (SELECT 1 FROM json_each(config_json, '$.dumpSites') WHERE json_extract(value, '$.id') = 'fcc-brno');
