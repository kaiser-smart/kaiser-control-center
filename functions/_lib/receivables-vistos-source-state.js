// Historical interrupted full imports can remain in ARCHIVE after a newer
// complete master replaces them. Keep their data and status, but do not treat
// them as active work. Incremental batches may still change the current master
// and always block until completed, regardless of age.
export async function getReceivablesPendingVistosSource(db) {
  return db.prepare(`WITH current_master AS (
    SELECT created_at FROM receivable_import_batches
    WHERE source='vistos' AND import_kind='vistos_invoice_snapshot' AND status='snapshot'
    ORDER BY created_at DESC,id DESC LIMIT 1
  )
  SELECT pending.id,pending.status,pending.import_kind,pending.created_at
  FROM receivable_import_batches AS pending
  WHERE pending.source='vistos' AND (
    (pending.import_kind='vistos_invoice_incremental'
      AND pending.status IN('incremental_loading','incremental_running','incremental_applying'))
    OR (pending.import_kind='vistos_invoice_snapshot'
      AND pending.status IN('snapshot_loading','snapshot_running','snapshot_capped')
      AND NOT EXISTS (
        SELECT 1 FROM current_master
        WHERE julianday(pending.created_at) < julianday(current_master.created_at)
      ))
  )
  ORDER BY pending.created_at DESC,pending.id DESC LIMIT 1`).first();
}
