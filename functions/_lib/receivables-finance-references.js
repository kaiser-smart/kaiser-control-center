import { getArchiveDatabase } from './databases.js';

export const RECEIVABLES_FINANCE_REFERENCE_ID = 'receivable-vistos-finance-references';
const KIND = 'vistos_finance_references';
const empty = () => ({ dictionaries: {}, mappingOptions: {}, revision: null });

export function receivablesFinanceReferenceOptions(dictionaries = {}) {
  const currency = dictionaries.currency, status = dictionaries.status;
  return {
    currencyMappingVerified: currency?.status === 'verified',
    currencyCodeBySourceId: currency?.status === 'verified' ? currency.codeById || {} : {},
    currencyMappingRevision: currency?.status === 'verified' ? currency.revision || null : null,
    statusMappingVerified: status?.status === 'verified',
    statusCaptionBySourceId: status?.status === 'verified' ? status.labelById || {} : {},
    statusMappingRevision: status?.status === 'verified' ? status.revision || null : null
  };
}

export async function getReceivablesFinanceReferences(env) {
  const db = getArchiveDatabase(env, { required: false });
  if (!db) return empty();
  const row = await db.prepare('SELECT parser_summary_json FROM receivable_import_batches WHERE id=? AND import_kind=?')
    .bind(RECEIVABLES_FINANCE_REFERENCE_ID, KIND).first();
  if (!row) return empty();
  let value;
  try { value = JSON.parse(row.parser_summary_json); } catch { return empty(); }
  if (!value || typeof value !== 'object' || !value.dictionaries || !value.revision) return empty();
  return { dictionaries: value.dictionaries, mappingOptions: receivablesFinanceReferenceOptions(value.dictionaries), revision: value.revision };
}

export async function getReceivablesFinanceReferenceOptions(env) {
  return (await getReceivablesFinanceReferences(env)).mappingOptions;
}

// Called only under the shared source lease, with server-probed schema references.
// The HTTP endpoint deliberately accepts no mapping or dictionary from its caller.
export async function persistReceivablesFinanceReferences(env, dictionaries) {
  const db = getArchiveDatabase(env), current = await getReceivablesFinanceReferences(env);
  const retained = { ...current.dictionaries };
  let invalidated = false;
  const referenceKey = value => typeof value === 'string' ? value : value?.kind && value?.name ? `${value.kind}:${value.name}` : null;
  for (const [kind, field] of [['currency', 'Currency_FK'], ['status', 'Status_FK']]) {
    const item = dictionaries?.[kind];
    if (item?.field !== field) continue;
    if (item.status === 'verified' && item.reference && item.revision && item.observedAt) { retained[kind] = item; continue; }
    const previous = retained[kind], observed = referenceKey(item.reference);
    const changedReference = previous?.status === 'verified' && observed && observed !== referenceKey(previous.reference);
    const removedReference = previous?.status === 'verified' && item.schemaReferenceObserved === true && !observed;
    if (changedReference || removedReference) {
      // A known schema change invalidates the former numeric-ID interpretation.
      // Keep provenance, but expose explicit MappingVerified:false to consumers.
      retained[kind] = { field, reference: item.reference || null, status: 'unverified', reason: 'schema_reference_changed',
        latestReadReason: item.reason || null, observedAt: item.observedAt || new Date().toISOString(),
        revision: crypto.randomUUID(), previousRevision: previous.revision, previousReference: previous.reference };
      invalidated = true;
    }
  }
  if (!invalidated && !Object.values(retained).some(item => item?.status === 'verified')) return current;
  // A transient read of the same reference cannot erase a verified dictionary;
  // a confirmed different schema reference must never inherit its mapping.
  const value = { dictionaries: retained, revision: crypto.randomUUID(), observedAt: new Date().toISOString() };
  const status = ['currency', 'status'].every(kind => retained[kind]?.status === 'verified') ? 'verified'
    : Object.values(retained).some(item => item?.status === 'verified') ? 'partial' : 'unverified';
  await db.prepare("INSERT INTO receivable_import_batches(id,source,import_kind,status,row_count,parser_summary_json,raw_payload) VALUES(?,'vistos',?,?,0,?,'{}') ON CONFLICT(id) DO UPDATE SET parser_summary_json=excluded.parser_summary_json,status=excluded.status,updated_at=CURRENT_TIMESTAMP")
    .bind(RECEIVABLES_FINANCE_REFERENCE_ID, KIND, status, JSON.stringify(value)).run();
  return { dictionaries: retained, mappingOptions: receivablesFinanceReferenceOptions(retained), revision: value.revision };
}
