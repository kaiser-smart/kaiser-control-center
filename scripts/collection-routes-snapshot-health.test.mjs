import assert from "node:assert/strict";
import { collectionRoutesSnapshotHealth, COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS } from "../src/data/collectionRoutesSnapshotHealth.js";

const now = Date.parse("2026-12-02T18:00:00Z");
assert.equal(collectionRoutesSnapshotHealth("2026-12-02T17:00:00Z", now).canCreateDraft, true);
assert.equal(collectionRoutesSnapshotHealth("2026-12-02 17:00:00", now).canCreateDraft, true);
assert.equal(collectionRoutesSnapshotHealth(new Date(now - COLLECTION_ROUTES_SNAPSHOT_MAX_AGE_MS - 1).toISOString(), now).canCreateDraft, false);
assert.equal(collectionRoutesSnapshotHealth("2026-07-29T06:59:00Z", now).status, "stale");
for (const value of ["", null, "invalid", "2027-01-01T00:00:00Z"]) {
  assert.equal(collectionRoutesSnapshotHealth(value, now).canCreateDraft, false);
}
assert.equal(collectionRoutesSnapshotHealth("2026-12-02T18:04:00Z", now).canCreateDraft, true);
console.log("collection routes snapshot freshness tests: ok");
