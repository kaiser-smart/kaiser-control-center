import { getArchiveDatabase, getCoreDatabase } from './databases.js';
import { hasPermission } from '../../src/permissions.js';
import { numericId } from './vistos-values.js';
import { assertVistosInstallation } from './vistos-integration-store.js';
import { getReceivablesFinanceReferenceOptions } from './receivables-finance-references.js';
import { invoiceAmounts, invoiceFlags, invoiceQuality, VISTOS_INVOICE_FINANCE_CONTRACT } from './receivables-invoice-finance.js';
import { getReceivablesLedgerPublicationStatus } from './receivables-ledger-sync.js';
import { VistosModuleError, vistosModuleCell, VISTOS_MODULE_LIMITS } from './vistos-module-live.js';

const MAX_PAGE_BYTES = 1_000_000;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const parse = value => { try { const result = JSON.parse(value || '{}'); return record(result) ? result : {}; } catch { return {}; } };
const fail = (code, message, status = 503) => { throw new VistosModuleError(code, message, status); };

function allowed(scope, contract) {
  return scope?.rights?.finance === true && hasPermission(scope.user, 'receivables', 'view') && hasPermission(scope.user, 'vistos', 'view')
    && scope.installation === contract?.installation && Array.isArray(scope.companies)
    && Array.isArray(contract.companyIds) && contract.companyIds.length > 0 && contract.companyIds.length <= 50
    && contract.companyIds.every(id => scope.companies.includes(String(id)));
}
function unavailable(code, message) {
  return { metadata: { mode: 'existing', label: 'Evidence faktur ve Smart', available: false, count: null,
    countVerified: false, countObservedAt: null, provider: 'vistos', nativeModule: 'receivables', sourceEntity: 'InvoiceIssued',
    completeness: 'partial', healthStatus: 'blocked', stale: true, sourceUpdatedAt: null,
    scopeDescription: 'Faktury promítnuté z ověřeného zdroje Vistos do Pohledávek.', error: { code, message } }, context: null };
}

// Reuse the current receivables projection. The publication's counters are
// historical progress, not the current count of readable rows. The selected
// batch must independently prove its provider, import kind and entity.
export async function readVistosExistingInvoiceState(env, scope, contract) {
  if (!allowed(scope, contract)) return unavailable('vistos_existing_scope_unverified', 'Existující evidence vyžaduje oprávnění k Pohledávkám a celý firemní rozsah.');
  try { assertVistosInstallation(env, contract); }
  catch { return unavailable('vistos_installation_unverified', 'Zdroj nemá potvrzenou instalaci.'); }
  const core = getCoreDatabase(env, { required: false }), archive = getArchiveDatabase(env, { required: false });
  if (!core || !archive) return unavailable('vistos_existing_source_unavailable', 'Existující evidence faktur nyní není dostupná.');
  try {
    const publication = await core.prepare(`SELECT source_batch_id,source_version,published_source_version,status,
      source_synced_through,published_source_synced_through,published_at,updated_at
      FROM receivable_ledger_publications WHERE id='vistos'`).first();
    if (!publication?.source_batch_id) return unavailable('vistos_existing_source_missing', 'Publikovaná evidence faktur zatím nebyla doložena.');
    const batch = await archive.prepare(`SELECT id,source,import_kind,status,updated_at,
      COALESCE(json_extract(parser_summary_json,'$.invoiceEntity'),json_extract(raw_payload,'$.invoiceEntity')) AS source_entity
      FROM receivable_import_batches WHERE id=? AND source='vistos' AND import_kind='vistos_invoice_snapshot' AND status='snapshot'`)
      .bind(publication.source_batch_id).first();
    if (!batch || batch.source_entity !== 'InvoiceIssued') return unavailable('vistos_existing_provenance_unverified', 'Původ existující evidence faktur nelze potvrdit.');
    const result = await core.prepare('SELECT COUNT(*) AS count FROM receivable_invoices WHERE source_snapshot_batch_id=?').bind(batch.id).first();
    const count = Number(result?.count);
    if (!Number.isSafeInteger(count) || count < 0) return unavailable('vistos_existing_count_unverified', 'Počet faktur v existující evidenci nelze potvrdit.');
    // The publication's two saved versions can agree while the source snapshot
    // has advanced. The native status reader also checks the latest snapshot,
    // dictionaries and pending incremental work; it performs no publication.
    let nativePublication = null;
    try { nativePublication = await getReceivablesLedgerPublicationStatus(env); } catch { /* Freshness remains unverified. */ }
    const stale = nativePublication?.stale !== false || nativePublication.sourceBatchId !== batch.id;
    const metadata = { mode: 'existing', label: 'Evidence faktur ve Smart', available: true, count,
      countVerified: true, countObservedAt: new Date().toISOString(), provider: 'vistos', nativeModule: 'receivables', sourceEntity: 'InvoiceIssued',
      completeness: 'partial', healthStatus: 'partial', stale, sourceUpdatedAt: batch.updated_at || null,
      projectionUpdatedAt: publication.updated_at || null, publishedAt: publication.published_at || null,
      sourceSyncedThrough: publication.source_synced_through || null,
      publishedSourceSyncedThrough: publication.published_source_synced_through || null,
      nativeStatus: nativePublication?.status || publication.status,
      scopeDescription: stale ? 'Faktury promítnuté do Pohledávek. Průběžná publikace; část údajů může být starší.'
        : 'Faktury promítnuté z Vistosu do Pohledávek. Tento výběr nepotvrzuje úplnost historie.', error: null };
    return { metadata, context: { core, batchId: batch.id, installation: scope.installation } };
  } catch {
    return unavailable('vistos_existing_source_unavailable', 'Existující evidence faktur nyní nelze bezpečně načíst.');
  }
}

function invoiceProjection(row, columns, financeOptions) {
  const id = numericId(row.visto_invoice_id), payload = parse(row.raw_payload);
  // Empty raw evidence deliberately blocks old normalized zero defaults.
  const raw = record(payload.raw) ? payload.raw : {};
  if (!id || [raw.Id, payload.vistoInvoiceId, payload.invoiceId].some(value => value != null && numericId(value) !== id)) {
    fail('vistos_existing_identity_unverified', 'Existující evidence nepotvrdila zdrojové ID faktury.');
  }
  const invoice = { ...payload, raw, vistoInvoiceId: id };
  const amounts = invoiceAmounts(invoice, { ...financeOptions, sourceContract: VISTOS_INVOICE_FINANCE_CONTRACT });
  const savedFlags = (() => { try { return JSON.parse(row.data_quality_flags_json || '[]'); } catch { return []; } })();
  const flags = invoiceFlags({ issueCode: Array.isArray(savedFlags) && savedFlags.includes('SOURCE_DETAIL_UNAVAILABLE') ? 'SOURCE_DETAIL_UNAVAILABLE' : '' }, invoice, amounts);
  const quality = invoiceQuality(flags, amounts.quality);
  // Missing document metadata keeps the row in review but does not invalidate
  // independently preserved, consistent monetary evidence. Source/detail or
  // financial uncertainty still blocks these values, as before.
  const metadataOnlyFlags = ['MISSING_DUE_DATE', 'MISSING_INVOICE_NUMBER', 'MISSING_VARIABLE_SYMBOL'];
  const safeAmounts = quality.amountsKnown && !quality.contradictory
    && quality.blockingFlags.every(flag => metadataOnlyFlags.includes(flag));
  const exactAmount = (key, sourceField) => {
    const evidence = amounts.evidence[key];
    if (!safeAmounts || evidence.field !== sourceField) return null;
    if (evidence.state === 'null_no_recorded_payment') return '0';
    // Display preserved source evidence, never turn a computed remainder or a
    // legacy CORE zero into the source's RemainToPay/PriceWithTax field.
    return evidence.state === 'known' && evidence.field && ['string','number'].includes(typeof raw[evidence.field])
      ? String(raw[evidence.field]) : null;
  };
  const projected = { ...raw, Id: id, InvoiceNumber: raw.InvoiceNumber ?? row.invoice_number,
    PriceWithTax: exactAmount('totalAmount', 'PriceWithTax'), AmountPaid: exactAmount('paidAmount', 'AmountPaid'),
    RemainToPay: exactAmount('openAmount', 'RemainToPay') };
  return { id, values: Object.fromEntries(columns.map(field => [field.key, vistosModuleCell(projected, field)])),
    quality: { status: quality.status, amountsKnown: Boolean(quality.amountsKnown), contradictory: Boolean(quality.contradictory), flags: quality.flags },
    sourceModifiedAt: typeof raw.Modified === 'string' ? raw.Modified : null, projectionUpdatedAt: row.updated_at || null };
}

export async function readVistosExistingInvoicePage(env, scope, contract, definition, query, state) {
  if (!allowed(scope, contract)) fail('vistos_existing_scope_unverified', 'Pro tuto existující evidenci nemáte potřebný firemní rozsah nebo oprávnění.', 403);
  try { assertVistosInstallation(env, contract); }
  catch { fail('vistos_installation_unverified', 'Zdroj nemá potvrzenou instalaci.'); }
  if (definition.entity !== 'InvoiceIssued' || !state?.metadata?.available || state.context?.installation !== scope.installation) {
    fail('vistos_existing_source_unavailable', 'Existující evidence faktur nyní není dostupná.');
  }
  if (!query || !Number.isSafeInteger(query.pageSize) || query.pageSize < 1 || query.pageSize > VISTOS_MODULE_LIMITS.pageSize
    || !Number.isSafeInteger(query.page) || query.page < 1 || !Number.isSafeInteger(query.offset)
    || query.offset !== (query.page - 1) * query.pageSize || query.offset > VISTOS_MODULE_LIMITS.maxOffset
    || query.id && (query.id !== numericId(query.id) || query.page !== 1)
    || !Array.isArray(query.columns) || query.columns.length > 30
    || new Set(query.columns.map(column => column.key)).size !== query.columns.length
    || query.columns.some(column => !definition.columns.some(known => known.key === column.key && known.type === column.type))) {
    fail('vistos_module_query_invalid', 'Neplatný rozsah nebo sloupce seznamu.', 400);
  }
  const { core, batchId } = state.context;
  const where = `source_snapshot_batch_id=?${query.id ? " AND visto_invoice_id IS NOT NULL AND visto_invoice_id<>'' AND visto_invoice_id=?" : ''}`;
  const values = [batchId, ...(query.id ? [query.id] : [])];
  // Both reads share a CORE snapshot. The source-batch index bounds the scan;
  // hydration is limited by the requested page and UTF-8 bytes before return.
  const result = await core.batch([
    core.prepare(`SELECT COUNT(*) AS count FROM receivable_invoices WHERE ${where}`).bind(...values),
    core.prepare(`WITH bounded AS (SELECT id,customer_id,issue_date,visto_invoice_id,invoice_number,raw_payload,data_quality_flags_json,updated_at,
        length(CAST(COALESCE(raw_payload,'') AS BLOB))+length(CAST(COALESCE(data_quality_flags_json,'') AS BLOB))+256 AS bytes
        FROM receivable_invoices WHERE ${where} ORDER BY customer_id,issue_date,id LIMIT ? OFFSET ?),
      sized AS (SELECT *,SUM(bytes) OVER (ORDER BY customer_id,issue_date,id) AS running_bytes FROM bounded)
      SELECT visto_invoice_id,invoice_number,raw_payload,data_quality_flags_json,updated_at FROM sized
        WHERE running_bytes<=? ORDER BY customer_id,issue_date,id`).bind(...values, query.pageSize, query.offset, MAX_PAGE_BYTES)
  ]);
  const total = Number(result[0]?.results?.[0]?.count), records = result[1]?.results || [];
  if (!Number.isSafeInteger(total) || total < 0) fail('vistos_existing_count_unverified', 'Počet faktur nelze potvrdit.');
  if (query.page > 1 && query.offset >= total) fail('vistos_module_page_out_of_range', 'Stránka již neexistuje. Vraťte se na první.', 409);
  if (records.length !== Math.max(0, Math.min(query.pageSize, total - query.offset))) fail('vistos_existing_page_too_large', 'Údaje překročily velikost bezpečné stránky. Zmenšete počet řádků.', 413);
  const financeOptions = await getReceivablesFinanceReferenceOptions(env);
  const rows = records.map(row => invoiceProjection(row, query.columns, financeOptions));
  if (new Set(rows.map(row => row.id)).size !== rows.length || query.id && (total > 1 || rows.some(row => row.id !== query.id))) {
    fail('vistos_existing_identity_unverified', 'Existující evidence nepotvrdila jednoznačná zdrojová ID.');
  }
  return { entity: definition.entity, status: total ? 'ready' : 'empty', readOnly: true, writesBusinessData: false,
    columns: query.columns.map(({key,label,type}) => ({key,label,type})), rows,
    pagination: { page: query.page, pageSize: query.pageSize, total, returned: rows.length,
      hasNext: query.offset + rows.length < total, hasPrevious: query.page > 1 },
    source: { ...state.metadata, entity: definition.entity, mode: 'existing', count: total, totalRecords: total,
      countObservedAt: new Date().toISOString(), loadedAt: new Date().toISOString(),
      countVerified: true, orderVerified: true, filterVerified: true, snapshotIsolationVerified: true },
    capabilities: { write: false, globalSearch: false } };
}
