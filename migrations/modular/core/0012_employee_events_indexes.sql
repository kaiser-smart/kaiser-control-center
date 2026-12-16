-- KAI-25: read-only employee events in DB_CORE. Apply as a normal migration;
-- the GET endpoint never creates indexes or changes personnel/absence data.
-- Keep these expressions aligned with employee-events-store.js. Normalized
-- identities and Czech approval aliases cannot use the older plain indexes.

CREATE INDEX IF NOT EXISTS idx_employee_cards_events_identity
  ON employee_cards(lower(trim(coalesce(nullif(trim(user_id), ''), id))), id);

CREATE INDEX IF NOT EXISTS idx_employee_cards_events_manager
  ON employee_cards(lower(trim(manager_id)), id);

-- Equality by scoped employee comes first; date_to skips expired history.
-- date_from remains a residual interval condition. No personal data is copied.
CREATE INDEX IF NOT EXISTS idx_absence_requests_events_approved_dates
  ON absence_requests(lower(trim(employee_id)), date_to, date_from)
  WHERE lower(replace(replace(replace(trim(type), char(769), ''), 'Á', 'a'), 'á', 'a')) IN ('vacation', 'dovolena')
    AND lower(replace(replace(replace(trim(status), char(769), ''), 'Á', 'a'), 'á', 'a')) IN ('approved', 'schvaleno');

-- Malformed approved intervals must make the scoped result incomplete, even
-- when the malformed value would be excluded by the current-day range check.
-- This small partial index avoids scanning valid historical requests for that
-- diagnostic. coalesce also handles nullable columns in historical schemas.
-- CASE must guard date() lazily: malformed tokens such as 'now' must never
-- invoke a non-deterministic date conversion during migration or later writes.
CREATE INDEX IF NOT EXISTS idx_absence_requests_events_invalid_dates
  ON absence_requests(lower(trim(employee_id)))
  WHERE lower(replace(replace(replace(trim(type), char(769), ''), 'Á', 'a'), 'á', 'a')) IN ('vacation', 'dovolena')
    AND lower(replace(replace(replace(trim(status), char(769), ''), 'Á', 'a'), 'á', 'a')) IN ('approved', 'schvaleno')
    AND NOT coalesce((CASE
      WHEN date_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
        AND date_to GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
        AND date_from >= '0001-01-01' AND date_from <= '9999-12-31'
        AND date_to >= '0001-01-01' AND date_to <= '9999-12-31'
      THEN date(date_from, '+0 days') = date_from
        AND date(date_to, '+0 days') = date_to AND date_from <= date_to
      ELSE 0 END), 0);
