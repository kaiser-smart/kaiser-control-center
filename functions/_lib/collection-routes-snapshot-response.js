// Internal Worker -> Pages transport. No retries: an interrupted POST may already
// have persisted/published a snapshot. The next normal cron slot stays unchanged.
const BLOCKED_CODES = new Set([
  'collection_routes_refresh_capacity_blocked', 'collection_routes_refresh_payload_limit',
  'collection_routes_refresh_capacity_unverified', 'collection_routes_refresh_target_full',
]);
const SAFE_CODES = new Set([...BLOCKED_CODES,
  'collection_routes_runner_unauthorized', 'collection_routes_internal_preview_failed',
  'collection_routes_store_failed', 'database_binding_missing',
]);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const batchId = value => typeof value === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value);

function failure(errorCode, { httpStatus = null, blocked = false, outcomeUncertain = true } = {}) {
  return { ok: false, status: blocked ? 'blocked' : 'error', errorCode, httpStatus, outcomeUncertain,
    message: blocked
      ? 'Obnova snímku smluv je blokovaná konfigurací nebo kapacitní ochranou.'
      : `Interní obnova snímku smluv selhala${httpStatus ? ` (HTTP ${httpStatus})` : ''}. Výsledek zápisu je třeba ověřit; okamžité opakování se nespouští.` };
}

// Project only scheduler metadata. Never forward preview rows, raw server
// messages, HTML, headers, provider credentials or arbitrary upstream error codes.
export function classifyCollectionSnapshotResponse(payload, httpStatus) {
  if (!Number.isSafeInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) {
    return failure('collection_routes_pages_snapshot_invalid_response');
  }
  if (httpStatus < 200 || httpStatus >= 300) {
    const code = object(payload) && SAFE_CODES.has(payload.code) ? payload.code
      : `collection_routes_pages_snapshot_http_${httpStatus}`;
    const blocked = httpStatus === 503 && BLOCKED_CODES.has(code);
    return failure(code, { httpStatus, blocked, outcomeUncertain: !blocked });
  }
  if (object(payload) && 'preview' in payload && !object(payload.preview)) {
    return failure('collection_routes_pages_snapshot_invalid_response', { httpStatus });
  }
  const preview = object(payload?.preview) ? payload.preview : payload;
  if (!object(preview) || !['ready', 'waiting', 'not_configured'].includes(preview.apiStatus)
    || object(payload) && payload !== preview && payload.apiStatus !== undefined && payload.apiStatus !== preview.apiStatus) {
    return failure('collection_routes_pages_snapshot_invalid_response', { httpStatus });
  }
  if (preview.apiStatus === 'not_configured') {
    return failure('vistos_api_not_configured', { httpStatus, blocked: true, outcomeUncertain: false });
  }
  if (preview.apiStatus === 'waiting') {
    return { ok: true, httpStatus, preview: { apiStatus: 'waiting', summary: {}, batch: {} } };
  }
  const { batch, summary } = preview;
  if (!object(batch) || !object(summary) || !batchId(batch.id)
    || batch.apiStatus !== 'ready' || batch.source !== 'vistos' || batch.sourceMode !== 'vistos-komunal-preview'
    || !count(batch.rowCount) || batch.rowCount > 10000 || !count(summary.rowCount)
    || summary.rowCount !== batch.rowCount || !count(summary.issueCount)) {
    return failure('collection_routes_pages_snapshot_invalid_response', { httpStatus });
  }
  return { ok: true, httpStatus, preview: { apiStatus: 'ready',
    batch: { id: batch.id, rowCount: batch.rowCount },
    summary: { rowCount: summary.rowCount, issueCount: summary.issueCount } } };
}

export async function fetchCollectionRoutesSnapshot(env, scheduledAt, runner) {
  const token = String(env?.COLLECTION_ROUTES_RUNNER_TOKEN || '').trim();
  if (!token) return failure('collection_routes_runner_token_missing', { blocked: true, outcomeUncertain: false });
  const base = String(env?.APP_BASE_URL || 'https://smart-odpady.ai').trim().replace(/\/+$/, '');
  let response;
  try {
    response = await fetch(`${base}/api/collection-routes/vistos/kommunal-preview-internal`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduledAt, runner })
    });
  } catch {
    return failure('collection_routes_pages_snapshot_transport_failed');
  }
  let payload;
  try { payload = await response.json(); }
  catch { payload = null; }
  return classifyCollectionSnapshotResponse(payload, response.status);
}
