-- The detail queue repeatedly scanned ~286k archive rows and sorted them.
-- Match its predicate/order so mailbox archive upserts share a smaller workload.
CREATE INDEX IF NOT EXISTS idx_vistos_source_records_pending_detail
  ON vistos_source_records(installation, COALESCE(detail_at,''), received_at DESC)
  WHERE entity IN ('ServiceList','ServiceListItem')
    AND (detail_at IS NULL OR detail_at<source_modified);
