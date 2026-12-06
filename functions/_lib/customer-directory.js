import { getVistosPage, getVistosSchemaEntity, loginVistosExecute } from './vistos-execute-client.js';
import { vistosSchemaColumnNames } from './vistos-contacts-audit.js';
import { numericId } from './vistos-values.js';

// Read-only views of the provider, not a second customer master or the receivables audit.
// Every request reads one bounded page. A caption with a source ID remains a source
// reference: it does not prove that Parent_FK targets a DirectoryWithBranch record.
const DEFINITIONS = Object.freeze({
  companies: {
    entity: 'DirectoryWithBranch',
    fields: ['Id', 'Name', 'c_ShortName', 'RegNumber', 'VATNumber', 'BillingAddressStreet',
      'BillingAddressCity', 'BillingAddressPostalCode', 'Email', 'Email1', 'EmailInvoicing',
      'Phone', 'PhoneNumber', 'Mobile', 'Parent_FK', 'Created', 'Modified']
  },
  contacts: {
    entity: 'Contact',
    fields: ['Id', 'FirstName', 'LastName', 'MiddleName', 'Name', 'Email1', 'EmailInvoicing',
      'Phone', 'PhoneNumber', 'Mobile', 'Parent_FK', 'Status_FK', 'Created', 'Modified', 'DoNotWorkCompany']
  }
});

export const CUSTOMER_DIRECTORY_LIMITS = Object.freeze({ pageSize: 50, defaultPageSize: 25, maxOffset: 10000000,
  maxLogicalCalls: 9, deadlineMs: 25000 });

class DirectoryError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, status) { throw new DirectoryError(code, message, status); }
function scalar(value) {
  if (typeof value === 'string') return value.trim().slice(0, 1000) || null;
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}
function present(value) { return value !== undefined && value !== null && value !== ''; }

export function customerDirectoryQuery(searchParams, kind) {
  if (!DEFINITIONS[kind]) fail('customer_directory_unknown', 'Neznámý seznam zákazníků.', 400);
  const allowed = new Set(['page', 'pageSize', 'id', ...(kind === 'contacts' ? ['companyId'] : [])]);
  for (const key of searchParams.keys()) {
    if (!allowed.has(key) || searchParams.getAll(key).length !== 1) {
      fail('customer_query_unsupported', 'Tento filtr seznam nepodporuje. Vyhledávání se týká pouze načtené stránky.', 400);
    }
  }
  const integer = (key, fallback, min, max) => {
    const raw = searchParams.get(key);
    if (raw === null) return fallback;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min || Number(raw) > max) {
      fail('customer_query_invalid', 'Neplatné stránkování seznamu.', 400);
    }
    return Number(raw);
  };
  const pageSize = integer('pageSize', CUSTOMER_DIRECTORY_LIMITS.defaultPageSize, 1, CUSTOMER_DIRECTORY_LIMITS.pageSize);
  const page = integer('page', 1, 1, CUSTOMER_DIRECTORY_LIMITS.maxOffset + 1);
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset) || offset > CUSTOMER_DIRECTORY_LIMITS.maxOffset) {
    fail('customer_query_invalid', 'Požadovaná stránka je mimo povolený rozsah.', 400);
  }
  const id = searchParams.has('id') ? numericId(searchParams.get('id')) : null;
  const companyId = searchParams.has('companyId') ? numericId(searchParams.get('companyId')) : null;
  if ((searchParams.has('id') && !id) || (searchParams.has('companyId') && !companyId)
    || (id && (companyId || page !== 1))) {
    fail('customer_query_invalid', 'Použijte jedno platné zdrojové ID; přesné hledání ID je dostupné na první stránce.', 400);
  }
  return { page, pageSize, offset, id, companyId };
}

export function customerSourceReference(row, field, available = true) {
  const base = { id: null, name: null, state: 'missing', sourceField: field, targetTypeVerified: false };
  if (!available) return { ...base, state: 'unavailable' };
  const ids = [], captions = [];
  let invalid = false, seen = false;
  const addId = value => {
    if (!present(value)) return;
    seen = true;
    const id = numericId(value);
    if (id) ids.push(id); else invalid = true;
  };
  for (const suffix of ['_RecordId', '.RecordId', '_Id']) addId(row?.[`${field}${suffix}`]);
  for (const suffix of ['_Caption', '.Caption']) {
    const value = row?.[`${field}${suffix}`];
    if (present(value)) { seen = true; const caption = scalar(value); if (caption) captions.push(caption); else invalid = true; }
  }
  const raw = row?.[field];
  if (present(raw)) {
    seen = true;
    if (typeof raw === 'number') addId(raw);
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const key of ['Id', 'id', 'RecordId']) if (Object.hasOwn(raw, key)) addId(raw[key]);
      if (!['Id', 'id', 'RecordId'].some(key => Object.hasOwn(raw, key))) invalid = true;
      if (present(raw.Caption)) { const caption = scalar(raw.Caption); if (caption) captions.push(caption); else invalid = true; }
    } else if (typeof raw === 'string') {
      // List FK strings can be captions (even numeric captions). They are not IDs.
      if (!/^\d+$/.test(raw.trim())) captions.push(scalar(raw));
    } else invalid = true;
  }
  const distinctIds = [...new Set(ids)], distinctCaptions = [...new Set(captions.filter(Boolean))];
  if (distinctIds.length > 1 || distinctCaptions.length > 1) return { ...base, state: 'conflict' };
  if (invalid || (seen && distinctIds.length !== 1)) return { ...base, state: 'invalid' };
  if (!seen) return base;
  return { ...base, id: distinctIds[0], name: distinctCaptions[0] || null, state: 'source_reference' };
}

function mapRow(row, kind, fields) {
  const get = key => fields.has(key) ? scalar(row[key]) : null;
  const phone = ['Phone', 'PhoneNumber', 'Mobile'].map(get).find(Boolean) || null;
  const common = { id: numericId(row.Id), createdAt: get('Created'), modifiedAt: get('Modified') };
  const parent = customerSourceReference(row, 'Parent_FK', fields.has('Parent_FK'));
  if (kind === 'companies') return {
    ...common, name: get('Name'), shortName: get('c_ShortName'), ico: get('RegNumber'), vatId: get('VATNumber'),
    address: { street: get('BillingAddressStreet'), city: get('BillingAddressCity'), postalCode: get('BillingAddressPostalCode') },
    // Same email precedence as the existing Directory-derived customer metadata;
    // each candidate still has to exist in this entity's runtime schema.
    email: get('Email') || get('Email1'), billingEmail: get('EmailInvoicing'), phone, parent
  };
  return {
    ...common, firstName: get('FirstName'), lastName: get('LastName'),
    displayName: ['FirstName', 'MiddleName', 'LastName'].map(get).filter(Boolean).join(' ') || get('Name'),
    email: get('Email1'), billingEmail: get('EmailInvoicing'), phone, company: parent,
    status: customerSourceReference(row, 'Status_FK', fields.has('Status_FK')),
    leftCompany: fields.has('DoNotWorkCompany') && typeof row.DoNotWorkCompany === 'boolean' ? row.DoNotWorkCompany : null
  };
}

function validatePage(result, start, length, filter) {
  if (!result.countEvidence?.totalReported || !result.countEvidence?.filteredReported
    || !Number.isSafeInteger(result.total) || !Number.isSafeInteger(result.filtered)
    || result.filtered < 0 || result.total < result.filtered || (!filter && result.total !== result.filtered)) {
    fail('customer_source_count_unverified', 'Zdroj nepotvrdil počet záznamů. Seznam nelze vydávat za úplný.');
  }
  if (!Array.isArray(result.rows) || result.rows.length !== Math.max(0, Math.min(length, result.filtered - start))) {
    fail('customer_source_page_unverified', 'Zdroj nevrátil očekávaný rozsah stránky. Obnovte seznam později.');
  }
  let previous = 0;
  for (const row of result.rows) {
    const id = numericId(row?.Id);
    if (!id) fail('customer_source_identity_unverified', 'U záznamu nelze ověřit zdrojové ID.');
    if (Number(id) <= previous) fail('customer_source_order_unverified', 'Zdroj nepotvrdil jednoznačné pořadí záznamů.');
    previous = Number(id);
    if (filter?.Id !== undefined && id !== String(filter.Id)) {
      fail('customer_source_filter_unverified', 'Zdroj nepotvrdil požadovaný filtr. Cizí záznamy se nezobrazí.');
    }
    if (filter?.Parent_FK !== undefined) {
      const reference = customerSourceReference(row, 'Parent_FK');
      if (reference.state !== 'source_reference' || reference.id !== String(filter.Parent_FK)) {
        fail('customer_source_filter_unverified', 'Zdroj nepotvrdil jednoznačnou vazbu požadovaného subjektu.');
      }
    }
  }
  if (filter?.Id !== undefined && result.filtered > 1) {
    fail('customer_source_identity_unverified', 'Zdrojové ID neoznačuje právě jeden záznam.');
  }
  return result;
}

function sameCounts(a, b) {
  if (a.total !== b.total || a.filtered !== b.filtered) {
    fail('customer_source_changed', 'Počet záznamů se během načítání změnil. Obnovte seznam.');
  }
}

export async function readCustomerDirectory(env, kind, searchParams) {
  const query = customerDirectoryQuery(searchParams, kind);
  const definition = DEFINITIONS[kind];
  const readEnv = { ...env, VISTOS_EXACT_DECIMALS: true,
    syncRequestDeadline: Math.min(Date.now() + CUSTOMER_DIRECTORY_LIMITS.deadlineMs, Number(env?.syncRequestDeadline) || Infinity) };
  let calls = 0;
  const call = async operation => {
    if (++calls > CUSTOMER_DIRECTORY_LIMITS.maxLogicalCalls) fail('customer_read_limit', 'Kontrola zdroje překročila bezpečný rozsah.');
    return operation();
  };
  const session = await call(() => loginVistosExecute(readEnv));
  const schema = await call(() => getVistosSchemaEntity(readEnv, session, definition.entity));
  const declaredEntity = schema?.data?.EntityName || schema?.EntityName;
  if (declaredEntity && declaredEntity !== definition.entity) {
    fail('customer_source_schema_unverified', 'Zdroj nepotvrdil schéma požadovaného seznamu.');
  }
  const schemaFields = new Set(vistosSchemaColumnNames(schema));
  if (!schemaFields.has('Id') || (kind === 'companies' && !schemaFields.has('Name'))
    || (query.companyId && !schemaFields.has('Parent_FK'))) {
    fail('customer_source_schema_unverified', 'Zdroj neposkytl pole potřebná pro bezpečné čtení seznamu.');
  }
  const columns = definition.fields.filter(field => schemaFields.has(field));
  const fields = new Set(columns);
  const filter = query.id ? { Id: Number(query.id) } : query.companyId ? { Parent_FK: Number(query.companyId) } : null;
  const page = async (start, length, requestedFilter = filter, requestedColumns = columns) => {
    const result = await call(() => getVistosPage(readEnv, session, definition.entity, requestedColumns,
      requestedFilter, start, length, { order: 'Id asc' }));
    return validatePage(result, start, length, requestedFilter);
  };
  const current = await page(query.offset, query.pageSize);
  if (query.page > 1 && query.offset >= current.filtered) {
    fail('customer_page_out_of_range', 'Tato stránka již neexistuje. Vraťte se na první stránku.', 409);
  }
  const repeated = await page(query.offset, Math.min(query.pageSize, 2));
  sameCounts(current, repeated);
  if (JSON.stringify(current.rows.slice(0, 2).map(row => numericId(row.Id)))
    !== JSON.stringify(repeated.rows.map(row => numericId(row.Id)))) {
    fail('customer_source_order_unverified', 'Pořadí záznamů se během načítání změnilo. Obnovte seznam.');
  }
  if (query.offset > 0) {
    const previous = await page(query.offset - 1, 1);
    sameCounts(current, previous);
    if (Number(previous.rows[0]?.Id) >= Number(current.rows[0]?.Id)) {
      fail('customer_source_order_unverified', 'Zdroj nepotvrdil hranici požadované stránky.');
    }
  } else if (current.filtered > 1) {
    // Opposite ordering distinguishes a respected sort from an accidentally
    // ascending first page when a provider silently ignores SortOrder.
    const reverseColumns = query.companyId ? ['Id', 'Parent_FK'] : ['Id'];
    const reverse = await call(() => getVistosPage(readEnv, session, definition.entity, reverseColumns, filter, 0, 1, { order: 'Id desc' }));
    const checkedReverse = validatePage(reverse, 0, 1, filter);
    sameCounts(current, checkedReverse);
    const reverseId = numericId(reverse.rows[0]?.Id), lastId = numericId(current.rows.at(-1)?.Id);
    if (!reverseId || Number(reverseId) <= Number(current.rows[0]?.Id)
      || (current.filtered === current.rows.length ? reverseId !== lastId : Number(reverseId) <= Number(lastId))) {
      fail('customer_source_order_unverified', 'Zdroj nepotvrdil požadované řazení podle ID.');
    }
  }
  if (filter) {
    const field = query.id ? 'Id' : 'Parent_FK';
    // Zero is not a valid source identity. An ignored equality filter must not
    // silently become an unfiltered page, including a coincidentally matching row.
    const negative = await page(0, 1, { [field]: 0 }, columns);
    if (negative.total !== current.total || negative.filtered !== 0 || negative.rows.length) {
      fail('customer_source_filter_unverified', 'Zdroj nepotvrdil přesný filtr identifikátoru.');
    }
    if (current.filtered === 0) {
      // A reported zero alone cannot prove a working filter. Verify it against a
      // known existing row as well; no fallback to another entity or whole scan.
      const control = await page(0, 1, null);
      if (control.total !== current.total) fail('customer_source_changed', 'Počet záznamů se během načítání změnil. Obnovte seznam.');
      if (control.total > 0) {
        const controlId = query.id ? numericId(control.rows[0]?.Id)
          : customerSourceReference(control.rows[0], 'Parent_FK').id;
        if (!controlId) fail('customer_source_filter_unverified', 'Prázdný výsledek nelze nezávisle ověřit.');
        const positive = await page(0, 1, { [field]: Number(controlId) });
        if (positive.total !== current.total || positive.filtered < 1
          || numericId(positive.rows[0]?.Id) !== numericId(control.rows[0]?.Id)) {
          fail('customer_source_filter_unverified', 'Zdroj nepotvrdil funkčnost filtru pro existující záznam.');
        }
      }
    }
  }
  const loadedAt = new Date().toISOString();
  return {
    status: current.filtered ? 'ready' : 'empty', readOnly: true, writesBusinessData: false,
    rows: current.rows.map(row => mapRow(row, kind, fields)),
    pagination: { page: query.page, pageSize: query.pageSize, total: current.filtered, returned: current.rows.length,
      hasNext: query.offset + current.rows.length < current.filtered, hasPrevious: query.page > 1 },
    source: { provider: 'vistos', entity: definition.entity, mode: 'live', loadedAt,
      totalRecords: current.total, countVerified: true, orderVerified: true, filterVerified: true,
      orderEvidence: query.offset > 0 ? 'page_recheck_and_previous_boundary' : current.filtered > 1 ? 'page_recheck_and_reverse_probe' : 'page_recheck',
      snapshotIsolationVerified: false, filter: filter || null, logicalCalls: calls,
      fields: columns, unavailableFields: definition.fields.filter(field => !fields.has(field)), sourceTimeZoneVerified: false },
    capabilities: { write: false, globalSearch: false }
  };
}

export function customerDirectoryError(error, kind) {
  let status = 502, code = 'customer_source_unavailable', message = 'Data ze zdroje se nepodařilo načíst. Zkuste to později.';
  if (error instanceof DirectoryError) {
    status = error.status; code = error.code; message = error.message;
  } else if (error?.code === 'vistos_request_budget_exhausted') {
    status = 429; code = error.code; message = 'Zdroj nyní dosáhl limitu požadavků. Zkuste seznam načíst později.';
  } else if (Number(error?.upstreamStatus) === 429) {
    status = 429; code = 'customer_source_rate_limited'; message = 'Zdroj nyní dosáhl limitu požadavků. Zkuste seznam načíst později.';
  } else if (['vistos_api_not_configured', 'vistos_budget_storage_missing', 'vistos_request_budget_unverified', 'writer_deadline_exceeded'].includes(error?.code)) {
    status = 503; code = error.code; message = 'Čtení zdroje nyní není dostupné. Zkuste seznam načíst později.';
  } else if ([401, 403, 215].includes(Number(error?.upstreamStatus)) || /unauthorized/i.test(error?.upstreamApiStatus || '')) {
    code = 'customer_source_permission_denied'; message = 'Vistos nepovolil čtení tohoto seznamu.';
  }
  return { status, body: { status: code === 'customer_source_unavailable' ? 'error' : 'blocked', code, error: message,
    readOnly: true, writesBusinessData: false, rows: [],
    source: { provider: 'vistos', entity: DEFINITIONS[kind]?.entity || null, mode: 'live', loadedAt: null },
    capabilities: { write: false, globalSearch: false } } };
}
