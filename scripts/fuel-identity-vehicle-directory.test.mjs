import assert from 'node:assert/strict';
import test from 'node:test';
import { FUEL_IDENTITY_VEHICLE_LIMIT, loadFuelIdentityVehicleDirectory } from '../functions/_lib/fuel-identity-vehicle-directory.js';

const env = { VISTOS_API_BASE_URL: 'https://synthetic-vistos.invalid', VISTOS_API_USERNAME: 'synthetic-user', VISTOS_API_PASSWORD: 'synthetic-password' };
const row = id => ({ Id: String(id), Name: `Synthetic vehicle ${id}`, RegistrationPlate: `SYN ${id}`, IsActive: true, Archived: false });
const response = (rows, count = rows.length) => Response.json({ status: 'OK', data: { recordsTotal: count, recordsFiltered: count, data: rows } });
async function withSource(handler, run = () => loadFuelIdentityVehicleDirectory(env)) {
  const original = globalThis.fetch, requests = [];
  globalThis.fetch = async (url, init = {}) => {
    assert.equal(new URL(String(url)).origin, 'https://synthetic-vistos.invalid');
    const envelope = JSON.parse(init.body);
    if (envelope.LoginParam) return Response.json({ status: 'OK' }, { headers: { 'Set-Cookie': 'VistosAccessToken=synthetic-only; Path=/; Secure' } });
    assert.ok(envelope.GetPageParam, 'no schema, GPS or vehicle-detail lookups are needed');
    const page = envelope.GetPageParam;
    assert.equal(page.EntityName, 'Vehicle');
    assert.equal(page.Filter, undefined, 'all source statuses must be included');
    assert.deepEqual(page.SortOrder, [{ ColumnName: 'Id', Direction: 'asc' }]);
    requests.push(page);
    return handler(page, requests.length);
  };
  try { return { result: await run(), requests }; } finally { globalThis.fetch = original; }
}

test('real directory path keeps every page beyond 200, retired vehicles and machines without SPZ/GPS', async () => {
  const rows = Array.from({ length: 503 }, (_, index) => row(index + 1));
  rows[200] = { ...row(201), IsActive: false, Archived: true, EliminatedDate: '2022-05-01' };
  rows[300] = { ...row(301), IsActive: false, Archived: false };
  rows[400] = { ...row(401), RegistrationPlate: '', Name: 'Synthetic stationary machine' };
  const { result, requests } = await withSource(page => response(rows.slice(page.Start, page.Start + page.Length), rows.length));
  assert.equal(result.complete, true);
  assert.equal(result.vehicles.length, rows.length);
  assert.equal(result.reportedCount, rows.length);
  assert.equal(result.loadedCount, rows.length);
  assert.deepEqual(requests.map(page => page.Start), [0, 250, 500]);
  assert.deepEqual(requests[0].Columns.map(column => column.ColumnName), ['Id', 'Name', 'RegistrationPlate', 'IsActive', 'Archived', 'StartingDate', 'EliminatedDate']);
  assert.equal(result.vehicles.find(vehicle => vehicle.id === 'vistos-201').status, 'retired');
  assert.equal(result.vehicles.find(vehicle => vehicle.id === 'vistos-301').status, 'inactive');
  assert.equal(result.vehicles.find(vehicle => vehicle.id === 'vistos-401').plate, '');
  assert.equal(result.vehicles.find(vehicle => vehicle.id === 'vistos-503').hasTcars, null);
  assert.equal(result.includesInactive, true);
  assert.equal(result.snapshotAtomic, false);
});

test('short source pages are continued until the reported count, and zero is complete only with evidence', async () => {
  const rows = Array.from({ length: 211 }, (_, index) => row(index + 1));
  const { result, requests } = await withSource(page => response(rows.slice(page.Start, page.Start + 100), rows.length));
  assert.equal(result.complete, true);
  assert.equal(result.vehicles.length, 211);
  assert.deepEqual(requests.map(page => page.Start), [0, 100, 200]);
  const empty = await withSource(() => response([], 0));
  assert.equal(empty.result.complete, true);
  assert.equal(empty.result.reportedCount, 0);
});

test('missing counts, premature empty pages and changing counts never expose a partial directory as ready', async () => {
  const missing = await withSource(() => Response.json({ status: 'OK', data: { data: [row(1)] } }));
  assert.equal(missing.result.complete, false);
  assert.equal(missing.result.reason, 'vistos_vehicle_directory_count_missing');
  assert.deepEqual(missing.result.vehicles, []);
  const incomplete = await withSource((_page, number) => response(number === 1 ? [row(1)] : [], 2));
  assert.equal(incomplete.result.complete, false);
  assert.equal(incomplete.result.reason, 'vistos_vehicle_directory_incomplete');
  assert.equal(incomplete.result.loadedCount, 1);
  assert.deepEqual(incomplete.result.vehicles, []);
  const changed = await withSource((_page, number) => response([row(number)], number === 1 ? 2 : 3));
  assert.equal(changed.result.reason, 'vistos_vehicle_directory_changed');
  assert.deepEqual(changed.result.vehicles, []);
});

test('the safety limit is explicit, rather than a silent 200-row preview', async () => {
  const capped = await withSource(() => response([row(1)], FUEL_IDENTITY_VEHICLE_LIMIT + 1));
  assert.equal(capped.result.complete, false);
  assert.equal(capped.result.reason, 'vistos_vehicle_directory_limit');
  assert.equal(capped.result.reportedCount, FUEL_IDENTITY_VEHICLE_LIMIT + 1);
  assert.equal(capped.result.limit, FUEL_IDENTITY_VEHICLE_LIMIT);
  assert.deepEqual(capped.result.vehicles, []);
  assert.equal(capped.requests.length, 1);
  const rows = Array.from({ length: FUEL_IDENTITY_VEHICLE_LIMIT }, (_, index) => row(index + 1));
  const exact = await withSource(page => response(rows.slice(page.Start, page.Start + page.Length), rows.length));
  assert.equal(exact.result.complete, true);
  assert.equal(exact.result.vehicles.length, FUEL_IDENTITY_VEHICLE_LIMIT);
});

test('duplicate/missing source IDs and oversized pages fail closed; source IDs are never invented from SPZ', async () => {
  const duplicate = await withSource(() => response([row(1)], 2));
  assert.equal(duplicate.result.reason, 'vistos_vehicle_directory_incomplete');
  assert.deepEqual(duplicate.result.vehicles, []);
  for (const id of [null, '', 'contains\u0000control']) {
    const invalid = await withSource(() => response([{ ...row(1), Id: id }]));
    assert.equal(invalid.result.complete, false);
    assert.deepEqual(invalid.result.vehicles, []);
  }
  const oversized = await withSource(() => response(Array.from({ length: 251 }, (_, index) => row(index + 1)), 251));
  assert.equal(oversized.result.reason, 'vistos_vehicle_directory_incomplete');
});

test('numeric IDs retain their exact source spelling and missing activity flags remain unknown', async () => {
  const { result } = await withSource(() => new Response('{"status":"OK","data":{"recordsTotal":1,"recordsFiltered":1,"data":[{"Id":9007199254740993,"Name":"Synthetic exact ID","RegistrationPlate":""}]}}', { headers: { 'Content-Type': 'application/json' } }));
  assert.equal(result.complete, true);
  assert.equal(result.vehicles[0].id, 'vistos-9007199254740993');
  assert.equal(result.vehicles[0].status, 'unknown');
});

test('configuration and source failures remain unavailable, without leaking credentials or fake zero success', async () => {
  const missing = await loadFuelIdentityVehicleDirectory({});
  assert.equal(missing.complete, false);
  assert.equal(missing.reason, 'vistos_master_unavailable');
  const failure = await withSource(() => { throw new Error('synthetic-password must never be exposed'); });
  assert.equal(failure.result.complete, false);
  assert.equal(failure.result.reason, 'vistos_master_unavailable');
  assert.equal(JSON.stringify(failure.result).includes('synthetic-password'), false);
  assert.equal(failure.result.reportedCount, null);
});
