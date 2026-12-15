# KAI-31: isolated cloud D1 verification

This is a synthetic verification harness for PR #374, not an activated
production importer or an approved storage architecture.

## Run boundary

Use a newly created disposable D1 database with a unique codex-kai31-proof-
name, EU jurisdiction and read replication disabled. Before every setup/cleanup,
verify its exact UUID/name against the creation response. Do not reuse a shared
database. No production bindings, exports, Vistos requests or service credentials
are required.

Apply only scripts/fixtures/vistos-import-page-store.sql and
scripts/fixtures/vistos-import-d1-control.sql to that new database. Insert one
uniquely scoped control row with status prepared. The Worker does not create,
arm or reset it itself.

Upload the six source modules listed in the evidence manifest, preserving their
paths. The entrypoint is scripts/cloud/vistos-import-d1-worker.mjs. Bind only the
new D1 as SYNTHETIC_D1 and the TEST_SCOPE/RUN_ID plain-text identifiers.
TEST_SCOPE must be kai-31-synthetic-only, and RUN_ID must start kai-31-.
Verify every binding after upload. Disable workers.dev and preview URLs; create
no public routes. Fetch returns 404.

Only after isolation is verified, conditionally transition that exact control
row from prepared to armed and attach one temporary minute cron to the new test
Worker. Cron propagation can take time. Poll only the exact control row at a
bounded cadence. The first tick atomically claims it; running/complete/failed
rows cannot start the suite again. A killed run stays running and needs explicit
test-only investigation, not automatic reset.

The real Worker creates D1 first-primary sessions and uses their prepare/batch
methods. Read replication is disabled for this proof: it does not demonstrate
read-replica failover or arbitrary distributed-read behavior.

## What the portable suite checks

The same suite runs on CI SQLite and on the disposable D1:
- exact canonical decimal strings, records, seen IDs, journal and cursor;
- whole-transaction rollback after each of seven page statements;
- a later row's competing API update/insert without committing an earlier row;
- fencing takeover, wrong cursor and final lease guard;
- injected reply loss/readback failure and safe journal-based replay;
- persistent duplicate IDs on another page and old-page replay after later work;
- older/null versions and corrupt journal rejection;
- two parallel sessions committing one page without duplicate records.

There are 21 named cases. Faults are explicit harness injections: they are not
observed Cloudflare outages or actual Vistos/API traffic. The final lease guard
case inserts an expired lease inside the test transaction; it is not a measured
long-running transaction or runtime timer test.

## Evidence and cleanup

Capture the exact control row/report, actual Worker deployment/version, database
identity, source commit and SHA-256 for all uploaded modules. Metrics summarize
successful D1 result metadata, not complete billing or failed-query usage.
Synthetic timings do not establish production capacity/SLO.

After capture, remove only that Worker's temporary schedules. Delete the
temporary Worker without force, then delete only the verified disposable D1.
Independently verify both exact resources are absent. Keep source and evidence
in GitHub/Linear; no local files or retained test service are necessary.

## Remaining production conditions

This proof does not implement original-file R2 retention/restore, bounded
XLSX/CSV decoding, trusted staging/batch creation, business scope/FK authorization,
capacity gating, complete source coverage or actual API/import concurrency.
Architecture approval, missing PK/FK/complete exports and API contracts remain.
A reviewed production storage adapter and separately approved deployment with a
real scheduled API follow-up are still required.

Provider contracts:
- https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
- https://developers.cloudflare.com/d1/worker-api/d1-database/#withsession
- https://developers.cloudflare.com/workers/configuration/cron-triggers/


## Recorded run — 15 December 2026

[Machine-readable evidence](evidence/vistos-import-d1/kai-31-5aa2696b.json)
records the exact runtime commit, module hashes, resource identities, all 21 cases,
metadata and independently checked cleanup.

The actual scheduled Worker ran at 13:35:59–13:36:39 Europe/Prague
(12:35:59–12:36:39 UTC), using D1DatabaseSession first-primary and batch:
**21 passed, 0 failed**. All 21 case sessions supplied a bookmark; all 398
successful result metadata entries reported primary execution. Reported totals:
163 rows read, 322 rows written, 49 batch calls, at most 14 parameters per
statement and 8 statements per batch (including injected faults). These are the
small synthetic workload's observations, not scale limits or complete billing.

The separate REST probe committed two valid rows. A subsequent NOT NULL failure
rolled back the preceding insert in that same batch; primary readback still
found only the two valid rows. A sqlite_version diagnostic was unsupported and
was omitted; it is not needed by the protocol.

At 13:38:05 SEČ the persisted report was unchanged. The temporary cron was removed
and both the Worker and its D1 were deleted by 13:38:34 SEČ; exact-resource GET
readbacks independently returned absent. No test service remains active.
