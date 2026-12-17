import { getModuleDatabase, getArchiveDatabase, getCoreDatabase } from "./databases.js";
import { invoiceAmounts, invoiceStatus, invoiceFlags, invoiceQuality, VISTOS_INVOICE_FINANCE_CONTRACT } from "./receivables-invoice-finance.js";
import { getReceivablesFinanceReferences, receivablesFinanceReferenceOptions } from "./receivables-finance-references.js";
import { withReceivablesVistosInvoiceSnapshotLease } from "./receivables-vistos-invoice-snapshot.js";
import { getReceivablesPendingVistosSource } from "./receivables-vistos-source-state.js";
import { isPublicationOverload, publicationPageOutcome, PUBLICATION_OVERLOAD_RECOVERIES, PUBLICATION_OVERLOAD_BASE_DELAY_MS } from "./receivables-publication-recovery.js";
export { invoiceAmounts, invoiceStatus, invoiceFlags } from "./receivables-invoice-finance.js";
export const RECEIVABLES_LEDGER_FINANCE_REVISION = "ledger-finance-20261206-v2";
const VISTOS_IMPORT_KIND = "vistos_invoice_snapshot";
const BANK_IMPORT_KIND = "bank_transactions";

export class ReceivablesLedgerSyncError extends Error {
  constructor(message, status = 400, code = "receivables_ledger_sync_error") {
    super(message);
    this.name = "ReceivablesLedgerSyncError";
    this.status = status;
    this.code = code;
  }
}

function cleanString(value) {
  return String(value ?? "").trim();
}

function numberValue(value, fallback = 0) {
  const normalized = cleanString(value).replace(/\u00a0/g, "").replace(/\s+/g, "").replace(",", ".");
  const number = Number(normalized);
  return Number.isFinite(number) ? number : fallback;
}

function booleanValue(value) {
  return value === true || value === 1 || cleanString(value).toLowerCase() === "true";
}

function optionalBoolean(value) {
  if (value === undefined || value === null || cleanString(value) === "") return null;
  return booleanValue(value);
}

function parseJson(value, fallback) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(cleanString(value));
  } catch {
    return fallback;
  }
}

function safeJson(value, fallback) {
  try {
    return JSON.stringify(value ?? fallback);
  } catch {
    return JSON.stringify(fallback);
  }
}

function stableId(prefix, value) {
  return `${prefix}:${cleanString(value)}`;
}

function randomId(prefix) {
  const suffix = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${suffix}`;
}

function database(env, required = false) {
  const db = getModuleDatabase(env, { moduleName: "receivables-ledger-sync", allowedDomains: ["archive","core","audit"], defaultDomain: "archive", required: false });
  if (!db && required) {
    throw new ReceivablesLedgerSyncError("Databáze Pohledávek není nastavená.", 503, "receivables_database_missing");
  }
  return db;
}

function boundedInteger(value, fallback, max) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.min(number, max);
}

async function latestBatch(db, importKind) {
  return db.prepare(`
    SELECT * FROM receivable_import_batches
    WHERE import_kind = ?
    ORDER BY created_at DESC
    LIMIT 1
  `).bind(importKind).first();
}

async function latestCompletedVistosBatch(db) {
  return db.prepare(`
    SELECT * FROM receivable_import_batches
    WHERE source = 'vistos' AND import_kind = ? AND status = 'snapshot'
    ORDER BY created_at DESC
    LIMIT 1
  `).bind(VISTOS_IMPORT_KIND).first();
}

async function selectedBatch(db, importKind, batchId) {
  if (!cleanString(batchId)) return latestBatch(db, importKind);
  return db.prepare(`
    SELECT * FROM receivable_import_batches
    WHERE id = ? AND import_kind = ?
    LIMIT 1
  `).bind(cleanString(batchId), importKind).first();
}

async function runStatements(db, statements) {
  for (let index = 0; index < statements.length; index += 100) {
    await db.batch(statements.slice(index, index + 100));
  }
}

const PUBLICATION_ID = "vistos";
const PUBLICATION_MAX_BYTES = 1_500_000;
const PUBLICATION_BUDGET_MS = 20_000;
const PUBLICATION_LEASE_MS = 2 * 60_000;
const MANUAL_STATUSES = "'disputed','legal_handoff','insolvency_hold'";
const encoder = new TextEncoder();

function missingSchema(error) { return /no such table|no such column/i.test(cleanString(error?.message)); }
function changes(result) { return Number(result?.meta?.changes || 0); }
async function publicationRow(core) {
  return core.prepare("SELECT * FROM receivable_ledger_publications WHERE id = ?").bind(PUBLICATION_ID).first();
}

async function sourceState(env, batchId = null) {
  const archive = getArchiveDatabase(env, { required: false });
  if (!archive) return { waitingReason: "archive_database_missing" };
  const [batch, pending, references] = await Promise.all([
    cleanString(batchId) ? selectedBatch(archive, VISTOS_IMPORT_KIND, batchId) : latestCompletedVistosBatch(archive),
    getReceivablesPendingVistosSource(archive),
    getReceivablesFinanceReferences(env)
  ]);
  if (!batch) return { waitingReason: "source_snapshot_missing" };
  const summary = parseJson(batch.parser_summary_json, {});
  const dictionaries = { ...(summary.financialDictionaries || {}), ...(references.dictionaries || {}) };
  const mappingRevision = cleanString(summary.mappingRevision || batch.updated_at);
  const sourceSyncedThrough = summary.syncedThrough || summary.scanStartedAt || batch.created_at;
  const totalRows = numberValue(batch.row_count);
  const versionParts = [batch.id, mappingRevision, sourceSyncedThrough, totalRows,
    RECEIVABLES_LEDGER_FINANCE_REVISION, references.revision || null, dictionaries];
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(versionParts)));
  const version = [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
  const entity = summary.invoiceEntity || parseJson(batch.raw_payload, {}).invoiceEntity;
  return { archive, batch, summary, dictionaries, references, version, mappingRevision, sourceSyncedThrough, totalRows,
    mappingOptions: { ...receivablesFinanceReferenceOptions(dictionaries),
      ...(entity === "InvoiceIssued" ? { sourceContract: VISTOS_INVOICE_FINANCE_CONTRACT } : {}) },
    waitingReason: summary.reconciliationApplying === true ? "reconciliation_applying" : pending ? "source_sync_pending" : null };
}

function publicationStatus(source, state, waitingReason = source?.waitingReason) {
  const current = source?.version || null;
  const published = state?.published_source_version || null;
  const same = current && current === state?.source_version;
  const fresh = Boolean(current && published === current && !waitingReason && ["published", "published_with_review"].includes(state?.status));
  return {
    status: waitingReason ? "waiting" : (state?.status || "pending"),
    currentSourceVersion: current, publishedSourceVersion: published,
    sourceBatchId: source?.batch?.id || state?.source_batch_id || null,
    mappingRevision: source?.mappingRevision || state?.mapping_revision || null,
    financeRevision: RECEIVABLES_LEDGER_FINANCE_REVISION,
    sourceSyncedThrough: source?.sourceSyncedThrough || null,
    publishedSourceSyncedThrough: state?.published_source_synced_through || null,
    publishedAt: state?.published_at || null,
    processedRows: same ? numberValue(state.processed_rows) : 0,
    publishedRows: same ? numberValue(state.published_rows) : 0,
    totalRows: source?.totalRows ?? numberValue(state?.total_rows),
    reviewCount: same ? numberValue(state.review_count) : 0,
    excludedRows: same ? numberValue(state.excluded_rows) : 0,
    lastPublishedRows: numberValue(state?.published_total_rows),
    stale: !fresh, publishing: same && state?.status === "publishing",
    resumeRequired: Boolean(!waitingReason && current && !fresh),
    waitingReason: waitingReason || null, lastError: state?.last_error || null,
    updatedAt: state?.updated_at || null, cursor: same ? numberValue(state.last_row_number) : 0,
    revision: numberValue(state?.revision)
  };
}

export async function getReceivablesLedgerPublicationStatus(env) {
  const core = getCoreDatabase(env, { required: false });
  try {
    const source = await sourceState(env);
    if (!core) return publicationStatus(source, null, "core_database_missing");
    return publicationStatus(source, await publicationRow(core));
  } catch (error) {
    if (missingSchema(error)) return publicationStatus(null, null, "publication_migration_missing");
    throw receivablesLedgerSyncError(error);
  }
}

function publicationResult(publication, extra = {}) {
  return { apiStatus: publication.waitingReason ? "waiting" : "ready", persisted: true,
    batchId: publication.sourceBatchId, done: !publication.stale,
    nextOffset: publication.processedRows, totalRows: publication.totalRows,
    summary: { processed: publication.processedRows, ready: publication.publishedRows - (publication.reviewCount - publication.excludedRows),
      review: publication.reviewCount, skipped: publication.excludedRows, invoiceCount: publication.publishedRows },
    publication, writesLedger: false, sendsCustomerCommunication: false, startsAutomation: false, ...extra };
}

function normalizedPublicationRow(row, source) {
  const invoice = parseJson(row.normalized_json, {});
  const raw = parseJson(row.raw_payload, {});
  if (raw && Object.keys(raw).length) invoice.raw = raw;
  const companyId = cleanString(invoice.customerCompanyId || invoice.customerFk || raw.Customer_FK);
  const invoiceId = cleanString(invoice.vistoInvoiceId || invoice.invoiceId || raw.Id);
  const amounts = invoiceAmounts(invoice, source.mappingOptions);
  const flags = invoiceFlags(row, invoice, amounts);
  if (!companyId) flags.push("CUSTOMER_LINK_NOT_RELIABLE");
  if (!invoiceId) flags.push("MISSING_INVOICE_ID");
  const uniqueFlags = [...new Set(flags)].sort();
  const quality = invoiceQuality(uniqueFlags, amounts.quality);
  const excluded = !companyId || !invoiceId || !amounts.quality?.amountsKnown
    || Boolean(amounts.quality?.contradictory) || uniqueFlags.includes("SOURCE_DETAIL_UNAVAILABLE");
  const review = excluded || quality.status === "review";
  const sourcePaymentStatus = invoiceStatus(invoice, amounts.paidAmount, amounts.openAmount, { ...source.mappingOptions, amounts });
  const normalized = { ...invoice, totalAmount: amounts.totalAmount, paidAmount: amounts.paidAmount,
    openAmount: amounts.openAmount, currency: amounts.currency, dataQualityFlags: uniqueFlags,
    _ledgerPublication: { sourceVersion: source.version, financeRevision: RECEIVABLES_LEDGER_FINANCE_REVISION,
      sourcePaymentStatus, amountBasis: amounts.amountBasis, quality, currency: amounts.currency,
      currencyCode: amounts.currencyCode, currencySourceId: amounts.currencySourceId, evidence: amounts.evidence } };
  return { rowNumber: numberValue(row.row_number), companyId, invoiceId,
    customerId: stableId("receivable-customer", companyId), ledgerId: stableId("receivable-invoice", invoiceId),
    customerName: cleanString(invoice.customerCompanyName || invoice.customerName) || companyId,
    sourceCustomerName: cleanString(invoice.customerCompanyName || invoice.customerName),
    invoiceNumber: cleanString(invoice.invoiceNumber) || invoiceId,
    variableSymbol: cleanString(invoice.variableSymbol) || null,
    issueDate: cleanString(invoice.issueDate) || null, dueDate: cleanString(invoice.dueDate) || null,
    ico: cleanString(invoice.ico) || null, dic: cleanString(invoice.dic) || null,
    branchId: cleanString(invoice.customerBranchId) || null,
    billingEmail: cleanString(invoice.billingEmail) || null, standardDueDays: Number(invoice.standardDueDays) || null,
    managerId: cleanString(invoice.customerManagerId) || null, managerName: cleanString(invoice.customerManagerName) || null,
    total: amounts.totalAmount, paid: amounts.paidAmount, open: amounts.openAmount,
    currency: amounts.currency, status: review ? "needs_review" : sourcePaymentStatus,
    excluded: excluded ? 1 : 0, review: review ? 1 : 0, flags: uniqueFlags,
    finance: { ...amounts, quality, companyId: companyId || null, invoiceId: invoiceId || null }, payload: normalized };
}

async function readPublicationPage(source, cursor, limit) {
  // Limit both the row count and UTF-8 data before D1 returns the page.
  const result = await source.archive.prepare(`WITH bounded AS (
    SELECT row_number, preview_status, issue_code, normalized_json, raw_payload,
      length(CAST(COALESCE(normalized_json,'') AS BLOB)) + length(CAST(COALESCE(raw_payload,'') AS BLOB)) + 256 AS bytes
    FROM receivable_import_rows WHERE batch_id = ? AND row_number > ? ORDER BY row_number LIMIT ?
  ), sized AS (SELECT *, SUM(bytes) OVER (ORDER BY row_number) AS running_bytes FROM bounded)
    SELECT row_number, preview_status, issue_code, normalized_json, raw_payload
    FROM sized WHERE running_bytes <= ? ORDER BY row_number`).bind(source.batch.id, cursor, limit, PUBLICATION_MAX_BYTES).all();
  const rows = result.results || [];
  if (!rows.length && cursor < source.totalRows) {
    const next = await source.archive.prepare(`SELECT row_number FROM receivable_import_rows
      WHERE batch_id = ? AND row_number > ? ORDER BY row_number LIMIT 1`).bind(source.batch.id, cursor).first();
    throw new ReceivablesLedgerSyncError(next ? "Jeden zdrojový řádek přesahuje bezpečnou velikost publikace." : "Ve zdroji chybí očekávané řádky.",
      409, next ? "receivables_publication_row_too_large" : "receivables_publication_source_rows_missing");
  }
  const page = [];
  let bytes = 2;
  for (const row of rows) {
    const item = normalizedPublicationRow(row, source);
    const size = encoder.encode(JSON.stringify(item)).byteLength + (page.length ? 1 : 0);
    if (bytes + size > PUBLICATION_MAX_BYTES) {
      if (!page.length) throw new ReceivablesLedgerSyncError("Normalizovaná faktura přesahuje bezpečnou velikost publikace.", 409, "receivables_publication_row_too_large");
      break;
    }
    page.push(item); bytes += size;
  }
  return page;
}

function guardSql() {
  return `EXISTS (SELECT 1 FROM receivable_ledger_publications WHERE id = ? AND source_version = ?
    AND revision = ? AND lease_owner = ? AND lease_expires_at > ?)`;
}
function guardValues(source, state, owner, now) { return [PUBLICATION_ID, source.version, state.revision, owner, now]; }
function manualStatusSql(alias = "i") {
  return `CASE WHEN ${alias}.status IN (${MANUAL_STATUSES}) AND
    (${alias}.status IS NOT json_extract(${alias}.raw_payload, '$._ledgerPublication.sourcePaymentStatus')
     OR json_extract(${alias}.raw_payload, '$._ledgerPublication.manualStatus') IN (${MANUAL_STATUSES})) THEN ${alias}.status
    WHEN json_extract(${alias}.raw_payload, '$._ledgerPublication.manualStatus') IN (${MANUAL_STATUSES})
      THEN json_extract(${alias}.raw_payload, '$._ledgerPublication.manualStatus') ELSE NULL END`;
}

async function claimPublication(core, source, owner) {
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + PUBLICATION_LEASE_MS).toISOString();
  const reset = "receivable_ledger_publications.source_version <> excluded.source_version";
  const result = await core.prepare(`INSERT INTO receivable_ledger_publications
    (id,source_batch_id,source_version,mapping_revision,source_synced_through,finance_revision,status,total_rows,lease_owner,lease_expires_at,started_at,updated_at)
    VALUES (?,?,?,?,?,?,'publishing',?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET source_batch_id=excluded.source_batch_id, source_version=excluded.source_version,
    mapping_revision=excluded.mapping_revision, source_synced_through=excluded.source_synced_through, finance_revision=excluded.finance_revision,
    status=CASE WHEN ${reset} OR receivable_ledger_publications.status='error' THEN 'publishing' ELSE receivable_ledger_publications.status END,
    last_row_number=CASE WHEN ${reset} THEN 0 ELSE receivable_ledger_publications.last_row_number END,
    processed_rows=CASE WHEN ${reset} THEN 0 ELSE receivable_ledger_publications.processed_rows END,
    published_rows=CASE WHEN ${reset} THEN 0 ELSE receivable_ledger_publications.published_rows END,
    review_count=CASE WHEN ${reset} THEN 0 ELSE receivable_ledger_publications.review_count END,
    excluded_rows=CASE WHEN ${reset} THEN 0 ELSE receivable_ledger_publications.excluded_rows END,
    total_rows=excluded.total_rows, revision=receivable_ledger_publications.revision+1,
    lease_owner=excluded.lease_owner, lease_expires_at=excluded.lease_expires_at, updated_at=excluded.updated_at, last_error=NULL,
    started_at=CASE WHEN ${reset} THEN excluded.started_at ELSE receivable_ledger_publications.started_at END
    WHERE receivable_ledger_publications.lease_owner IS NULL OR receivable_ledger_publications.lease_expires_at <= ?`)
    .bind(PUBLICATION_ID, source.batch.id, source.version, source.mappingRevision, source.sourceSyncedThrough,
      RECEIVABLES_LEDGER_FINANCE_REVISION, source.totalRows, owner, expires, now, now, now).run();
  return changes(result) === 1;
}

async function commitPublicationPage(core, source, state, owner, page) {
  const now = new Date().toISOString();
  const json = JSON.stringify(page);
  const guard = guardSql();
  const values = guardValues(source, state, owner, now);
  const manual = manualStatusSql();
  const x = (key) => `json_extract(j.value,'$.${key}')`;
  // These source-ID indexes are partial: their nonempty predicates must be
  // explicit in joins/lookups, otherwise SQLite scans the ledger for every JSON row.
  const statements = [
    core.prepare(`INSERT OR IGNORE INTO receivable_customers
      (id,visto_company_id,company_name,ico,dic,automation_status,raw_payload,visto_branch_id,billing_email,standard_due_days,insolvency_status,customer_link_confidence)
      SELECT ${x("customerId")},${x("companyId")},${x("customerName")},${x("ico")},${x("dic")},'dry_run','{}',${x("branchId")},${x("billingEmail")},${x("standardDueDays")},'not_checked','HIGH'
      FROM json_each(?) j WHERE ${x("excluded")}=0 AND ${guard}`).bind(json, ...values),
    core.prepare(`UPDATE receivable_customers AS c SET company_name=COALESCE(NULLIF(${x("sourceCustomerName")},''),c.company_name),
      ico=COALESCE(${x("ico")},c.ico),dic=COALESCE(${x("dic")},c.dic),visto_branch_id=COALESCE(${x("branchId")},c.visto_branch_id),
      billing_email=COALESCE(${x("billingEmail")},c.billing_email),standard_due_days=COALESCE(${x("standardDueDays")},c.standard_due_days),
      customer_link_confidence='HIGH',updated_at=? FROM json_each(?) j
      WHERE c.visto_company_id IS NOT NULL AND c.visto_company_id<>''
      AND c.visto_company_id=${x("companyId")} AND ${x("excluded")}=0 AND ${guard}`).bind(now, json, ...values),
    core.prepare(`INSERT OR IGNORE INTO receivable_invoices
      (id,visto_invoice_id,invoice_number,variable_symbol,customer_id,issue_date,due_date,total_amount,paid_amount,open_amount,currency,status,raw_payload,
       visto_branch_id,customer_manager_id,customer_manager_name,customer_link_confidence,data_quality_flags_json,source_snapshot_batch_id)
      SELECT ${x("ledgerId")},${x("invoiceId")},${x("invoiceNumber")},${x("variableSymbol")},
       (SELECT id FROM receivable_customers WHERE visto_company_id IS NOT NULL AND visto_company_id<>'' AND visto_company_id=${x("companyId")}),${x("issueDate")},${x("dueDate")},${x("total")},${x("paid")},${x("open")},${x("currency")},${x("status")},${x("payload")},
       ${x("branchId")},${x("managerId")},${x("managerName")},'HIGH',${x("flags")},?
      FROM json_each(?) j WHERE ${x("excluded")}=0 AND ${guard}`).bind(source.batch.id, json, ...values),
    core.prepare(`UPDATE receivable_invoices AS i SET invoice_number=${x("invoiceNumber")},variable_symbol=${x("variableSymbol")},
      customer_id=(SELECT id FROM receivable_customers WHERE visto_company_id IS NOT NULL AND visto_company_id<>'' AND visto_company_id=${x("companyId")}),issue_date=${x("issueDate")},due_date=${x("dueDate")},
      total_amount=${x("total")},paid_amount=${x("paid")},open_amount=${x("open")},currency=${x("currency")},
      status=CASE WHEN ${x("review")}=1 THEN 'needs_review' ELSE COALESCE(${manual},${x("status")}) END,
      raw_payload=json_set(${x("payload")},'$._ledgerPublication.manualStatus',${manual}),
      visto_branch_id=${x("branchId")},customer_manager_id=${x("managerId")},customer_manager_name=${x("managerName")},
      customer_link_confidence='HIGH',data_quality_flags_json=${x("flags")},source_snapshot_batch_id=?,updated_at=?
      FROM json_each(?) j WHERE i.visto_invoice_id IS NOT NULL AND i.visto_invoice_id<>''
      AND i.visto_invoice_id=${x("invoiceId")} AND ${x("excluded")}=0 AND ${guard}`).bind(source.batch.id, now, json, ...values),
    core.prepare(`UPDATE receivable_invoices AS i SET status='needs_review',
      raw_payload=json_set(${x("payload")},'$._ledgerPublication.manualStatus',${manual}),
      data_quality_flags_json=${x("flags")},source_snapshot_batch_id=?,updated_at=?
      FROM json_each(?) j WHERE i.visto_invoice_id IS NOT NULL AND i.visto_invoice_id<>''
      AND i.visto_invoice_id=${x("invoiceId")} AND ${x("excluded")}=1 AND ${guard}`).bind(source.batch.id, now, json, ...values),
    core.prepare(`INSERT OR REPLACE INTO receivable_ledger_publication_reviews
      (source_version,source_batch_id,row_number,source_invoice_id,reasons_json,finance_json,excluded,created_at)
      SELECT ?,?,${x("rowNumber")},NULLIF(${x("invoiceId")},''),${x("flags")},${x("finance")},${x("excluded")},?
      FROM json_each(?) j WHERE ${x("review")}=1 AND ${guard}`).bind(source.version, source.batch.id, now, json, ...values),
    core.prepare(`UPDATE receivable_ledger_publications SET last_row_number=?,processed_rows=processed_rows+?,published_rows=published_rows+?,
      review_count=review_count+?,excluded_rows=excluded_rows+?,revision=revision+1,updated_at=?,lease_expires_at=?
      WHERE id=? AND ${guard}`).bind(page.at(-1).rowNumber, page.length,
      page.filter((r) => !r.excluded).length, page.filter((r) => r.review).length, page.filter((r) => r.excluded).length,
      now, new Date(Date.now() + PUBLICATION_LEASE_MS).toISOString(), PUBLICATION_ID, ...values)
  ];
  const results = await core.batch(statements);
  if (changes(results.at(-1)) !== 1) throw new ReceivablesLedgerSyncError("Publikace ztratila zámek. Uložený postup zůstává bezpečně obnovitelný.", 409, "receivables_publication_lease_lost");
}

async function assertSourceCurrent(env, source, lease) {
  await lease.assertOwned();
  const current = await sourceState(env);
  if (current.waitingReason || current.version !== source.version) {
    throw new ReceivablesLedgerSyncError("Zdroj se během publikace změnil. Další běh použije aktuální verzi.", 409, "receivables_publication_source_changed");
  }
}

async function acknowledgePublication(source, state, lease) {
  await lease.assertOwned();
  const latest = await source.archive.prepare("SELECT parser_summary_json FROM receivable_import_batches WHERE id=?").bind(source.batch.id).first();
  const summary = parseJson(latest?.parser_summary_json, {});
  if (cleanString(summary.mappingRevision) !== source.mappingRevision || summary.reconciliationApplying === true) return false;
  summary.ledgerPublication = { sourceVersion: source.version, mappingRevision: source.mappingRevision,
    syncedThrough: source.sourceSyncedThrough, financeRevision: RECEIVABLES_LEDGER_FINANCE_REVISION,
    referencesRevision: source.references.revision || null,
    dictionaryRevision: source.dictionaries.currency?.revision || null,
    statusDictionaryRevision: source.dictionaries.status?.revision || null,
    totalRows: source.totalRows, publishedRows: numberValue(state.published_rows), reviewCount: numberValue(state.review_count),
    status: state.status, publishedAt: state.published_at };
  const result = await source.archive.prepare(`UPDATE receivable_import_batches SET parser_summary_json=?
    WHERE id=? AND json_extract(parser_summary_json,'$.mappingRevision')=?
    AND COALESCE(json_extract(parser_summary_json,'$.reconciliationApplying'),0)=0`)
    .bind(JSON.stringify(summary), source.batch.id, source.mappingRevision).run();
  return changes(result) === 1;
}

async function publishVistosLedger(env, payload, lease) {
  const core = getCoreDatabase(env, { required: false });
  if (!core) return publicationResult(await getReceivablesLedgerPublicationStatus(env));
  let source = await sourceState(env);
  if (source.waitingReason) return publicationResult(publicationStatus(source, await publicationRow(core)));
  if (cleanString(payload.batchId) && cleanString(payload.batchId) !== source.batch.id) {
    throw new ReceivablesLedgerSyncError("Publikovat lze jen aktuální dokončený zdroj.", 409, "receivables_publication_source_changed");
  }
  if (!source.summary.mappingRevision) {
    await lease.assertOwned();
    const summary = { ...source.summary, mappingRevision: crypto.randomUUID() };
    await source.archive.prepare("UPDATE receivable_import_batches SET parser_summary_json=? WHERE id=?")
      .bind(JSON.stringify(summary), source.batch.id).run();
    source = await sourceState(env);
  }
  const owner = randomId("ledger-publisher");
  if (!await claimPublication(core, source, owner)) {
    return publicationResult(publicationStatus(source, await publicationRow(core), "publication_busy"));
  }
  let state = await publicationRow(core);
  let wrote = false;
  let pages = 0;
  let attempts = 0;
  let overloadRecoveries = 0;
  let recoveredPages = 0;
  const start = Date.now();
  try {
    // Retain current diagnostics plus the last completed publication, never old accumulated reviews.
    await core.prepare(`DELETE FROM receivable_ledger_publication_reviews WHERE source_version<>?
      AND source_version<>COALESCE(?, '') AND ${guardSql()}`)
      .bind(source.version, state.published_source_version, ...guardValues(source, state, owner, new Date().toISOString())).run();
    const maxPages = Math.max(1, boundedInteger(payload.maxPages, 20, 20));
    let limit = Math.max(1, boundedInteger(payload.limit, 250, 250));
    while (state.processed_rows < source.totalRows && attempts < maxPages && Date.now() - start < PUBLICATION_BUDGET_MS) {
      let page = [];
      attempts += 1;
      try {
        await assertSourceCurrent(env, source, lease);
        page = await readPublicationPage(source, state.last_row_number, limit);
        if (!page.length) throw new ReceivablesLedgerSyncError("Ve zdroji chybí očekávané řádky.", 409, "receivables_publication_source_rows_missing");
        await lease.assertOwned();
        await commitPublicationPage(core, source, state, owner, page);
        const observed = await publicationRow(core);
        state = observed;
        wrote = true; pages += 1;
      } catch (error) {
        if (!isPublicationOverload(error)) throw error;
        // The batch and its counters commit atomically. Never replay an
        // uncertain write from a guessed cursor, even when D1 lost its reply.
        const observed = await publicationRow(core);
        const outcome = publicationPageOutcome(state, observed, page, owner);
        if (outcome === "unverified") throw new ReceivablesLedgerSyncError(
          "Výsledek publikační dávky nelze bezpečně potvrdit. Další zápis byl zastaven.",
          409, "receivables_publication_progress_unverified");
        state = observed;
        if (outcome === "committed") { wrote = true; pages += 1; recoveredPages += 1; }
        if (state.processed_rows === source.totalRows) break;
        const delay = PUBLICATION_OVERLOAD_BASE_DELAY_MS * 2 ** overloadRecoveries;
        if (overloadRecoveries >= PUBLICATION_OVERLOAD_RECOVERIES || attempts >= maxPages
            || Date.now() - start + delay >= PUBLICATION_BUDGET_MS) {
          if (outcome === "committed") break;
          throw error;
        }
        overloadRecoveries += 1;
        limit = Math.max(1, Math.floor(limit / 2));
        await new Promise(resolve => setTimeout(resolve, delay));
        // Recheck the source version and both leases on the next iteration.
      }
    }
    if (state.processed_rows === source.totalRows && !["published", "published_with_review"].includes(state.status)) {
      await assertSourceCurrent(env, source, lease);
      const now = new Date().toISOString();
      const result = await core.prepare(`UPDATE receivable_ledger_publications SET status=?,published_source_version=source_version,
        published_source_synced_through=source_synced_through,published_at=?,published_total_rows=published_rows,published_review_count=review_count,
        revision=revision+1,updated_at=?,last_error=NULL WHERE id=? AND processed_rows=total_rows AND ${guardSql()}`)
        .bind(state.review_count ? "published_with_review" : "published", now, now, PUBLICATION_ID, ...guardValues(source, state, owner, now)).run();
      if (changes(result) !== 1) throw new ReceivablesLedgerSyncError("Dokončení publikace ztratilo zámek.", 409, "receivables_publication_lease_lost");
      state = await publicationRow(core);
    }
    let runnerAcknowledged = false;
    if (["published", "published_with_review"].includes(state.status)) {
      try { runnerAcknowledged = await acknowledgePublication(source, state, lease); }
      catch { runnerAcknowledged = false; } // CORE committed: next run safely retries only this acknowledgement.
    }
    return publicationResult(publicationStatus(source, state), {
      writesLedger: wrote, pages, attempts, overloadRecoveries, recoveredPages, runnerAcknowledged
    });
  } catch (error) {
    await core.prepare(`UPDATE receivable_ledger_publications SET status='error',last_error=?,updated_at=?
      WHERE id=? AND source_version=? AND lease_owner=?`)
      .bind(cleanString(error.code || error.message).slice(0, 500), new Date().toISOString(), PUBLICATION_ID, source.version, owner).run().catch(() => {});
    throw error;
  } finally {
    await core.prepare(`UPDATE receivable_ledger_publications SET lease_owner=NULL,lease_expires_at=NULL
      WHERE id=? AND source_version=? AND lease_owner=?`).bind(PUBLICATION_ID, source.version, owner).run();
  }
}

export async function syncReceivablesVistosLedger(env, payload = {}, user = null) {
  try {
    if (payload.persist !== true) {
      const source = await sourceState(env, payload.batchId);
      if (cleanString(payload.batchId) && !source.batch) throw new ReceivablesLedgerSyncError("Vistos snapshot nebyl nalezen.", 404, "receivables_vistos_snapshot_missing");
      if (source.batch && source.batch.status !== "snapshot") throw new ReceivablesLedgerSyncError("Vistos snapshot ještě není dokončený.", 409, "receivables_vistos_snapshot_not_complete");
      if (!source.batch) return { ...publicationResult(publicationStatus(source, null)), persisted: false };
      const offset = boundedInteger(payload.offset, 0, 10_000_000);
      const limit = Math.max(1, boundedInteger(payload.limit, 100, 250));
      const rows = await source.archive.prepare(`SELECT row_number,preview_status,issue_code,normalized_json,raw_payload FROM receivable_import_rows
        WHERE batch_id=? ORDER BY row_number LIMIT ? OFFSET ?`).bind(source.batch.id, limit, offset).all();
      const preview = (rows.results || []).map((row) => normalizedPublicationRow(row, source));
      return { apiStatus: "ready", batchId: source.batch.id, offset, nextOffset: offset + preview.length, limit, totalRows: source.totalRows,
        done: offset + preview.length >= source.totalRows, persisted: false, writesLedger: false,
        summary: { processed: preview.length, ready: preview.filter((r) => !r.review).length, review: preview.filter((r) => r.review).length,
          skipped: preview.filter((r) => r.excluded).length, invoiceCount: preview.filter((r) => !r.excluded).length },
        sendsCustomerCommunication: false, startsAutomation: false };
    }
    return await withReceivablesVistosInvoiceSnapshotLease(env, { triggeredBy: "ledger-publication", onBusy: async () =>
      publicationResult({ ...await getReceivablesLedgerPublicationStatus(env), status: "waiting", waitingReason: "source_busy", stale: true }) },
      (lease) => publishVistosLedger(env, payload, lease));
  } catch (error) { throw receivablesLedgerSyncError(error); }
}

export async function syncReceivablesBankLedger(env, payload = {}, user = null) {
  const db = database(env, true);
  const offset = boundedInteger(payload.offset, 0, 10_000_000);
  const limit = Math.max(1, boundedInteger(payload.limit, 100, 250));
  try {
    const batch = await selectedBatch(db, BANK_IMPORT_KIND, payload.batchId);
    if (!batch) throw new ReceivablesLedgerSyncError("Bankovní import batch nebyl nalezen.", 404, "receivables_bank_batch_missing");
    const rowsResult = await db.prepare(`
      SELECT row_number, preview_status, issue_code, normalized_json
      FROM receivable_import_rows
      WHERE batch_id = ?
      ORDER BY row_number ASC
      LIMIT ? OFFSET ?
    `).bind(batch.id, limit, offset).all();
    const rows = rowsResult.results || [];
    const statements = [];
    const summary = { processed: rows.length, imported: 0, skipped: 0, review: 0 };
    for (const row of rows) {
      const payment = parseJson(row.normalized_json, {});
      const bankTransactionId = cleanString(payment.bankTransactionId);
      const source = cleanString(payment.source || batch.source || "kb_csv");
      if (!bankTransactionId) {
        summary.skipped += 1;
        summary.review += 1;
        continue;
      }
      const paymentId = stableId("receivable-payment", `${source}:${bankTransactionId}`);
      const flags = Array.isArray(payment.dataQualityFlags) ? payment.dataQualityFlags : [];
      summary.imported += 1;
      if (cleanString(row.preview_status) === "needs_review" || cleanString(row.preview_status) === "review") summary.review += 1;
      statements.push(
        db.prepare(`
          INSERT OR IGNORE INTO receivable_payment_transactions (
            id, source, bank_transaction_id, booking_date, value_date, transaction_type, amount,
            currency, variable_symbol, constant_symbol, specific_symbol, counterparty_name,
            counterparty_account, message, raw_payload, import_batch_id, data_quality_flags_json, content_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          paymentId,
          source,
          bankTransactionId,
          cleanString(payment.bookingDate) || null,
          cleanString(payment.valueDate) || null,
          cleanString(payment.transactionType) || null,
          numberValue(payment.amount),
          cleanString(payment.currency || "CZK"),
          cleanString(payment.variableSymbol) || null,
          cleanString(payment.constantSymbol) || null,
          cleanString(payment.specificSymbol) || null,
          cleanString(payment.counterpartyName) || null,
          cleanString(payment.counterpartyAccount) || null,
          cleanString(payment.message) || null,
          safeJson(payment, {}),
          batch.id,
          safeJson(flags, []),
          cleanString(batch.content_sha256) || null
        ),
        db.prepare(`
          UPDATE receivable_payment_transactions
          SET booking_date = ?, value_date = ?, transaction_type = ?, amount = ?, currency = ?,
              variable_symbol = ?, constant_symbol = ?, specific_symbol = ?, counterparty_name = ?,
              counterparty_account = ?, message = ?, raw_payload = ?, import_batch_id = ?,
              data_quality_flags_json = ?, content_hash = ?
          WHERE source = ? AND bank_transaction_id = ?
        `).bind(
          cleanString(payment.bookingDate) || null,
          cleanString(payment.valueDate) || null,
          cleanString(payment.transactionType) || null,
          numberValue(payment.amount),
          cleanString(payment.currency || "CZK"),
          cleanString(payment.variableSymbol) || null,
          cleanString(payment.constantSymbol) || null,
          cleanString(payment.specificSymbol) || null,
          cleanString(payment.counterpartyName) || null,
          cleanString(payment.counterpartyAccount) || null,
          cleanString(payment.message) || null,
          safeJson(payment, {}),
          batch.id,
          safeJson(flags, []),
          cleanString(batch.content_sha256) || null,
          source,
          bankTransactionId
        )
      );
    }
    const nextOffset = offset + rows.length;
    const totalRows = numberValue(batch.row_count);
    const done = rows.length < limit || (totalRows > 0 && nextOffset >= totalRows);
    if (payload.persist === true && statements.length) {
      await runStatements(db, statements);
      await db.prepare(`
        INSERT INTO receivable_audit_log (
          id, entity_type, entity_id, action, actor_user_id, reason, after_json
        ) VALUES (?, 'receivable_import_batch', ?, 'bank_ledger_sync_chunk', ?, ?, ?)
      `).bind(
        randomId("receivable-audit"),
        batch.id,
        cleanString(user?.id) || null,
        `offset=${offset};limit=${limit}`,
        safeJson(summary, {})
      ).run();
    }
    return {
      apiStatus: "ready",
      batchId: batch.id,
      offset,
      nextOffset,
      limit,
      totalRows,
      done,
      persisted: payload.persist === true,
      summary,
      sendsCustomerCommunication: false,
      startsAutomation: false
    };
  } catch (error) {
    throw receivablesLedgerSyncError(error);
  }
}

export function receivablesLedgerSyncError(error) {
  if (error instanceof ReceivablesLedgerSyncError) return error;
  if (error?.code === "receivables_snapshot_lease_lost") {
    return new ReceivablesLedgerSyncError(error.message, 409, error.code);
  }
  const message = cleanString(error?.message);
  if (/no such table|no such column/i.test(message)) {
    return new ReceivablesLedgerSyncError(
      "Ledger Pohledávek není připravený. Je potřeba migrace CORE 0011_receivable_ledger_publications.sql a tabulky Pohledávek.",
      503,
      "receivables_ledger_migration_missing"
    );
  }
  console.error("receivables.ledger_sync_failed", { message });
  return new ReceivablesLedgerSyncError("Ledger synchronizaci se nepodařilo připravit.", 500, "receivables_ledger_sync_failed");
}
