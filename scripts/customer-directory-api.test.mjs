import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionCookie } from '../functions/_lib/auth.js';
import { CUSTOMER_DIRECTORY_LIMITS, customerDirectoryQuery, customerDirectoryError, customerSourceReference,
  readCustomerDirectory } from '../functions/_lib/customer-directory.js';
import * as companiesEndpoint from '../functions/api/customers/companies.js';
import * as contactsEndpoint from '../functions/api/customers/contacts.js';

const env = { VISTOS_API_BASE_URL: 'https://directory-source.invalid/installation',
  VISTOS_API_USERNAME: 'synthetic-user', VISTOS_API_PASSWORD: 'synthetic-secret',
  AUTH_SESSION_SECRET: 'synthetic-directory-session-secret' };
const companyFields = ['Id', 'Name', 'c_ShortName', 'RegNumber', 'VATNumber', 'BillingAddressStreet', 'BillingAddressCity',
  'BillingAddressPostalCode', 'Email', 'EmailInvoicing', 'Phone', 'PhoneNumber', 'Mobile', 'Parent_FK', 'Created', 'Modified'];
const contactFields = ['Id', 'FirstName', 'MiddleName', 'LastName', 'Name', 'Email1', 'EmailInvoicing', 'Phone', 'PhoneNumber',
  'Mobile', 'Parent_FK', 'Status_FK', 'Created', 'Modified', 'DoNotWorkCompany'];
const companies = Array.from({ length: 6 }, (_, index) => ({ Id: index + 100, Name: `Synthetic company ${index + 100}`,
  RegNumber: '00000000', BillingAddressCity: 'Test city', Email: 'company@example.test', Phone: '+420000000000',
  Parent_FK: null, Modified: '2026-12-01T10:00:00', Password: 'NEVER_DISCLOSE_SOURCE_PASSWORD' }));
const contacts = Array.from({ length: 12 }, (_, index) => ({ Id: index + 1, FirstName: 'Synthetic', LastName: `Contact ${index + 1}`,
  Email1: `contact-${index + 1}@example.test`, Phone: '+420000000000', Parent_FK: `Synthetic company ${index % 2 ? 101 : 100}`,
  Parent_FK_RecordId: index % 2 ? 101 : 100, Status_FK: null, DoNotWorkCompany: index === 0 ? true : null,
  Created: '2026-10-01T10:00:00', Modified: '2026-12-01T10:00:00', Password: 'NEVER_DISCLOSE_SOURCE_PASSWORD' }));

async function sourceFixture(options, run) {
  const savedFetch = globalThis.fetch, calls = [];
  const data = { DirectoryWithBranch: structuredClone(companies), Contact: structuredClone(contacts), ...options.data };
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).origin, 'https://directory-source.invalid');
    assert.equal(init.method, 'POST', 'Vistos transport POST only contains read methods or login');
    const body = JSON.parse(init.body);
    const method = Object.keys(body).find(key => ['LoginParam', 'GetSchemaEntity', 'GetPageParam'].includes(key));
    assert.ok(method, 'No generic Execute write, sync or unrelated provider request is allowed');
    const payload = body[method]; calls.push({ method, payload });
    if (method === 'LoginParam') return Response.json({ status: 'OK' }, { headers: { 'Set-Cookie': 'VistosAccessToken=fixture; Path=/' } });
    if (options.upstreamError) return new Response(JSON.stringify({ status: options.upstreamError.statusText || 'Unauthorized',
      message: 'NEVER_DISCLOSE_SOURCE_PASSWORD contact-1@example.test' }), { status: options.upstreamError.status || 403 });
    assert.ok(['DirectoryWithBranch', 'Contact'].includes(payload.EntityName), 'No fallback scans or metadata catalogue reads');
    if (method === 'GetSchemaEntity') return Response.json({ status: 'OK', data: {
      EntityName: options.schemaEntity || payload.EntityName,
      Columns: (options.fields || (payload.EntityName === 'Contact' ? contactFields : companyFields))
        .concat('Password').map(ColumnName => ({ ColumnName }))
    } });
    assert.ok(payload.Length <= CUSTOMER_DIRECTORY_LIMITS.pageSize, 'No whole-directory reads');
    assert.ok(payload.Columns.every(column => column.ColumnName !== 'Password'));
    assert.deepEqual(payload.SortOrder, [{ ColumnName: 'Id', Direction: payload.SortOrder[0].Direction }]);
    let rows = [...data[payload.EntityName]];
    if (payload.Filter && !options.ignoreFilter) {
      if (options.emptyFilter) rows = [];
      else if (payload.Filter.Id !== undefined) rows = rows.filter(row => Number(row.Id) === payload.Filter.Id);
      else if (payload.Filter.Parent_FK !== undefined) rows = rows.filter(row => Number(row.Parent_FK_RecordId) === payload.Filter.Parent_FK);
      else assert.fail('Unexpected provider filter');
    }
    rows.sort((a, b) => Number(a.Id) - Number(b.Id));
    if (payload.SortOrder[0].Direction === 'desc' && !options.ignoreSort) rows.reverse();
    const filtered = rows.length, start = options.ignoreStart ? 0 : payload.Start;
    const result = { recordsTotal: data[payload.EntityName].length, recordsFiltered: filtered,
      data: rows.slice(start, start + payload.Length).map(row => ({ ...row })) };
    if (options.omitCounts) { delete result.recordsTotal; delete result.recordsFiltered; }
    if (options.mutate) options.mutate(result, payload, calls);
    return Response.json({ status: 'OK', data: result });
  };
  try { return await run({ calls, data }); } finally { globalThis.fetch = savedFetch; }
}

const read = (kind = 'contacts', query = '') => readCustomerDirectory(env, kind, new URLSearchParams(query));
async function api(endpoint, query, user, extraEnv = {}) {
  const endpointEnv = { ...env, AUTH_USERS_JSON: JSON.stringify(user ? [user] : []), ...extraEnv };
  const headers = user ? { Cookie: (await createSessionCookie(endpointEnv, user)).split(';')[0] } : {};
  const request = new Request(`https://app.example.test/api/customers/list${query ? '?' + query : ''}`, { headers });
  const response = await endpoint.onRequestGet({ env: endpointEnv, request });
  return { response, body: await response.json() };
}
const reader = { id: 'synthetic-directory-reader', role: 'readonly', status: 'active', active: true };

test('both GET endpoints enforce current vistos:view before any provider read', async () => {
  await sourceFixture({}, async ({ calls }) => {
    for (const endpoint of [companiesEndpoint, contactsEndpoint]) {
      assert.deepEqual(Object.keys(endpoint), ['onRequestGet'], 'No business write handler');
      assert.equal((await api(endpoint, '', null)).response.status, 401);
      assert.equal((await api(endpoint, '', { ...reader, role: 'ridic',
        permissions: [{ moduleId: 'receivables', action: 'manage', allowed: true }] })).response.status, 403,
      'Old audit rights do not grant directory access');
      assert.equal((await api(endpoint, '', { ...reader, deniedModules: ['vistos'] })).response.status, 403);
      assert.equal((await api(endpoint, '', { ...reader, active: false, status: 'disabled' })).response.status, 401);
    }
    assert.equal(calls.length, 0);
    const accepted = await api(contactsEndpoint, 'pageSize=8', reader);
    assert.equal(accepted.response.status, 200);
    assert.equal(accepted.response.headers.get('Cache-Control'), 'no-store');
    assert.equal(accepted.body.rows.length, 8);
  });
});

test('pagination, unknown filters, unsafe identities and repeated parameters are bounded before login', async () => {
  await sourceFixture({}, async ({ calls }) => {
    for (const query of ['page=0', 'page=-1', 'page=1.5', 'pageSize=0', 'pageSize=51', 'pageSize=1000', 'pageSize=',
      'page=9007199254740992', 'page=10000001&pageSize=50', 'page=1&page=2', 'id=0', 'id=-1', 'id=1e2',
      'id=9007199254740993', 'id=01', 'id=1&page=2', 'companyId=0', 'id=1&companyId=100',
      'q=unknown', 'entity=Payment', 'sort=Name', 'fields=Password']) {
      const { response, body } = await api(contactsEndpoint, query, reader);
      assert.equal(response.status, 400, query);
      assert.equal(body.status, 'blocked', query);
      assert.deepEqual(body.rows, [], query);
    }
    assert.equal(calls.length, 0);
    assert.equal(customerDirectoryQuery(new URLSearchParams('pageSize=50'), 'companies').pageSize, 50);
    assert.throws(() => customerDirectoryQuery(new URLSearchParams('companyId=100'), 'companies'));
  });
});

test('company and contact pages project runtime schema fields and expose source evidence', async () => {
  await sourceFixture({}, async ({ calls }) => {
    const companyResult = await read('companies', 'pageSize=4');
    assert.deepEqual(companyResult.rows.map(row => row.id), ['100', '101', '102', '103']);
    assert.equal(companyResult.rows[0].ico, '00000000');
    assert.equal(companyResult.rows[0].address.city, 'Test city');
    assert.equal(companyResult.pagination.total, 6);
    assert.equal(companyResult.pagination.hasNext, true);
    assert.equal(companyResult.source.entity, 'DirectoryWithBranch');
    assert.equal(companyResult.source.logicalCalls, 5);
    assert.equal(companyResult.source.snapshotIsolationVerified, false);
    assert.equal(companyResult.source.sourceTimeZoneVerified, false);
    assert.equal(companyResult.rows[0].modifiedAt, '2026-12-01T10:00:00', 'Do not invent a source timezone');
    assert.equal(JSON.stringify(companyResult).includes('NEVER_DISCLOSE'), false);
    assert.equal(JSON.stringify(companyResult).includes('Password'), false);
    const contactResult = await read('contacts', 'pageSize=8');
    assert.equal(contactResult.rows[0].company.id, '100');
    assert.equal(contactResult.rows[0].company.state, 'source_reference');
    assert.equal(contactResult.rows[0].company.targetTypeVerified, false);
    assert.equal(contactResult.rows[0].leftCompany, true);
    assert.equal(contactResult.rows[1].leftCompany, null);
    assert.equal(contactResult.rows[0].status.state, 'missing');
    assert.deepEqual(contactResult.capabilities, { write: false, globalSearch: false });
    assert.equal(contactResult.source.mode, 'live');
    assert.ok(contactResult.source.loadedAt);
    assert.ok(calls.every(call => !['GetByIdParam', 'GetAllParam'].includes(call.method)), 'No N+1 company resolutions');
  });
});

test('second page verifies its preceding boundary and rejects ignored offsets or out-of-range pages', async () => {
  await sourceFixture({}, async () => {
    const result = await read('contacts', 'page=2&pageSize=5');
    assert.deepEqual(result.rows.map(row => row.id), ['6', '7', '8', '9', '10']);
    assert.equal(result.pagination.hasPrevious, true);
    assert.equal(result.pagination.hasNext, true);
    assert.equal(result.source.logicalCalls, 5);
    await assert.rejects(read('contacts', 'page=5&pageSize=5'), error => error.code === 'customer_page_out_of_range');
  });
  await sourceFixture({ ignoreStart: true }, async () => {
    await assert.rejects(read('contacts', 'page=2&pageSize=5'), error => error.code === 'customer_source_order_unverified');
  });
});

test('companyId filtering accepts a proper subset and validates Parent_FK in the reverse probe', async () => {
  await sourceFixture({}, async ({ calls }) => {
    const result = await read('contacts', 'companyId=100&pageSize=3');
    assert.deepEqual(result.rows.map(row => row.id), ['1', '3', '5']);
    assert.equal(result.pagination.total, 6);
    assert.equal(result.source.totalRecords, 12);
    assert.equal(result.source.filterVerified, true);
    assert.equal(result.source.orderVerified, true);
    assert.deepEqual(result.source.filter, { Parent_FK: 100 });
    const reverse = calls.find(call => call.payload.SortOrder?.[0].Direction === 'desc');
    assert.deepEqual(reverse.payload.Columns.map(column => column.ColumnName), ['Id', 'Parent_FK']);
    assert.equal(result.source.logicalCalls, 6);
    const next = await read('contacts', 'companyId=100&page=2&pageSize=3');
    assert.deepEqual(next.rows.map(row => row.id), ['7', '9', '11']);
    assert.equal(next.pagination.hasNext, false);
  });
});

test('exact ID lookup verifies identity; empty matches need positive and negative filter evidence', async () => {
  await sourceFixture({}, async ({ calls }) => {
    const result = await read('companies', 'id=102');
    assert.deepEqual(result.rows.map(row => row.id), ['102']);
    assert.equal(result.pagination.total, 1);
    assert.equal(result.source.filterVerified, true);
    const missing = await read('companies', 'id=999');
    assert.equal(missing.status, 'empty');
    assert.equal(missing.pagination.total, 0, 'Never replace filtered=0 with recordsTotal');
    assert.equal(missing.source.totalRecords, 6);
    assert.ok(calls.some(call => call.payload.Filter?.Id === 100), 'Positive control of a known source identity');
    const noContacts = await read('contacts', 'companyId=999');
    assert.equal(noContacts.status, 'empty');
    assert.equal(noContacts.pagination.total, 0);
    assert.ok(noContacts.source.logicalCalls <= CUSTOMER_DIRECTORY_LIMITS.maxLogicalCalls);
  });
});

test('ignored and false-empty filters fail closed, including a coincidentally matching first row', async () => {
  await sourceFixture({ ignoreFilter: true }, async () => {
    await assert.rejects(read('companies', 'id=100'), error => /identity|filter/.test(error.code));
    await assert.rejects(read('contacts', 'companyId=100&pageSize=1'), error => /filter/.test(error.code));
  });
  await sourceFixture({ emptyFilter: true }, async () => {
    await assert.rejects(read('companies', 'id=102'), error => error.code === 'customer_source_filter_unverified');
    await assert.rejects(read('contacts', 'companyId=100'), error => error.code === 'customer_source_filter_unverified');
  });
  await sourceFixture({ emptyFilter: true, mutate(result, payload) {
    if (payload.Filter) result.recordsTotal = 0;
  } }, async () => {
    await assert.rejects(read('companies', 'id=102'), error => error.code === 'customer_source_changed');
    await assert.rejects(read('contacts', 'companyId=100'), error => error.code === 'customer_source_changed');
  });
  await sourceFixture({ data: { Contact: [] } }, async () => {
    assert.equal((await read('contacts', 'companyId=100')).status, 'empty', 'A truly empty unfiltered source can be verified');
  });
});

test('missing count evidence, malformed ranges and changes between reads do not become empty success', async () => {
  await sourceFixture({ omitCounts: true, data: { Contact: [] } }, async () => {
    await assert.rejects(read(), error => error.code === 'customer_source_count_unverified');
  });
  await sourceFixture({ mutate(result) { result.data = []; } }, async () => {
    await assert.rejects(read(), error => error.code === 'customer_source_page_unverified');
  });
  await sourceFixture({ mutate(result, payload, calls) {
    if (calls.filter(call => call.method === 'GetPageParam').length === 2) { result.recordsTotal += 1; result.recordsFiltered += 1; }
  } }, async () => {
    await assert.rejects(read('contacts', 'pageSize=3'), error => error.code === 'customer_source_changed');
  });
  await sourceFixture({ data: { Contact: [] } }, async () => {
    const result = await read();
    assert.equal(result.status, 'empty');
    assert.equal(result.pagination.total, 0);
    assert.equal(result.source.countVerified, true);
    assert.equal(result.source.logicalCalls, 4);
  });
});

test('ignored ordering, repeated IDs and unstable repeated page identities are blocked', async () => {
  await sourceFixture({ ignoreSort: true }, async () => {
    await assert.rejects(read('contacts', 'pageSize=3'), error => error.code === 'customer_source_order_unverified');
  });
  await sourceFixture({ data: { Contact: [contacts[0], { ...contacts[1], Id: 1 }] } }, async () => {
    await assert.rejects(read(), error => error.code === 'customer_source_order_unverified');
  });
  await sourceFixture({ mutate(result, payload, calls) {
    if (calls.filter(call => call.method === 'GetPageParam').length === 2) result.data.forEach(row => { row.Id += 100; });
  } }, async () => {
    await assert.rejects(read('contacts', 'pageSize=3'), error => error.code === 'customer_source_order_unverified');
  });
});

test('invalid or unsafe record identities and unexpected entity schemas cannot leak rows', async () => {
  for (const Id of [null, 0, 'caption', '9007199254740993', {}, true]) {
    await sourceFixture({ data: { Contact: [{ ...contacts[0], Id }] } }, async () => {
      await assert.rejects(read(), error => error.code === 'customer_source_identity_unverified', String(Id));
    });
  }
  await sourceFixture({ schemaEntity: 'Payment' }, async ({ calls }) => {
    await assert.rejects(read(), error => error.code === 'customer_source_schema_unverified');
    assert.equal(calls.filter(call => call.method === 'GetPageParam').length, 0);
  });
  await sourceFixture({ fields: ['Name'] }, async ({ calls }) => {
    await assert.rejects(read(), error => error.code === 'customer_source_schema_unverified');
    assert.equal(calls.filter(call => call.method === 'GetPageParam').length, 0);
  });
});

test('source references reject captions as IDs and expose conflicts instead of choosing one', async () => {
  const reference = row => customerSourceReference(row, 'Parent_FK');
  assert.equal(reference({}).state, 'missing');
  assert.equal(customerSourceReference({}, 'Parent_FK', false).state, 'unavailable');
  for (const row of [{ Parent_FK: '100' }, { Parent_FK: 'Only a caption' }, { Parent_FK_RecordId: '9007199254740993' },
    { Parent_FK: [100, 101] }, { Parent_FK_RecordId: 100, Parent_FK: {} }]) {
    assert.equal(reference(row).state, 'invalid');
    assert.equal(reference(row).name, null);
  }
  for (const row of [{ Parent_FK_RecordId: 100, Parent_FK_Id: 101 },
    { Parent_FK_RecordId: 100, Parent_FK: { Id: 101 } },
    { Parent_FK_RecordId: 100, Parent_FK_Caption: 'One', Parent_FK: 'Two' },
    { Parent_FK_RecordId: 100, Parent_FK_Caption: 'One', 'Parent_FK.Caption': 'Two' }]) {
    assert.equal(reference(row).state, 'conflict');
    assert.equal(reference(row).id, null);
    assert.equal(reference(row).name, null);
  }
  assert.equal(reference({ Parent_FK_RecordId: 100, Parent_FK: 'Source caption' }).name, 'Source caption');
  await sourceFixture({ data: { Contact: [{ ...contacts[0], Parent_FK_Id: 101 }] } }, async () => {
    const unfiltered = await read();
    assert.equal(unfiltered.rows[0].company.state, 'conflict');
    await assert.rejects(read('contacts', 'companyId=100'), error => error.code === 'customer_source_filter_unverified');
  });
});

test('missing optional schema fields stay unknown even if rogue source rows include values', async () => {
  await sourceFixture({ fields: ['Id', 'FirstName'] }, async ({ calls }) => {
    const result = await read('contacts', 'pageSize=2');
    assert.equal(result.rows[0].email, null);
    assert.equal(result.rows[0].phone, null);
    assert.equal(result.rows[0].lastName, null);
    assert.equal(result.rows[0].company.state, 'unavailable');
    assert.equal(result.rows[0].leftCompany, null);
    assert.ok(result.source.unavailableFields.includes('Email1'));
    assert.ok(calls.filter(call => call.method === 'GetPageParam').every(call =>
      call.payload.Columns.every(column => ['Id', 'FirstName'].includes(column.ColumnName))));
    await assert.rejects(read('contacts', 'companyId=100'), error => error.code === 'customer_source_schema_unverified');
  });
});

test('company email preserves the schema-supported Email1 fallback without admitting unsupported fields', async () => {
  const row = { ...companies[0], Email: 'primary@example.test', Email1: 'fallback@example.test', ContactEmail: 'unverified@example.test' };
  await sourceFixture({ fields: ['Id', 'Name', 'Email1'], data: { DirectoryWithBranch: [row] } }, async ({ calls }) => {
    const result = await read('companies');
    assert.equal(result.rows[0].email, 'fallback@example.test', 'Unsupported Email must not mask the supported Email1');
    const selected = calls.find(call => call.method === 'GetPageParam').payload.Columns.map(column => column.ColumnName);
    assert.ok(selected.includes('Email1'));
    assert.ok(!selected.includes('Email'));
    assert.ok(!selected.includes('ContactEmail'));
  });
  await sourceFixture({ fields: ['Id', 'Name', 'Email', 'Email1'], data: { DirectoryWithBranch: [row] } }, async () => {
    assert.equal((await read('companies')).rows[0].email, 'primary@example.test', 'Existing Email precedence is unchanged');
  });
  await sourceFixture({ fields: ['Id', 'Name', 'Email', 'Email1'], data: { DirectoryWithBranch: [{ ...row, Email: ' ' }] } }, async () => {
    assert.equal((await read('companies')).rows[0].email, 'fallback@example.test', 'An empty supported Email falls back to supported Email1');
  });
  await sourceFixture({ fields: ['Id', 'Name', 'Email', 'ContactEmail'], data: { DirectoryWithBranch: [{ ...row, Email: null }] } }, async ({ calls }) => {
    assert.equal((await read('companies')).rows[0].email, null, 'Absent Email1 schema and unapproved ContactEmail stay unknown');
    assert.ok(calls.filter(call => call.method === 'GetPageParam').every(call =>
      call.payload.Columns.every(column => !['Email1', 'ContactEmail'].includes(column.ColumnName))));
  });
});

test('provider failures and shared budget denial are truthful, redacted, and not retried', async () => {
  await sourceFixture({ upstreamError: { status: 403 } }, async ({ calls }) => {
    const { response, body } = await api(contactsEndpoint, '', reader);
    assert.equal(response.status, 502);
    assert.equal(body.status, 'blocked');
    assert.equal(body.code, 'customer_source_permission_denied');
    assert.deepEqual(body.rows, []);
    assert.equal(body.source.loadedAt, null);
    assert.equal(JSON.stringify(body).includes('NEVER_DISCLOSE'), false);
    assert.equal(JSON.stringify(body).includes('example.test'), false);
    assert.equal(calls.length, 2);
  });
  const blockedEnv = { ...env, VISTOS_SHARED_REQUESTS_PER_MINUTE: 1,
    DB_CORE: { prepare() { return { bind() { return { async run() { return { meta: { changes: 0 } }; } }; } }; } } };
  await sourceFixture({}, async ({ calls }) => {
    let caught;
    try { await readCustomerDirectory(blockedEnv, 'contacts', new URLSearchParams()); } catch (error) { caught = error; }
    const failure = customerDirectoryError(caught, 'contacts');
    assert.equal(failure.status, 429);
    assert.equal(failure.body.code, 'vistos_request_budget_exhausted');
    assert.equal(calls.length, 0, 'Respect the existing shared budget without a fallback request');
  });
});
