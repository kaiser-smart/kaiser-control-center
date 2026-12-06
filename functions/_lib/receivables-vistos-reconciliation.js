import { getArchiveDatabase, getCoreDatabase } from './databases.js';
import { loginVistosExecute, getVistosPage, getVistosById, getVistosSchemaEntity, executeVistosSession, extractVistosRows } from './vistos-execute-client.js';
import { mapReceivablesVistosInvoice } from './receivables-vistos-preview.js';
import { invoiceStatus, VISTOS_INVOICE_FINANCE_CONTRACT } from './receivables-invoice-finance.js';
import { withReceivablesVistosInvoiceSnapshotLease } from './receivables-vistos-invoice-snapshot.js';
import { persistReceivablesFinanceReferences, receivablesFinanceReferenceOptions } from './receivables-finance-references.js';

const KIND = 'vistos_invoice_reconciliation';
const PREFIX = 'receivable-vistos-reconciliation-';
const ORDER = [{ ColumnName: 'Id', Direction: 'asc' }];
const OPEN_FILTER = { IsPaid: false };
const CORE_OPEN = "(open_amount > 0 OR status NOT IN ('paid','overpaid','cancelled'))";
const DATABASE_PHASES = new Set(['master_checks', 'core_checks', 'compare', 'merge', 'verify_core_checks']);
const DATABASE_RUN_BUDGET_MS = 20000;
const FIELDS = ['Id', 'InvoiceNumber', 'BankReference2', 'Customer_FK', 'CustomerBranch_FK', 'CustomerManager_FK', 'CustomerName',
  'CustomerRegNumber', 'CustomerVatNumber', 'IssuedDate', 'DueDate', 'PriceWithTax', 'AmountPaid', 'RemainToPay', 'IsPaid',
  'Currency_FK', 'Status_FK', 'Type_FK', 'Created', 'Modified'];
const HOLDS = new Set(['disputed', 'legal_handoff', 'insolvency_hold']);
const now = () => new Date().toISOString();
const clean = value => String(value ?? '').trim();
const parse = (value, fallback = {}) => { try { return JSON.parse(value); } catch { return fallback; } };
const rowsOf = result => result?.results || [];
const bounded = (value, fallback, min, max) => Number.isFinite(Number(value)) && Number(value) >= min ? Math.min(max, Math.floor(Number(value))) : fallback;
const readEnv = env => ({ ...env, VISTOS_EXACT_DECIMALS: true, syncRequestDeadline: Math.min(env.syncRequestDeadline || Infinity, Date.now() + 85000) });
const bool = value => value === true || value === 1 || value === 'true' || value === '1' ? true : value === false || value === 0 || value === 'false' || value === '0' ? false : null;
const safeCode = error => /^[a-z0-9_]+$/.test(error?.code || '') ? error.code : 'receivables_reconciliation_unavailable';
const sourceId = value => /^\d+$/.test(clean(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? String(Number(value)) : null;
const ids = rows => rows.map(row => sourceId(row.Id));
const ascending = rows => ids(rows).every((id, index, all) => id !== null && (index === 0 || Number(id) > Number(all[index - 1])));
const explicitCounts = page => Boolean(page?.countEvidence?.totalReported && page?.countEvidence?.filteredReported && Number.isSafeInteger(page.total) && Number.isSafeInteger(page.filtered) && page.total >= page.filtered && page.filtered >= 0);

export class ReceivablesReconciliationError extends Error {
  constructor(message, status = 400, code = 'receivables_reconciliation_error', restartRequired = false) {
    super(message); this.name = 'ReceivablesReconciliationError'; this.status = status; this.code = code; this.restartRequired = restartRequired;
  }
}
function fail(code, message, restart = false, status = 409) { throw new ReceivablesReconciliationError(message, status, code, restart); }
function schemaColumns(payload) {
  const found = new Map();
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (typeof value.ColumnName === 'string') found.set(value.ColumnName, value);
    for (const key of ['data', 'Data', 'Columns', 'columns', 'Fields', 'fields', 'Items', 'items']) visit(value[key]);
  }
  visit(payload); return [...found.values()];
}
function project(row) {
  return Object.fromEntries(Object.keys(row || {}).sort().filter(key => FIELDS.some(field => key === field || key.startsWith(field + '_') || key.startsWith(field + '.'))).map(key => [key, row[key]]));
}

export function normalizeInvoiceDictionary(field, reference, rows, observedAt = now()) {
  const base = { field, reference, observedAt, status: 'unverified', count: rows?.length || 0 };
  if (!['Currency_FK', 'Status_FK'].includes(field) || !reference || !Array.isArray(rows) || !rows.length || rows.length > 2000) return { ...base, reason: 'dictionary_empty_or_incomplete' };
  const codeById = {}, labelById = {}, seen = new Set();
  const knownCurrencies = new Set(typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('currency') : ['CZK', 'EUR', 'USD', 'GBP', 'PLN', 'CHF', 'HUF']);
  for (const row of rows) {
    const referenceId = clean(row.Id ?? row.Value);
    const id = /^-?\d+$/.test(referenceId) && Number.isSafeInteger(Number(referenceId)) ? String(Number(referenceId)) : null;
    if (!id || seen.has(id)) return { ...base, reason: 'dictionary_id_ambiguous' };
    seen.add(id);
    const labels = ['Code', 'CurrencyCode', 'ISOCode', 'IsoCode', 'Description', 'CaptionDisplay', 'Caption', 'Name'].map(key => clean(row[key])).filter(Boolean);
    const label = ['CaptionDisplay', 'Description', 'Caption', 'Name', 'Code'].map(key => clean(row[key])).find(value => value && !/^-?\d+$/.test(value));
    if (field === 'Currency_FK') {
      const codes = [...new Set(labels.map(value => value.toUpperCase()).filter(value => /^[A-Z]{3}$/.test(value) && knownCurrencies.has(value)))];
      if (codes.length !== 1) return { ...base, reason: 'currency_code_unverified' };
      codeById[id] = codes[0];
    } else {
      if (!label) return { ...base, reason: 'status_caption_unverified' };
      labelById[id] = label;
    }
  }
  return { ...base, status: 'verified', revision: crypto.randomUUID(), ...(field === 'Currency_FK' ? { codeById } : { labelById }) };
}

async function dictionary(env, session, column, field) {
  const enumType = clean(column?.EnumType), entityName = clean(column?.EntityNameType_FK);
  const reference = enumType ? { kind: 'enumeration', name: enumType } : entityName ? { kind: 'entity', name: entityName } : null;
  if (!reference || !/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(reference.name)) return { field, reference: null, schemaReferenceObserved: true, status: 'unverified', reason: 'schema_reference_missing' };
  try {
    let rows;
    if (reference.kind === 'enumeration') {
      const result = await executeVistosSession(env, session, 'GetEnumerationParam', { EnumerationType: reference.name, ParentValue: null, FilterText: null });
      const data = result.body?.data;
      if (data?.Type && data.Type !== reference.name) return { field, reference, status: 'unverified', reason: 'dictionary_type_mismatch' };
      rows = Array.isArray(data?.Items) ? data.Items : extractVistosRows(result.body);
    } else {
      const columns = schemaColumns(await getVistosSchemaEntity(env, session, reference.name)).map(item => item.ColumnName);
      const fields = ['Id', 'Code', 'CurrencyCode', 'ISOCode', 'IsoCode', 'Description', 'CaptionDisplay', 'Caption', 'Name'].filter(name => columns.includes(name));
      if (!fields.includes('Id') || fields.length < 2) return { field, reference, status: 'unverified', reason: 'dictionary_schema_unverified' };
      rows = []; let expected = null;
      do {
        const page = await getVistosPage(env, session, reference.name, fields, null, rows.length, 200, { order: ORDER });
        if (!explicitCounts(page) || page.filtered > 2000 || (expected !== null && expected !== page.filtered) || page.rows.length !== Math.min(200, page.filtered - rows.length) || !ascending([...rows.slice(-1), ...page.rows])) return { field, reference, status: 'unverified', reason: 'dictionary_incomplete' };
        expected = page.filtered; rows.push(...page.rows);
      } while (rows.length < expected);
    }
    return normalizeInvoiceDictionary(field, reference, rows);
  } catch (error) { return { field, reference, status: 'unverified', reason: safeCode(error) }; }
}

async function pageEvidence(env, session, fields, filter) {
  const first = await getVistosPage(env, session, 'InvoiceIssued', fields, filter, 0, 5, { order: ORDER });
  const second = await getVistosPage(env, session, 'InvoiceIssued', fields, filter, 5, 5, { order: ORDER });
  const repeat = await getVistosPage(env, session, 'InvoiceIssued', fields, filter, 0, 5, { order: ORDER });
  return { first, rows: [...first.rows, ...second.rows], stable: [first, second, repeat].every(explicitCounts)
    && first.total === second.total && first.total === repeat.total && first.filtered === second.filtered && first.filtered === repeat.filtered
    && ascending([...first.rows, ...second.rows]) && JSON.stringify(ids(first.rows)) === JSON.stringify(ids(repeat.rows))
    && first.rows.length === Math.min(5, first.filtered) && second.rows.length === Math.min(5, Math.max(0, first.filtered - 5)) };
}

export async function probeReceivablesVistosReconciliation(env) {
  const scoped = readEnv(env), session = await loginVistosExecute(scoped);
  const columns = schemaColumns(await getVistosSchemaEntity(scoped, session, 'InvoiceIssued'));
  const names = new Set(columns.map(column => column.ColumnName));
  if (!['Id', 'IsPaid'].every(field => names.has(field))) fail('receivables_reconciliation_schema_unverified', 'Schéma faktur nelze bezpečně ověřit.', false, 502);
  const fields = FIELDS.filter(field => names.has(field));
  const all = await pageEvidence(scoped, session, fields, null);
  if (!all.stable) fail('receivables_reconciliation_order_unverified', 'Počty a stabilní řazení faktur se nepodařilo ověřit.', false, 502);
  let unpaid = null, paid = null, reason = null;
  try {
    unpaid = await pageEvidence(scoped, session, fields, OPEN_FILTER);
    paid = await getVistosPage(scoped, session, 'InvoiceIssued', ['Id', 'IsPaid'], { IsPaid: true }, 0, 5, { order: ORDER });
  } catch (error) { reason = safeCode(error); }
  const verified = Boolean(unpaid?.stable && explicitCounts(paid) && unpaid.first.total === all.first.total && paid.total === all.first.total
    && unpaid.rows.every(row => bool(row.IsPaid) === false) && paid.rows.every(row => bool(row.IsPaid) === true)
    && paid.rows.length === Math.min(5, paid.filtered) && unpaid.first.filtered + paid.filtered === all.first.filtered);
  const currency = await dictionary(scoped, session, columns.find(column => column.ColumnName === 'Currency_FK'), 'Currency_FK');
  const status = await dictionary(scoped, session, columns.find(column => column.ColumnName === 'Status_FK'), 'Status_FK');
  return { readOnlyVistos: true, writesBusinessData: false, observedAt: now(), entity: 'InvoiceIssued', fields,
    schema: columns.filter(column => ['Id', 'IsPaid', 'Currency_FK', 'Status_FK', 'AmountPaid', 'RemainToPay', 'Modified'].includes(column.ColumnName))
      .map(({ ColumnName, Type_FK, EnumType, EntityNameType_FK, Nullable }) => ({ ColumnName, Type_FK, EnumType, EntityNameType_FK, Nullable })),
    sourceTotal: all.first.total, unpaidTotal: unpaid?.first.filtered ?? null, paidTotal: paid?.filtered ?? null,
    order: ORDER, orderVerified: true, filter: verified ? OPEN_FILTER : null, filterVerified: verified,
    scanMode: verified ? 'all_unpaid_without_date_filter' : 'all_history_without_date_filter',
    filterReason: verified ? null : reason || 'filter_partition_or_values_unverified',
    firstIds: ids((verified ? unpaid : all).first.rows), expectedRows: (verified ? unpaid : all).first.filtered,
    financialDictionaries: { currency, status } };
}

export function normalizeReconciliationInvoice(row, proof, sourceKind = 'list', origin = 'source') {
  const raw = project(row), dictionaries = proof.financialDictionaries || {};
  const invoice = mapReceivablesVistosInvoice(raw, { sourceContract: VISTOS_INVOICE_FINANCE_CONTRACT, sourceKind, ...receivablesFinanceReferenceOptions(dictionaries) });
  invoice.reconciliationEvidence = { observedAt: now(), origin, sourceKind, sourceModified: clean(raw.Modified) || null,
    currencyDictionaryRevision: dictionaries.currency?.revision || null, statusDictionaryRevision: dictionaries.status?.revision || null };
  return { invoice, raw };
}

function needsDetail(invoice) { return !invoice.quality?.amountsKnown || invoice.quality?.contradictory || invoice.isPaid === null; }
function markedUnavailable(item) {
  const invoice = { ...item.invoice, sourceDetailUnavailable: true, reconciliationDetailState: 'unavailable',
    reconciliationEvidence: { ...item.invoice.reconciliationEvidence, detailUnavailable: true, detailObservedAt: now() } };
  const flags = [...new Set([...(invoice.quality?.flags || []), 'SOURCE_DETAIL_UNAVAILABLE'])];
  invoice.quality = { ...invoice.quality, flags, blockingFlags: [...new Set([...(invoice.quality?.blockingFlags || []), 'SOURCE_DETAIL_UNAVAILABLE'])], status: 'review' };
  return { invoice, raw: { ...item.raw, _sourceDetailUnavailable: true } };
}
function stageStatement(db, batchId, rowNumber, item) {
  const review = item.invoice.quality?.status === 'review' || item.invoice.quality?.blockingFlags?.length || item.invoice.reconciliationDetailState === 'needed';
  const issue = (item.invoice.quality?.blockingFlags || [])[0] || (review ? 'SOURCE_DETAIL_REQUIRED' : null);
  return db.prepare(`INSERT INTO receivable_import_rows(id,batch_id,row_number,entity_kind,preview_status,confidence,issue_code,normalized_json,raw_payload)
    VALUES(?,?,?,'invoice',?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET preview_status=excluded.preview_status,issue_code=excluded.issue_code,normalized_json=excluded.normalized_json,raw_payload=excluded.raw_payload`)
    .bind(`${batchId}-row-${rowNumber}`, batchId, rowNumber, review ? 'review' : 'ready', issue, JSON.stringify(item.invoice), JSON.stringify(item.raw));
}
function stateStatement(db, batchId, state) {
  return db.prepare('UPDATE receivable_import_batches SET status=?,row_count=?,parser_summary_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .bind(state.restartRequired ? 'aborted' : state.phase === 'complete' ? 'reconciled' : state.phase === 'merge' ? 'applying' : 'running', state.storedRows, JSON.stringify(state), batchId);
}
function summary(batch, state = parse(batch?.parser_summary_json)) {
  return { apiStatus: state.restartRequired ? 'restart_required' : state.phase === 'complete' ? 'ready' : 'running', batchId: batch?.id || null,
    readOnlyVistos: true, writesLedger: false, sendsCustomerCommunication: false, complete: state.phase === 'complete', ...state };
}
async function loadBatch(db, id) {
  if (!clean(id).startsWith(PREFIX) || !/^[A-Za-z0-9_-]+$/.test(id)) fail('receivables_reconciliation_batch_invalid', 'Neplatná dávka odsouhlasení.', false, 400);
  const batch = await db.prepare('SELECT * FROM receivable_import_batches WHERE id=? AND import_kind=?').bind(id, KIND).first();
  if (!batch) fail('receivables_reconciliation_batch_missing', 'Dávka odsouhlasení nebyla nalezena.', false, 404);
  return batch;
}
async function masterBatch(db) {
  return db.prepare("SELECT * FROM receivable_import_batches WHERE source='vistos' AND import_kind='vistos_invoice_snapshot' AND status='snapshot' ORDER BY created_at DESC,id DESC LIMIT 1").first();
}
async function pendingSource(db) {
  return db.prepare("SELECT id FROM receivable_import_batches WHERE source='vistos' AND ((import_kind='vistos_invoice_incremental' AND status IN('incremental_running','incremental_loading','incremental_applying')) OR (import_kind='vistos_invoice_snapshot' AND status IN('snapshot_running','snapshot_loading','snapshot_capped'))) LIMIT 1").first();
}
const waiting = reason => ({ apiStatus: 'waiting', syncBusy: true, waitingReason: reason, readOnlyVistos: true, writesLedger: false });
async function commit(db, lease, batchId, state, statements = []) { await lease.assertOwned(); await db.batch([...statements, stateStatement(db, batchId, state)]); }
async function digest(previous, rows) {
  const input = `${previous || ''}\n${JSON.stringify(rows.map(project))}`;
  const value = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(value)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
function assertSourcePage(page, proof, offset, length, previousId) {
  if (!explicitCounts(page) || page.total !== proof.sourceTotal || page.filtered !== proof.expectedRows
      || page.rows.length !== Math.min(length, Math.max(0, proof.expectedRows - offset)) || !ascending(page.rows)
      || (page.rows.length && previousId && Number(page.rows[0].Id) <= Number(previousId))
      || (proof.filterVerified && page.rows.some(row => bool(row.IsPaid) !== false))) {
    fail('receivables_reconciliation_source_changed', 'Zdrojové počty nebo pořadí faktur se změnily. Spusťte nové odsouhlasení.', true);
  }
  if (offset === 0 && JSON.stringify(ids(page.rows.slice(0, Math.min(5, length)))) !== JSON.stringify(proof.firstIds.slice(0, Math.min(5, length)))) {
    fail('receivables_reconciliation_source_changed', 'Seznam faktur se po ověření změnil. Spusťte nové odsouhlasení.', true);
  }
}

async function startReconciliation(env, db, lease, options) {
  const requestId = clean(options.requestId);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) fail('receivables_reconciliation_request_invalid', 'requestId musí mít 8 až 100 znaků, písmena, čísla, podtržítka nebo pomlčky.', false, 400);
  const id = PREFIX + requestId;
  const previous = await db.prepare('SELECT * FROM receivable_import_batches WHERE id=? AND import_kind=?').bind(id, KIND).first();
  if (previous) return summary(previous);
  const active = await db.prepare("SELECT * FROM receivable_import_batches WHERE import_kind=? AND status IN('running','applying') ORDER BY created_at DESC LIMIT 1").bind(KIND).first();
  if (active) return summary(active);
  if (await pendingSource(db)) return waiting('source_sync_pending');
  const master = await masterBatch(db);
  if (!master) fail('receivables_reconciliation_master_missing', 'Nejdříve dokončete počáteční import faktur.');
  if (parse(master.parser_summary_json).reconciliationApplying) return waiting('reconciliation_applying');
  getCoreDatabase(env); // Missing CORE must be reported before any source scan is started.
  const proof = await probeReceivablesVistosReconciliation(env);
  await lease.assertOwned();
  const references = await persistReceivablesFinanceReferences(env, proof.financialDictionaries);
  for (const kind of ['currency', 'status']) {
    const observed = proof.financialDictionaries[kind], saved = references.dictionaries[kind];
    // Retain a previously verified lookup only for the same schema-declared
    // reference. A changed or absent schema relation cannot inherit another map.
    if (observed?.status !== 'verified' && observed?.reference && saved?.status === 'verified'
        && observed.reference.kind === saved.reference?.kind && observed.reference.name === saved.reference?.name) {
      proof.financialDictionaries[kind] = { ...saved, latestReadStatus: observed.status, latestReadReason: observed.reason };
    }
  }
  const state = { phase: 'scan', requestId, startedAt: now(), masterBatchId: master.id, proof,
    sourceRowsScanned: 0, storedRows: 0, lastSourceId: null, scanDigest: null, masterCursor: 0, masterRowsChecked: 0, masterRowsAddedForDetail: 0, coreCursor: '', coreRowsChecked: 0,
    coreRowsWithoutSourceId: 0, coreRowsAddedForDetail: 0, detailsRead: 0, unavailableDetails: 0, detailCursor: 0,
    compareCursor: 0, appliedRows: 0, appendedRows: 0, newerMasterRowsPreserved: 0, verificationOnly: false };
  await lease.assertOwned();
  await db.prepare("INSERT INTO receivable_import_batches(id,source,import_kind,status,created_by_user_id,parser_summary_json,raw_payload) VALUES(?,'vistos',?,'running',?,?,'{}')")
    .bind(id, KIND, clean(options.createdByUserId) || null, JSON.stringify(state)).run();
  return summary({ id }, state);
}

async function scanSource(env, db, lease, batch, state, options) {
  const confirming = state.phase === 'confirm_source';
  const length = state.scanPageSize || bounded(options.pageSize, 200, 1, 200);
  const offset = confirming ? state.confirmRowsScanned || 0 : state.sourceRowsScanned;
  const scoped = readEnv(env), session = await loginVistosExecute(scoped);
  const page = await getVistosPage(scoped, session, 'InvoiceIssued', state.proof.fields, state.proof.filter, offset, length, { order: ORDER });
  assertSourcePage(page, state.proof, offset, length, confirming ? state.confirmLastId : state.lastSourceId);
  const statements = [];
  state.scanPageSize = length;
  if (confirming) {
    state.confirmDigest = await digest(state.confirmDigest, page.rows);
    state.confirmRowsScanned = offset + page.rows.length;
    state.confirmLastId = sourceId(page.rows.at(-1)?.Id) || state.confirmLastId || null;
    if (state.confirmRowsScanned === state.proof.expectedRows) {
      if (state.confirmDigest !== state.scanDigest) fail('receivables_reconciliation_source_changed', 'Obsah faktur se během načítání změnil. Spusťte nové odsouhlasení.', true);
      state.phase = 'master_checks'; state.sourceCompletedAt = now();
    }
  } else {
    const relevant = page.rows.filter(row => bool(row.IsPaid) !== true);
    for (const row of relevant) {
      const item = normalizeReconciliationInvoice(row, state.proof);
      item.invoice.reconciliationDetailState = needsDetail(item.invoice) ? 'needed' : 'not_required';
      statements.push(stageStatement(db, batch.id, ++state.storedRows, item));
    }
    state.scanDigest = await digest(state.scanDigest, page.rows);
    state.sourceRowsScanned = offset + page.rows.length;
    state.lastSourceId = sourceId(page.rows.at(-1)?.Id) || state.lastSourceId;
    if (state.sourceRowsScanned === state.proof.expectedRows) state.phase = 'confirm_source';
  }
  await commit(db, lease, batch.id, state, statements);
}

async function masterChecks(db, lease, batch, state) {
  const rows = rowsOf(await db.prepare('SELECT * FROM receivable_import_rows WHERE batch_id=? AND row_number>? ORDER BY row_number LIMIT 80').bind(state.masterBatchId, state.masterCursor || 0).all());
  const candidates = [];
  for (const row of rows) {
    const previous = parse(row.normalized_json), item = normalizeReconciliationInvoice(parse(row.raw_payload), state.proof, 'historical', 'master_absent_from_open_list');
    const financialStatus = invoiceStatus(item.invoice);
    if (item.invoice.openAmount > 0 || !['paid', 'overpaid', 'cancelled'].includes(financialStatus)
        || !item.invoice.quality?.amountsKnown || item.invoice.quality?.status === 'review' || previous.sourceDetailUnavailable) {
      if (!sourceId(item.invoice.vistoInvoiceId)) { state.masterRowsWithoutSourceId = (state.masterRowsWithoutSourceId || 0) + 1; continue; }
      candidates.push({ previous, item });
    }
  }
  const candidateIds = candidates.map(({ item }) => item.invoice.vistoInvoiceId);
  const found = candidateIds.length ? rowsOf(await db.prepare(`SELECT json_extract(normalized_json,'$.vistoInvoiceId') AS source_id FROM receivable_import_rows WHERE batch_id=? AND json_extract(normalized_json,'$.vistoInvoiceId') IN(${candidateIds.map(() => '?').join(',')})`).bind(batch.id, ...candidateIds).all()) : [];
  const seen = new Set(found.map(row => clean(row.source_id))), statements = [];
  for (const { item, previous } of candidates) {
    const id = item.invoice.vistoInvoiceId;
    if (seen.has(id)) continue;
    seen.add(id); item.invoice = { ...previous, ...item.invoice, reconciliationDetailState: 'needed' };
    statements.push(stageStatement(db, batch.id, ++state.storedRows, item)); state.masterRowsAddedForDetail++;
  }
  state.masterRowsChecked += rows.length; state.masterCursor = rows.at(-1)?.row_number || state.masterCursor;
  if (rows.length < 80) state.phase = 'core_checks';
  await commit(db, lease, batch.id, state, statements);
}

async function coreChecks(env, db, lease, batch, state) {
  const core = getCoreDatabase(env);
  const rows = rowsOf(await core.prepare(`SELECT * FROM receivable_invoices WHERE ${CORE_OPEN} AND id>? ORDER BY id LIMIT 80`).bind(state.coreCursor).all());
  const valid = rows.map(row => sourceId(row.visto_invoice_id)).filter(Boolean);
  const existing = valid.length ? rowsOf(await db.prepare(`SELECT json_extract(normalized_json,'$.vistoInvoiceId') AS source_id FROM receivable_import_rows WHERE batch_id=? AND json_extract(normalized_json,'$.vistoInvoiceId') IN(${valid.map(() => '?').join(',')})`).bind(batch.id, ...valid).all()) : [];
  const seen = new Set(existing.map(row => clean(row.source_id))), statements = [];
  for (const row of rows) {
    const id = sourceId(row.visto_invoice_id);
    if (!id) { state.coreRowsWithoutSourceId++; continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    const historical = await db.prepare("SELECT normalized_json,raw_payload FROM receivable_import_rows WHERE batch_id=? AND json_extract(normalized_json,'$.vistoInvoiceId')=? LIMIT 1").bind(state.masterBatchId, id).first();
    const raw = historical ? parse(historical.raw_payload) : { ...project(parse(row.raw_payload)), Id: Number(id) };
    const item = normalizeReconciliationInvoice(raw, state.proof, 'historical', 'core_absent_from_open_list');
    const previous = historical ? parse(historical.normalized_json) : {};
    // Identity can come from the existing ledger while its source detail is pending.
    item.invoice = { ...previous, ...item.invoice, vistoInvoiceId: id,
      invoiceNumber: item.invoice.invoiceNumber || row.invoice_number,
      variableSymbol: item.invoice.variableSymbol || row.variable_symbol,
      dueDate: item.invoice.dueDate || row.due_date,
      reconciliationDetailState: 'needed' };
    statements.push(stageStatement(db, batch.id, ++state.storedRows, item));
    state.coreRowsAddedForDetail++;
  }
  state.coreRowsChecked += rows.length;
  state.coreCursor = rows.at(-1)?.id || state.coreCursor;
  if (rows.length < 80) state.phase = 'details';
  await commit(db, lease, batch.id, state, statements);
}

export function reconcileDetail(list, detail) {
  if (!sourceId(detail?.Id) || sourceId(list?.Id) !== sourceId(detail.Id)) fail('receivables_reconciliation_detail_identity', 'Detail faktury neodpovídá požadovanému ID.', true, 502);
  const before = Date.parse(list.Modified), after = Date.parse(detail.Modified);
  if (Number.isFinite(before) && (!Number.isFinite(after) || after < before)) fail('receivables_reconciliation_detail_older', 'Detail faktury je starší než již načtená data.', true, 502);
  // Missing detail fields stay unknown: do not silently refill them from an older list.
  return project(detail);
}

async function loadDetails(env, db, lease, batch, state, options) {
  const limit = bounded(options.detailLimit, 20, 5, 40);
  const rows = rowsOf(await db.prepare("SELECT * FROM receivable_import_rows WHERE batch_id=? AND row_number>? AND json_extract(normalized_json,'$.reconciliationDetailState')='needed' ORDER BY row_number LIMIT ?").bind(batch.id, state.detailCursor, limit).all());
  const scoped = readEnv(env), session = rows.length ? await loginVistosExecute(scoped) : null;
  for (const row of rows) {
    const previous = { invoice: parse(row.normalized_json), raw: parse(row.raw_payload) };
    let detail, unavailable = false;
    try {
      detail = (await getVistosById(scoped, session, 'InvoiceIssued', previous.invoice.vistoInvoiceId, state.proof.fields)).row;
      unavailable = !detail || !Object.keys(detail).length;
    } catch (error) {
      if (error?.upstreamStatus === 404 || error?.status === 404 || ['vistos_record_not_found', 'vistos_entity_not_found'].includes(error?.code)) unavailable = true;
      else throw error; // Auth, shared-budget, transport and storage failures are retryable.
    }
    let item;
    if (unavailable) { item = markedUnavailable(previous); state.unavailableDetails++; }
    else {
      item = normalizeReconciliationInvoice(reconcileDetail(previous.raw, detail), state.proof, 'detail', previous.invoice.reconciliationEvidence?.origin);
      item.invoice.reconciliationDetailState = 'complete';
    }
    state.detailsRead++; state.detailCursor = row.row_number;
    // Each successfully read detail and its cursor commit atomically; a failed next
    // source request cannot discard an earlier result or skip the unresolved record.
    await commit(db, lease, batch.id, state, [stageStatement(db, batch.id, row.row_number, item)]);
  }
  if (rows.length < limit) {
    state.phase = 'compare'; state.comparison = emptyComparison(state); state.compareCursor = 0;
    await commit(db, lease, batch.id, state);
  }
}

// Exact two-decimal accounting totals, never binary floating-point accumulation.
export function invoiceMinorUnits(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const match = clean(value).replace(/[\s\u00a0\u202f]/g, '').replace(',', '.').match(/^([+-]?)(\d+)(?:\.(\d*))?$/);
  if (!match) return null;
  const decimals = (match[3] || '').padEnd(3, '0');
  const cents = BigInt(match[2]) * 100n + BigInt(decimals.slice(0, 2)) + (Number(decimals[2]) >= 5 ? 1n : 0n);
  return match[1] === '-' ? -cents : cents;
}
function decimal(cents) { const value = cents < 0n ? -cents : cents; return `${cents < 0n ? '-' : ''}${value / 100n}.${String(value % 100n).padStart(2, '0')}`; }
function addMoney(left, right) { return decimal((invoiceMinorUnits(left) || 0n) + (invoiceMinorUnits(right) || 0n)); }
function dateIdentity(value) {
  const match = clean(value).match(/^\d{4}-\d{2}-\d{2}/);
  if (!match) return null;
  const parsed = new Date(`${match[0]}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === match[0] ? match[0] : null;
}
export function reconciliationInvoiceComparable(invoice) {
  const quality = invoice.quality || {};
  return quality.amountsKnown === true && !quality.contradictory && invoice.currencyVerified === true
    && quality.status !== 'review' && !quality.blockingFlags?.length && !invoice.sourceDetailUnavailable
    && Boolean(clean(invoice.customerCompanyId || invoice.customerFk)) && dateIdentity(invoice.dueDate) !== null;
}
function retainedManualHold(core) {
  const status = clean(core?.status), previous = parse(core?.raw_payload)?._ledgerPublication || {};
  if (HOLDS.has(clean(previous.manualStatus))) return clean(previous.manualStatus);
  return HOLDS.has(status) && status !== clean(previous.sourcePaymentStatus) ? status : null;
}
function emptyComparison(state) {
  return { comparedRows: 0, verifiedRows: 0, reviewRows: 0, unverifiedCurrencyRows: 0, missingInCore: 0, changedInCore: 0, retainedManualHolds: 0,
    sourceOpenCount: 0, byCurrency: {}, fieldDifferences: {}, coreRowsWithoutSourceId: state.coreRowsWithoutSourceId || 0, masterRowsWithoutSourceId: state.masterRowsWithoutSourceId || 0,
    extraCoreOpen: 0, coreCoverageComplete: false, verifiedRowsMatch: false, requiresReview: false, complete: false };
}

async function comparePage(env, db, lease, batch, state) {
  const rows = rowsOf(await db.prepare('SELECT * FROM receivable_import_rows WHERE batch_id=? AND row_number>? ORDER BY row_number LIMIT 80').bind(batch.id, state.compareCursor).all());
  const invoices = rows.map(row => parse(row.normalized_json)), valid = invoices.map(invoice => sourceId(invoice.vistoInvoiceId)).filter(Boolean);
  const core = getCoreDatabase(env);
  const present = valid.length ? rowsOf(await core.prepare(`SELECT i.*,c.visto_company_id AS reconciliation_company_source_id
    FROM receivable_invoices i LEFT JOIN receivable_customers c ON c.id=i.customer_id
    WHERE i.visto_invoice_id IN(${valid.map(() => '?').join(',')})`).bind(...valid).all()) : [];
  const byId = new Map(present.map(row => [clean(row.visto_invoice_id), row]));
  const comparison = state.comparison || emptyComparison(state);
  for (const invoice of invoices) {
    comparison.comparedRows++;
    if (!reconciliationInvoiceComparable(invoice)) { comparison.reviewRows++; if (!invoice.currencyVerified) comparison.unverifiedCurrencyRows++; continue; }
    comparison.verifiedRows++;
    const current = byId.get(clean(invoice.vistoInvoiceId));
    const group = comparison.byCurrency[invoice.currency] ||= { sourceOpenCount: 0, sourceOpenAmount: '0.00', matchedCoreOpenAmount: '0.00', missingInCore: 0, changedInCore: 0 };
    if (invoiceMinorUnits(invoice.openAmount) > 0n) { comparison.sourceOpenCount++; group.sourceOpenCount++; }
    group.sourceOpenAmount = addMoney(group.sourceOpenAmount, invoice.openAmount);
    if (!current) { comparison.missingInCore++; group.missingInCore++; continue; }
    if (current.currency === invoice.currency) group.matchedCoreOpenAmount = addMoney(group.matchedCoreOpenAmount, current.open_amount);
    const manual = retainedManualHold(current);
    if (manual) comparison.retainedManualHolds++;
    const storedPayload = parse(current.raw_payload);
    const storedSourceId = clean(storedPayload.vistoInvoiceId || storedPayload.invoiceId || storedPayload.raw?.Id || storedPayload.Id);
    const differences = {
      sourceInvoiceId: clean(current.visto_invoice_id) !== clean(invoice.vistoInvoiceId) || Boolean(storedSourceId && storedSourceId !== clean(invoice.vistoInvoiceId)),
      invoiceNumber: clean(current.invoice_number) !== clean(invoice.invoiceNumber),
      variableSymbol: clean(current.variable_symbol) !== clean(invoice.variableSymbol),
      issueDate: (dateIdentity(current.issue_date) || clean(current.issue_date)) !== (dateIdentity(invoice.issueDate) || clean(invoice.issueDate)),
      dueDate: dateIdentity(current.due_date) !== dateIdentity(invoice.dueDate),
      customerCompanyId: clean(current.reconciliation_company_source_id) !== clean(invoice.customerCompanyId || invoice.customerFk),
      customerBranchId: clean(current.visto_branch_id) !== clean(invoice.customerBranchId),
      currency: current.currency !== invoice.currency,
      totalAmount: invoiceMinorUnits(current.total_amount) !== invoiceMinorUnits(invoice.totalAmount),
      paidAmount: invoiceMinorUnits(current.paid_amount) !== invoiceMinorUnits(invoice.paidAmount),
      openAmount: invoiceMinorUnits(current.open_amount) !== invoiceMinorUnits(invoice.openAmount),
      status: current.status !== (manual || invoiceStatus(invoice))
    };
    const fields = Object.keys(differences).filter(key => differences[key]);
    for (const field of fields) comparison.fieldDifferences[field] = (comparison.fieldDifferences[field] || 0) + 1;
    if (fields.length) { comparison.changedInCore++; group.changedInCore++; }
  }
  state.compareCursor = rows.at(-1)?.row_number || state.compareCursor;
  state.comparison = comparison;
  if (rows.length < 80) {
    if (!state.verificationOnly) {
      state.phase = 'merge'; comparison.observedBeforePublication = true;
    } else {
      // Final coverage uses a fresh CORE pass after the amount comparisons.
      state.phase = 'verify_core_checks'; state.verifyCoreCursor = ''; comparison.extraCoreOpen = 0; comparison.coreRowsWithoutSourceId = 0;
    }
  }
  await commit(db, lease, batch.id, state);
}

async function verifyCoreCoverage(env, db, lease, batch, state) {
  const core = getCoreDatabase(env), comparison = state.comparison;
  const rows = rowsOf(await core.prepare(`SELECT id,visto_invoice_id FROM receivable_invoices WHERE ${CORE_OPEN} AND id>? ORDER BY id LIMIT 80`).bind(state.verifyCoreCursor || '').all());
  const valid = rows.map(row => sourceId(row.visto_invoice_id)).filter(Boolean);
  const found = valid.length ? rowsOf(await db.prepare(`SELECT json_extract(normalized_json,'$.vistoInvoiceId') AS source_id FROM receivable_import_rows WHERE batch_id=? AND json_extract(normalized_json,'$.vistoInvoiceId') IN(${valid.map(() => '?').join(',')})`).bind(batch.id, ...valid).all()) : [];
  const seen = new Set(found.map(row => clean(row.source_id)));
  for (const row of rows) {
    const id = sourceId(row.visto_invoice_id);
    if (!id) comparison.coreRowsWithoutSourceId++;
    else if (!seen.has(id)) comparison.extraCoreOpen++;
  }
  state.verifyCoreCursor = rows.at(-1)?.id || state.verifyCoreCursor;
  if (rows.length < 80) {
    comparison.coreCoverageComplete = true; comparison.complete = true; comparison.checkedAt = now();
    comparison.verifiedRowsMatch = comparison.missingInCore === 0 && comparison.changedInCore === 0 && comparison.extraCoreOpen === 0 && comparison.coreRowsWithoutSourceId === 0 && comparison.masterRowsWithoutSourceId === 0;
    comparison.requiresReview = comparison.reviewRows > 0 || comparison.coreRowsWithoutSourceId > 0 || comparison.masterRowsWithoutSourceId > 0;
    state.phase = 'complete'; state.verifiedAt = now();
  }
  await commit(db, lease, batch.id, state);
}

async function mergeMaster(db, lease, batch, state) {
  if (await pendingSource(db)) return waiting('source_sync_pending');
  const master = await masterBatch(db);
  if (!master || master.id !== state.masterBatchId) fail('receivables_reconciliation_master_changed', 'Základní import se změnil. Spusťte nové odsouhlasení.', true);
  const masterState = parse(master.parser_summary_json);
  if (masterState.reconciliationApplying && masterState.reconciliationBatchId !== batch.id) return waiting('reconciliation_applying');
  const rows = rowsOf(await db.prepare('SELECT * FROM receivable_import_rows WHERE batch_id=? AND row_number>? ORDER BY row_number LIMIT 80').bind(batch.id, state.appliedRows).all());
  const sourceIds = rows.map(row => clean(parse(row.normalized_json).vistoInvoiceId));
  const currentRows = sourceIds.length ? rowsOf(await db.prepare(`SELECT * FROM receivable_import_rows WHERE batch_id=? AND json_extract(normalized_json,'$.vistoInvoiceId') IN(${sourceIds.map(() => '?').join(',')})`).bind(master.id, ...sourceIds).all()) : [];
  const byId = new Map();
  for (const row of currentRows) {
    const id = clean(parse(row.normalized_json).vistoInvoiceId);
    if (byId.has(id)) fail('receivables_reconciliation_duplicate_master_id', 'Základní import obsahuje duplicitní ID faktury.');
    byId.set(id, row);
  }
  let lastNumber = Number((await db.prepare('SELECT COALESCE(MAX(row_number),0) AS last_number FROM receivable_import_rows WHERE batch_id=?').bind(master.id).first())?.last_number || 0);
  const statements = [];
  for (const row of rows) {
    let item = { invoice: parse(row.normalized_json), raw: parse(row.raw_payload) };
    const existing = byId.get(clean(item.invoice.vistoInvoiceId));
    if (!sourceId(item.invoice.vistoInvoiceId)) fail('receivables_reconciliation_invoice_id_missing', 'Ověřená dávka obsahuje neplatné ID faktury.');
    if (item.invoice.reconciliationDetailState === 'unavailable' && existing) {
      // A missing source record is not a payment. Keep the historical source values
      // and let the publisher quarantine the matching existing ledger record.
      const old = parse(existing.normalized_json), oldRaw = parse(existing.raw_payload);
      const normalized = normalizeReconciliationInvoice(oldRaw, state.proof, 'historical', 'source_detail_unavailable');
      item = markedUnavailable({ invoice: { ...old, ...normalized.invoice }, raw: oldRaw });
    } else if (existing) {
      const oldRaw = parse(existing.raw_payload), previousModified = Date.parse(oldRaw.Modified), incomingModified = Date.parse(item.raw.Modified);
      if (Number.isFinite(previousModified) && (!Number.isFinite(incomingModified) || previousModified > incomingModified)) {
        state.newerMasterRowsPreserved++; continue;
      }
    }
    const rowNumber = existing?.row_number || ++lastNumber;
    if (!existing) state.appendedRows++;
    const statement = stageStatement(db, master.id, rowNumber, item);
    // Preserve old row IDs created by earlier import versions.
    if (existing && existing.id !== `${master.id}-row-${rowNumber}`) {
      const review = item.invoice.quality?.status === 'review' || item.invoice.quality?.blockingFlags?.length;
      statements.push(db.prepare('UPDATE receivable_import_rows SET preview_status=?,issue_code=?,normalized_json=?,raw_payload=? WHERE id=?')
        .bind(review ? 'review' : 'ready', (item.invoice.quality?.blockingFlags || [])[0] || null, JSON.stringify(item.invoice), JSON.stringify(item.raw), existing.id));
    } else statements.push(statement);
  }
  state.appliedRows = rows.at(-1)?.row_number || state.appliedRows;
  const done = state.appliedRows >= state.storedRows;
  if (!rows.length && !done) fail('receivables_reconciliation_staged_rows_missing', 'V ověřené dávce chybí uložené řádky.');
  if (done) { state.phase = 'complete'; state.mergedAt = now(); state.comparison.requiresReview = state.comparison.reviewRows > 0 || state.coreRowsWithoutSourceId > 0 || state.masterRowsWithoutSourceId > 0; }
  const nextMasterState = { ...masterState, reconciliationApplying: !done, reconciliationBatchId: done ? null : batch.id,
    loadedRows: Number(master.row_count) + state.appendedRows - (state.masterAppendedRowsCommitted || 0),
    mappingRevision: crypto.randomUUID(), financialDictionaries: state.proof.financialDictionaries,
    ...(done ? { lastReconciliationBatchId: batch.id, reconciliationAppliedAt: state.mergedAt, reconciliationSourceObservedAt: state.sourceCompletedAt } : {}) };
  nextMasterState.totalRows = nextMasterState.loadedRows;
  state.masterAppendedRowsCommitted = state.appendedRows;
  // In particular, syncedThrough is inherited unchanged. An all-open reconciliation
  // is not evidence that the incremental Modified watermark has advanced.
  statements.push(db.prepare('UPDATE receivable_import_batches SET row_count=?,parser_summary_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .bind(nextMasterState.loadedRows, JSON.stringify(nextMasterState), master.id));
  statements.push(db.prepare("UPDATE receivable_import_batches SET row_count=(SELECT COUNT(*) FROM receivable_import_rows WHERE batch_id=?),accepted_count=(SELECT COUNT(*) FROM receivable_import_rows WHERE batch_id=? AND preview_status='ready'),review_count=(SELECT COUNT(*) FROM receivable_import_rows WHERE batch_id=? AND preview_status='review') WHERE id=?")
    .bind(master.id, master.id, master.id, master.id));
  await commit(db, lease, batch.id, state, statements);
  return null;
}

async function advanceReconciliation(env, db, lease, batch, state, options) {
  if (state.restartRequired || state.phase === 'complete') return summary(batch, state);
  let special;
  switch (state.phase) {
    case 'scan': case 'confirm_source': await scanSource(env, db, lease, batch, state, options); break;
    case 'master_checks': await masterChecks(db, lease, batch, state); break;
    case 'core_checks': await coreChecks(env, db, lease, batch, state); break;
    case 'details': await loadDetails(env, db, lease, batch, state, options); break;
    case 'compare': await comparePage(env, db, lease, batch, state); break;
    case 'merge': special = await mergeMaster(db, lease, batch, state); break;
    case 'verify_core_checks': await verifyCoreCoverage(env, db, lease, batch, state); break;
    default: fail('receivables_reconciliation_phase_invalid', 'Odsouhlasení obsahuje neplatný stav.');
  }
  return special ? { ...summary(batch, state), ...special } : summary(batch, state);
}

async function advanceRun(env, db, lease, batch, state, options) {
  const maximum = bounded(options.stepsPerRun, 1, 1, 10), deadline = Date.now() + DATABASE_RUN_BUDGET_MS;
  let result = summary(batch, state), stepsCompleted = 0;
  if (state.restartRequired || state.phase === 'complete') return { ...result, stepsCompleted };
  do {
    const phase = state.phase;
    result = await advanceReconciliation(env, db, lease, batch, state, options);
    stepsCompleted++;
    // Only already-bounded database phases may share an invocation. Source reads
    // keep their original single-page/detail budget, including at phase boundaries.
    if (result.complete || result.syncBusy || result.restartRequired || result.apiStatus === 'waiting'
        || !DATABASE_PHASES.has(phase) || !DATABASE_PHASES.has(state.phase)) break;
  } while (stepsCompleted < maximum && Date.now() < deadline);
  return { ...result, stepsCompleted };
}

export async function getReceivablesVistosReconciliation(env, options = {}) {
  if (options.section === 'probe') return probeReceivablesVistosReconciliation(env);
  if (options.section && options.section !== 'status') fail('receivables_reconciliation_section_invalid', 'Neznámá část odsouhlasení.', false, 400);
  const db = getArchiveDatabase(env);
  const batch = options.batchId ? await loadBatch(db, options.batchId) : await db.prepare('SELECT * FROM receivable_import_batches WHERE import_kind=? ORDER BY created_at DESC,id DESC LIMIT 1').bind(KIND).first();
  return batch ? summary(batch) : { apiStatus: 'not_started', batchId: null, readOnlyVistos: true, writesLedger: false };
}

export async function runReceivablesVistosReconciliation(env, options = {}) {
  const action = clean(options.action);
  if (!['start', 'advance', 'verify'].includes(action)) fail('receivables_reconciliation_action_invalid', 'Povolené akce jsou start, advance a verify.', false, 400);
  return withReceivablesVistosInvoiceSnapshotLease(env, { ...options, onBusy: () => waiting('source_lease_busy') }, async lease => {
    const db = getArchiveDatabase(env);
    if (action === 'start') return startReconciliation(env, db, lease, options);
    const batch = await loadBatch(db, options.batchId), state = parse(batch.parser_summary_json);
    try {
      if (action === 'verify') {
        if (state.restartRequired) return summary(batch, state);
        if (state.phase !== 'complete') {
          if (state.verificationOnly) return summary(batch, state);
          fail('receivables_reconciliation_not_merged', 'Nejdříve dokončete odsouhlasení a zveřejnění ověřených dat.');
        }
        state.phase = 'compare'; state.verificationOnly = true; state.compareCursor = 0;
        state.comparison = emptyComparison(state); state.verificationStartedAt = now(); state.verifiedAt = null;
        await commit(db, lease, batch.id, state);
        return summary(batch, state);
      }
      return await advanceRun(env, db, lease, batch, state, options);
    } catch (error) {
      // Never persist an in-memory cursor after a failed transaction. Reload the
      // last committed state before recording an error and retrying that page.
      try {
        await lease.assertOwned();
        const durable = await loadBatch(db, batch.id), saved = parse(durable.parser_summary_json);
        saved.lastError = { code: safeCode(error), at: now() };
        if (error.restartRequired) { saved.restartRequired = true; saved.phase = 'aborted'; }
        await commit(db, lease, batch.id, saved);
      } catch { /* The original error remains actionable if error reporting fails. */ }
      throw error;
    }
  });
}
