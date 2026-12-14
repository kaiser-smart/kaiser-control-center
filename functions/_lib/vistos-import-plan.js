import { fingerprint, numericId } from './vistos-values.js';
import { normalizeVistosExportPage } from './vistos-export-preflight.js';

// Server-internal, bounded preparation only. No DB/R2 client, network request,
// checkpoint mutation or production route is introduced. Every argument below
// comes from the future reviewed staging adapter, never directly from an upload.
export const VISTOS_IMPORT_PLAN_LIMITS = Object.freeze({ rows: 500, seenIdentities: 10000 });
const HASH = /^[a-f0-9]{64}$/;
const ENTITY = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;
const instant = value => typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

export function vistosImportIdentity(installation, entity, sourceId) {
  if (!token(installation) || !ENTITY.test(entity || '') || !numericId(sourceId)) return null;
  // JSON framing avoids delimiter collisions and never equates different entity
  // namespaces, including Company and DirectoryWithBranch.
  return JSON.stringify([installation, entity, numericId(sourceId)]);
}

const decision = (action, reason, expected = null) => ({ action, reason, expected });

function decide(incoming, observation) {
  // A missing/failed lookup is unknown. Only an explicit successful scoped read
  // can establish absence. Insertion still needs an atomic unique-key guard.
  if (!observation || observation.scopeAndRelationsVerified !== true) {
    return decision('review', 'scope_or_relations_unverified');
  }
  if (observation.exists === false) {
    if (own(observation, 'record')) return decision('review', 'invalid_stored_observation');
    return decision('insert', 'verified_absent', { exists: false });
  }
  const stored = observation.record;
  if (observation.exists !== true || !stored || !token(stored.revision)
    || !HASH.test(stored.contentHash || '') || !HASH.test(stored.fieldSetHash || '')
    || (stored.sourceModified !== null && !instant(stored.sourceModified))) {
    return decision('review', 'stored_version_unverified');
  }
  if (stored.tombstone !== false) return decision('review', 'stored_tombstone_requires_reconciliation');
  if (stored.schemaHash !== incoming.schemaHash || stored.fieldSetHash !== incoming.fieldSetHash) {
    return decision('review', 'stored_mapping_or_columns_differ');
  }
  const expected = { exists: true, revision: stored.revision, contentHash: stored.contentHash,
    fieldSetHash: stored.fieldSetHash, schemaHash: stored.schemaHash, sourceModified: stored.sourceModified };
  if (stored.contentHash === incoming.contentHash) {
    // Hashes include the complete canonical field set and Modified; matching
    // content with inconsistent version metadata signals corrupt provenance.
    return stored.sourceModified === incoming.sourceModified
      ? decision('unchanged', 'identical_source_version', expected)
      : decision('review', 'stored_version_hash_inconsistent');
  }
  if (!incoming.sourceModified || !stored.sourceModified) {
    return decision('review', 'precise_modified_required_for_update');
  }
  const delta = Date.parse(incoming.sourceModified) - Date.parse(stored.sourceModified);
  if (delta < 0) return decision('older', 'stored_source_is_newer', expected);
  if (delta === 0) return decision('review', 'same_version_different_content');
  return decision('update', 'incoming_source_is_newer', expected);
}

/** Prepare conditional operations for one decoded file page. `observations`
 * must be produced by authorized indexed reads of the exact scoped identities.
 * A future writer must enforce each expected state AND journal/checkpoint in the
 * same database transaction. A mismatch means re-read/re-plan, never blind retry.
 * The manifest's file checksum is computed from original bytes by the trusted
 * uploader, not inferred from decoded cells or accepted as a client's approval.
 * `seenIdentities` is an indexed lookup of this page's identities in the ledger
 * of earlier pages, not the entire file ledger or this page's own retry entry.
 * It detects cross-page duplicates without loading an unbounded identity set.
 */
export async function planVistosImportPage({ payload, contract, installation, manifest,
  observations = [], seenIdentities = [] } = {}) {
  const result = { version: 'vistos-import-plan-v1', ok: false, readOnly: true,
    productionWrite: false, writeReady: false, importExecuted: false,
    batchId: null, pageId: null, planHash: null, preflight: null, records: [], errors: [],
    summary: { input: 0, insert: 0, update: 0, unchanged: 0, older: 0, review: 0 },
    policy: { conditionalWriteRequired: true, atomicJournalRequired: true,
      preserveUnmappedSource: true, deleteAbsentRecords: false,
      advanceApiCheckpoint: false, markBootstrapComplete: false } };
  if (!token(installation) || !ENTITY.test(payload?.entity || '') || !manifest
    || !HASH.test(manifest.fileSha256 || '') || !Number.isSafeInteger(manifest.pageIndex)
    || manifest.pageIndex < 0 || !Number.isSafeInteger(manifest.rowOffset) || manifest.rowOffset < 0
    || !token(manifest.scopeRevision) || !Array.isArray(observations)
    || !Array.isArray(seenIdentities) || observations.length > VISTOS_IMPORT_PLAN_LIMITS.rows
    || seenIdentities.length > VISTOS_IMPORT_PLAN_LIMITS.seenIdentities) {
    result.errors.push('invalid_trusted_staging_context');
    return result;
  }
  const normalized = await normalizeVistosExportPage(payload, contract,
    { maxRows: VISTOS_IMPORT_PLAN_LIMITS.rows, maxIssues: 100 });
  result.preflight = normalized.preflight;
  if (!normalized.preflight.ok) { result.errors.push('export_preflight_failed'); return result; }
  // Hash all mapping semantics, including field types, currency and time zone,
  // rather than trusting a revision label to imply equivalent normalization.
  const schemaHash = await fingerprint(contract);
  result.batchId = await fingerprint({ installation, entity: payload.entity,
    fileSha256: manifest.fileSha256, schemaHash, scopeRevision: manifest.scopeRevision });
  result.pageId = await fingerprint({ batchId: result.batchId,
    pageIndex: manifest.pageIndex, rowOffset: manifest.rowOffset, auditHash: result.preflight.auditHash });
  const incomingKeys = new Set(normalized.records.map(row => vistosImportIdentity(installation, payload.entity, row.sourceId)));
  const byKey = new Map(), seen = new Set();
  for (const observation of observations) {
    const key = vistosImportIdentity(observation?.installation, observation?.entity, observation?.sourceId);
    if (!key || !incomingKeys.has(key) || byKey.has(key)) result.errors.push('invalid_or_duplicate_scoped_observation');
    else byKey.set(key, observation);
  }
  for (const identity of seenIdentities) {
    const key = vistosImportIdentity(identity?.installation, identity?.entity, identity?.sourceId);
    if (!key || identity.installation !== installation || identity.entity !== payload.entity || seen.has(key)) {
      result.errors.push('invalid_prior_page_identity_ledger');
    } else seen.add(key);
  }
  if (result.errors.length) return result;
  const schemaRoles = new Map(contract.fields.map(field => [field.key, field]));
  for (const row of normalized.records) {
    const key = vistosImportIdentity(installation, payload.entity, row.sourceId);
    const fieldSet = Object.keys(row.fields).sort();
    const incoming = { identity: { installation, entity: payload.entity, sourceId: row.sourceId },
      rowNumber: manifest.rowOffset + row.rowNumber, sourceModified: row.sourceModified,
      schemaHash, fieldSetHash: await fingerprint(fieldSet), contentHash: await fingerprint(row.fields),
      fields: row.fields };
    let plan;
    if (seen.has(key)) plan = decision('review', 'duplicate_identity_across_file_pages');
    else if (row.unresolvedReference || fieldSet.some(field => schemaRoles.get(field)?.type === 'reference_label')) {
      plan = decision('review', 'reference_label_requires_api_identity');
    } else if (result.preflight.unmappedColumns.length) plan = decision('review', 'unmapped_source_columns_require_staging');
    else plan = decide(incoming, byKey.get(key));
    result.records.push({ ...incoming, ...plan });
    result.summary.input += 1;
    result.summary[plan.action] += 1;
  }
  result.planHash = await fingerprint({ pageId: result.pageId, records: result.records });
  result.ok = result.summary.review === 0;
  return result;
}
