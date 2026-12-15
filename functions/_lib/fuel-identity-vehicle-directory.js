import { getVistosPage, isVistosExecuteConfigured, loginVistosExecute } from './vistos-execute-client.js';

const PAGE_SIZE = 250;
export const FUEL_IDENTITY_VEHICLE_LIMIT = 5000;
const COLUMNS = ['Id', 'Name', 'RegistrationPlate', 'IsActive', 'Archived', 'StartingDate', 'EliminatedDate'];
const text = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

function identity(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  const id = text(value);
  return id && id.length <= 160 && !/[\u0000-\u001f\u007f]/.test(id) ? id : '';
}
function flag(value) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return null;
}
function vehicle(row) {
  const sourceId = identity(row?.Id);
  if (!sourceId) return null;
  const plate = text(row.RegistrationPlate), active = flag(row.IsActive), archived = flag(row.Archived);
  const startedAt = text(row.StartingDate), eliminatedAt = text(row.EliminatedDate);
  return {
    id: `vistos-${sourceId}`, sourceId, source: 'vistos', plate, name: text(row.Name) || plate || sourceId,
    status: archived === true || eliminatedAt ? 'retired' : active === false ? 'inactive' : active === true ? 'active' : 'unknown',
    startedAt, eliminatedAt,
    // GPS is neither fetched nor inferred from a current plate. Its presence is
    // not evidence of a historical fuel identity and is not required here.
    hasTcars: null
  };
}
function result(vehicles, { complete = false, reason = null, reportedCount = null, loadedCount = vehicles.length } = {}) {
  return { vehicles: complete ? vehicles : [], complete, reason, reportedCount, loadedCount,
    limit: FUEL_IDENTITY_VEHICLE_LIMIT, includesInactive: true, snapshotAtomic: false };
}
function reportedCount(page) {
  const count = page.countEvidence?.filteredReported ? page.filtered
    : page.countEvidence?.totalReported ? page.total : null;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

/**
 * Minimal authoritative directory for fuel decisions, including historical
 * vehicles. The operational fleet preview filters active vehicles and caps at
 * 200, so it must not be used as evidence that the full master was enumerated.
 * No source writes, GPS joins, personal details or detail/schema requests.
 */
export async function loadFuelIdentityVehicleDirectory(env = {}) {
  if (!isVistosExecuteConfigured(env)) return result([], { reason: 'vistos_master_unavailable' });
  const vehicles = [], seen = new Set();
  let expected = null;
  try {
    // Preserve source IDs even when the JSON response contains a large integer.
    const sourceEnv = { ...env, VISTOS_EXACT_DECIMALS: true };
    const session = await loginVistosExecute(sourceEnv);
    while (true) {
      const page = await getVistosPage(sourceEnv, session, 'Vehicle', COLUMNS, null, vehicles.length, PAGE_SIZE, { order: 'Id asc' });
      const count = reportedCount(page);
      if (count === null) return result(vehicles, { reason: 'vistos_vehicle_directory_count_missing', reportedCount: expected });
      if (expected !== null && expected !== count) return result(vehicles, { reason: 'vistos_vehicle_directory_changed', reportedCount: count });
      expected = count;
      if (count > FUEL_IDENTITY_VEHICLE_LIMIT) return result(vehicles, { reason: 'vistos_vehicle_directory_limit', reportedCount: count });
      if (!Array.isArray(page.rows) || page.rows.length > PAGE_SIZE || vehicles.length + page.rows.length > count
        || (!page.rows.length && vehicles.length < count)) return result(vehicles, { reason: 'vistos_vehicle_directory_incomplete', reportedCount: count });
      for (const row of page.rows) {
        const item = vehicle(row);
        if (!item || seen.has(item.sourceId)) return result(vehicles, { reason: 'vistos_vehicle_directory_incomplete', reportedCount: count });
        seen.add(item.sourceId); vehicles.push(item);
      }
      if (vehicles.length === count) return result(vehicles, { complete: true, reportedCount: count });
    }
  } catch {
    return result(vehicles, { reason: 'vistos_master_unavailable', reportedCount: expected });
  }
}
