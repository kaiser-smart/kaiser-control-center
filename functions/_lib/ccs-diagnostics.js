// Only bounded, enumerated diagnostics may leave the acquisition/runtime path.
// Never preserve an Error cause, message, stack, provider response or SQL text.
const PHASES = new Set([
  'runner', 'configuration', 'heartbeat_read', 'heartbeat_write', 'recovery',
  'schedule', 'lease_acquire', 'queue_recover', 'queue_select', 'job_claim',
  'period_check', 'source_preflight', 'source_acquire', 'source_launch',
  'source_login', 'source_account', 'source_period', 'source_export',
  'source_validate', 'export_validate', 'identity_review', 'archive_write',
  'archive_readback', 'staging', 'commit', 'commit_readback', 'job_failure_write',
  'lease_release', 'runner_record'
]);
const STORAGE_PHASES = new Set([
  'heartbeat_read', 'heartbeat_write', 'recovery', 'schedule', 'lease_acquire',
  'queue_recover', 'queue_select', 'job_claim', 'period_check', 'source_preflight',
  'identity_review', 'staging', 'commit', 'commit_readback', 'job_failure_write', 'lease_release', 'runner_record'
]);
const CODES = new Set([
  'ccs_automatic_channel_not_verified', 'ccs_account_not_configured',
  'ccs_source_not_configured', 'ccs_credentials_not_configured', 'ccs_browser_not_configured',
  'ccs_mfa_required', 'ccs_captcha_required', 'ccs_authentication_failed',
  'ccs_auth_required', 'ccs_auth_failed', 'ccs_export_transport_unavailable',
  'ccs_invalid_period', 'ccs_legacy_window_requires_review', 'schema_changed',
  'account_mismatch', 'ccs_batch_requires_smaller_window', 'ccs_incomplete_export',
  'ccs_archive_unavailable', 'ccs_archive_readback_failed', 'ccs_reconciliation_limit',
  'ccs_export_outside_window', 'ccs_export_evidence_invalid', 'ccs_export_totals_mismatch',
  'net_vat_gross_mismatch', 'numeric_card_precision_unsafe', 'ccs_source_unavailable',
  'ccs_source_timeout', 'ccs_export_unavailable', 'ccs_login_unavailable',
  'ccs_sync_failed', 'ccs_runner_unavailable', 'ccs_storage_unavailable',
  'ccs_storage_schema_missing', 'ccs_storage_full', 'ccs_storage_busy',
  'ccs_staging_mismatch', 'ccs_source_contract_invalid', 'ccs_source_contract_not_verified',
  'ccs_revision_request_invalid', 'ccs_revision_conflict', 'ccs_revision_not_completed'
]);
export function ccsFailure(error, fallbackPhase = 'runner') {
  const phase = PHASES.has(error?.phase) ? error.phase : PHASES.has(fallbackPhase) ? fallbackPhase : 'runner';
  let code = CODES.has(error?.code) ? error.code : null;
  if (!code && STORAGE_PHASES.has(phase)) {
    const message = String(error?.message || '');
    code = /no such (?:table|column)|has no column named/i.test(message) ? 'ccs_storage_schema_missing'
      : /SQLITE_FULL|database or disk is full|database.*(?:maximum size|size limit)/i.test(message) ? 'ccs_storage_full'
        : /overload|SQLITE_BUSY|database is locked|too many (?:requests|concurrent)/i.test(message) ? 'ccs_storage_busy'
          : 'ccs_storage_unavailable';
  }
  return { code: code || 'ccs_runner_unavailable', phase };
}
export function ccsSanitizedError(error, phase) {
  const failure = ccsFailure(error, phase);
  return Object.assign(new Error(failure.code), failure);
}
export async function ccsPhase(phase, operation) {
  try { return await operation(); }
  catch (error) { throw ccsSanitizedError(error, phase); }
}
export function ccsSafeRunnerResult(result = {}) {
  const statuses = ['succeeded', 'already_completed', 'idle', 'busy', 'blocked', 'retry', 'failed', 'ignored'];
  const safe = { status: statuses.includes(result.status) ? result.status : 'failed' };
  if (result.code || safe.status === 'failed') Object.assign(safe, ccsFailure(result));
  for (const field of ['loaded', 'inserted', 'review']) if (Number.isSafeInteger(result[field]) && result[field] >= 0) safe[field] = result[field];
  return safe;
}
