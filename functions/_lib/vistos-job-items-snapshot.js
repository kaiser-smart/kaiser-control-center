// Read count, rows and coverage in one physical D1 batch, so a concurrent
// committed refresh cannot mix two comparison generations in one response.
export async function readJobItemsSnapshot(scope,job,{page=1,pageSize=100}={}) {
  const values=[scope.installation,job.source_id,...scope.companies];
  const where="r.entity='ServiceListItem' AND r.installation=? AND r.parent_id=? AND r.company_id IN ("+scope.companies.map(()=>'?')+")";
  const from="FROM vistos_source_records r LEFT JOIN vistos_sync_checkpoints c ON c.installation=r.installation AND c.entity='ServiceListItem' AND c.mode='parent:'||r.parent_id";
  const valid="c.status='compared' AND COALESCE(json_extract(c.comparison_json,'$.parentFingerprint'),'')=? AND c.offset=c.expected_count AND c.expected_count=(SELECT COUNT(*) FROM vistos_sync_seen proof WHERE proof.checkpoint_id=c.id AND proof.generation=c.generation)";
  const observed="EXISTS(SELECT 1 FROM vistos_sync_seen seen WHERE seen.checkpoint_id=c.id AND seen.generation=c.generation AND seen.source_id=r.source_id)";
  const visible="(COALESCE(("+valid+"),0)=0 OR "+observed+")";
  const [counts,records,checkpoints]=await scope.db.batch([
    scope.db.prepare(`SELECT COUNT(*) AS stored_total,COALESCE(SUM(CASE WHEN ${visible} THEN 1 ELSE 0 END),0) AS total ${from} WHERE ${where}`).bind(job.fingerprint,...values),
    scope.db.prepare(`SELECT r.* ${from} WHERE ${where} AND ${visible} ORDER BY r.source_id,r.id LIMIT ? OFFSET ?`).bind(...values,job.fingerprint,pageSize,(page-1)*pageSize),
    scope.db.prepare("SELECT c.status,c.offset,c.expected_count,c.comparison_json,(SELECT COUNT(*) FROM vistos_sync_seen seen WHERE seen.checkpoint_id=c.id AND seen.generation=c.generation) AS seen_count FROM vistos_sync_checkpoints c WHERE installation=? AND entity='ServiceListItem' AND mode=?").bind(scope.installation,'parent:'+job.source_id)
  ]);
  const count=counts.results[0],coverage=checkpoints.results[0];
  const compared=coverage?.status==='compared'&&JSON.parse(coverage.comparison_json||'null')?.parentFingerprint===job.fingerprint
    &&coverage.expected_count!==null&&coverage.offset===coverage.expected_count&&coverage.seen_count===coverage.expected_count;
  const partial=!compared||count.total!==coverage.expected_count;
  return {items:records.results||[],total:count.total,partial,
    retainedOutsideComparison:compared?count.stored_total-count.total:0};
}
