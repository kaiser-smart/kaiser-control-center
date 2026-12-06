import { getCoreDatabase, getAuditDatabase } from './databases.js';
import { getCollectionArchiveDatabase } from "./collection-archive-storage.js";

export const COLLECTION_ROUTES_REFRESH_MAX_ROWS = 10000;
export const COLLECTION_ROUTES_REFRESH_MAX_BYTES = 32 * 1024 * 1024;
export const COLLECTION_ARCHIVE_REFRESH_CEILING = 7_000_000_000;

export async function assertCollectionRoutesRefreshCapacity(env, {rows, bytes, unchanged = false}) {
  const fail = code => { throw Object.assign(new Error(code), {code, status:503}); };
  if (String(env.D1_CAPACITY_BLOCK_BULK_WRITES) === 'true' && String(env.COLLECTION_ROUTES_BOUNDED_REFRESH_ENABLED) !== 'true') fail('collection_routes_refresh_capacity_blocked');
  if (!Number.isSafeInteger(rows) || rows < 1 || rows > COLLECTION_ROUTES_REFRESH_MAX_ROWS || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > COLLECTION_ROUTES_REFRESH_MAX_BYTES) fail('collection_routes_refresh_payload_limit');
  const reserve = unchanged ? 1_000_000 : Math.max(16_000_000, bytes * 6);
  for (const get of [getCoreDatabase, getCollectionArchiveDatabase, getAuditDatabase]) {
    const result = await get(env).prepare('SELECT 1 AS collection_routes_capacity_probe').all();
    const size = Number(result.meta?.size_after);
    if (!Number.isSafeInteger(size) || size <= 0) fail('collection_routes_refresh_capacity_unverified');
    if (size + reserve >= COLLECTION_ARCHIVE_REFRESH_CEILING) fail('collection_routes_refresh_target_full');
  }
  return {reserveBytes:reserve,maxDatabaseBytes:COLLECTION_ARCHIVE_REFRESH_CEILING};
}
