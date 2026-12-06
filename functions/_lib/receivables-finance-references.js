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
  for (const [kind, field] of [['currency', 'Currency_FK'], ['status', 'Status_FK']]) {
    const item = dictionaries?.[kind];
    if (item?.status !== 'verified' || item.field !== field || !item.reference || !item.revision || !item.observedAt) continue;
    retained[kind] = item;
  }
  if (!Object.values(retained).some(item => item?.status === 'verified')) return current;
  // An unavailable later read cannot erase an earlier verified dictionary.
  const value = { dictionaries: retained, revision: crypto.randomUUID(), observedAt: new Date().toISOString() };
  await db.prepare("INSERT INTO receivable_import_batches(id,source,import_kind,status,row_count,parser_summary_json,raw_payload) VALUES(?,'vistos',?,'verified',0,?,'{}') ON CONFLICT(id) DO UPDATE SET parser_summary_json=excluded.parser_summary_json,status='verified',updated_at=CURRENT_TIMESTAMP")
    .bind(RECEIVABLES_FINANCE_REFERENCE_ID, KIND, JSON.stringify(value)).run();
  return { dictionaries: retained, mappingOptions: receivablesFinanceReferenceOptions(retained), revision: value.revision };
}
