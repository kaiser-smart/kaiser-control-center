# Isolated Vistos archive

This is a copy-and-verify cutover. The original shared archive remains intact.
It does not raise an import ceiling, delete history, or enable any financial writer.

## Databases and routing

| Purpose | Binding | Database | ID |
| --- | --- | --- | --- |
| Original shared archive | `DB_ARCHIVE` | `SMART_ODPADY_ARCHIVE` | `b10566be-ebb1-414c-beab-eac03f1a909b` |
| Dedicated Vistos archive | `DB_VISTOS_ARCHIVE` | `smart-odpady-vistos-archive` | `756d7ab4-515a-48ce-a9d7-e77614be4b04` |

Only nine tables move: `vistos_source_records`, `vistos_sync_checkpoints`,
`vistos_sync_seen`, `vistos_sync_entity_locks`, `vistos_evidence_events`,
`job_execution_evidence`, `vistos_tcars_trip_days`, `vistos_execution_checks`,
and `vistos_detail_refresh_queue`. CORE, AUDIT, GPS, CCS and data-box storage keep
their existing bindings. A mixed Vistos/ordinary-archive batch is rejected.

The jobs cron calls the fixed Pages handler through `runVistosJobsServerBridge`.
The new data binding is therefore required on Pages; the cron worker does not
need a second copy of Vistos credentials or a new direct database connection.

| `VISTOS_STORAGE_MODE` | Reads | Writes |
| --- | --- | --- |
| Unset or `shared` | Original archive | Original archive, unless isolated writes already started |
| `copying` | Original archive | All nine Vistos tables are frozen |
| `isolated` | Dedicated archive | Dedicated archive after exact verified marker check |

An isolated mode without its binding, exact `VISTOS_ARCHIVE_MIGRATION_ID`, or
ready manifest fails closed. It never silently reads the original archive.
The capacity preflight and readiness endpoint measure the selected Vistos
archive, with the existing approved limits unchanged.

## Ordered production procedure

1. Apply `migrations/vistos-archive/0001_isolated_vistos_archive.sql` **only** to
   `smart-odpady-vistos-archive`. It creates the nine empty tables, their bounded
   read indexes, and one target-only migration state table. Do not copy GPS ALTER
   statements or apply this file to the shared source.
2. Read back the target schema and confirm that all nine business tables are empty.
   Keep the shared source authoritative until the verified cutover below.
3. Deploy the new code and binding
   with `VISTOS_STORAGE_MODE=copying`,
   `VISTOS_ARCHIVE_MIGRATION_ID=vistos-archive-20261205-v1`,
   and explicitly set `VISTOS_JOBS_RUNNER_ENABLED`, `VISTOS_PAYMENT_WRITE_ENABLED`,
   and `VISTOS_JOB_EXECUTION_ENABLED` to `false`. The archive wrapper also freezes
   manual/detail/verification writes, not just cron imports. Verify the production
   deployment, set `jobs-vistos-read` to `inactive`, and read back its saved status
   before starting the migration. The rule may also be paused before deployment
   when its write endpoint is already available.
4. As an administrator, POST `/api/integrations/vistos/archive-migration`:
   `{"action":"start","migrationId":"vistos-archive-20261205-v1"}`.
   The server requires the paused flags, inactive rule, distinct target, matching
   schemas, empty target, and no active source entity lease. Wait until at least
   180 seconds after its server-owned `freezeStartedAt`. Client timestamps are ignored.
5. Read GET on the same endpoint. For each page use the current `revision`:
   `{"action":"copy-page","migrationId":"vistos-archive-20261205-v1","expectedRevision":0,"limit":1000,"maxPages":50}`.
   Replace the revision with the returned value on every new request. Keep the
   same connector `requestId` when retrying an uncertain request; read status
   before starting another operation. Continue until `phase` is `copied`.
6. Run `verify-page` with the same fields and current revision until `verified`.
   Verification reads both databases in primary-key order, compares every column,
   recomputes the original chained SHA-256, and checks exact counts. Missing,
   extra, or altered rows prevent cutover.
7. POST `approve-cutover` with the migration ID and current revision. The server
   rechecks the freeze, manifest, counts and exclusive lease. It marks the target
   `ready`; it does not change any environment variable or start a writer.
8. Deploy `VISTOS_STORAGE_MODE=isolated` and
   `VISTOS_ARCHIVE_MIGRATION_ID=vistos-archive-20261205-v1`. Keep writer flags paused
   while checking source counts, jobs lists/details, item paging, and
   `/api/integrations/vistos/readiness?view=capacity` against the dedicated database.
9. Reactivate only `jobs-vistos-read` and `VISTOS_JOBS_RUNNER_ENABLED=true`.
   Financial and execution writer flags retain their previous settings. Confirm
   a new successful job run, checkpoint progress, and target capacity readback.

Each page is bounded to 1,000 logical rows and 4 MB of raw logical column data
and canonical serialized UTF-8 bytes. Ordinary pages keep at most two JSON
parameters of 2,000,000 bytes each, including escaping and array framing.
Transport expansion alone can use a single native-parameter row while retaining
the physical 2 MB row/value limits. Larger `vistos_source_records.fields_json`
values use the target-only lossless chunk representation described in
[vistos-field-overflow.md](vistos-field-overflow.md). Other oversized columns
still fail closed. No source values are rewritten.

A page is always an ordered prefix. Unsafe SQLite integers are rejected before
conversion to JavaScript numbers. Logical canonical rows and their chained
SHA-256 are unchanged, including when a migration resumes a pre-existing
checkpoint. Normal rows, overflow chunks, their physical reference and the
checkpoint share one lease- and revision-guarded target transaction.
Verification independently bounds the source and mirror, hydrates exact original
UTF-8 bytes, and compares all columns. It also pins the physical overflow reference
count/hash separately from the original nine-table logical manifest.

At most 50 pages are accepted per request, with a 15-second loop deadline.
Ordinary pages reserve 13 SQL statements; overflow pages reserve 36, including
up to sixteen chunk INSERTs and four bounded source-read groups. An internal
700-statement budget reserves the worst next page before work and leaves 200
statements for authentication, connector bookkeeping and error cleanup under
the 900-statement ceiling. Thus ordinary 50-page requests remain supported;
requests containing many overflow pages return an earlier acknowledged cursor.
An uncertain commit still requires a status read before retrying.

Cloudflare's [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
retain the 2 MB string/BLOB/row limit. Source BLOB slices and target chunk reads
are grouped to at most four 256 KiB chunks at a time; the final group also checks
for an unexpected extra chunk. They never select an oversized source cell whole.
Target physical values and rows remain below the existing limits; logical
hydration does not use oversized SQL concatenation.
The migration has a 7 GB target ceiling with a measured reserve. It never deletes or
updates a source row. Do not perform out-of-band source SQL writes during the
frozen interval; such changes invalidate the verified snapshot.

## Rollback

Before isolated writes resume, the original source is unchanged and remains a
valid rollback target. After the first isolated mutation, a persistent
`writes_started_at` marker rejects a simple return to shared/copying mode. At
that point keep the dedicated database authoritative, or freeze writers again
and perform a separately verified reverse reconciliation. Never switch to the
stale original copy or delete either database as a routine rollback.

### Abandon an incomplete copy before restoring shared writes

An incomplete copy may be left in place when the original archive remains
authoritative and `writes_started_at` is NULL. Mark that copy terminal **before**
resuming source writes; merely switching the environment to `shared` would leave
an old checkpoint that a later `copying` deployment could otherwise resume.
Abandonment preserves all copied rows, counts, cursors and hashes. It does not
approve the target or delete either copy.

1. Stop submitting migration pages. Keep `copying` mode, the three writer flags
   paused, and `jobs-vistos-read` inactive. Read fresh migration status and confirm
   the expected migration ID, `phase=copying`, revision, `writes_started_at=NULL`,
   and both lease fields NULL. If a page owns the lease, wait for its outcome and
   read back the checkpoint before proceeding.
2. Execute this single compare-and-swap statement **only on `DB_VISTOS_ARCHIVE`**.
   Bind the current server UTC timestamp, the exact migration ID, and the revision
   obtained in step 1. Do not clear a lease or change the copied table manifest.

   ```sql
   UPDATE vistos_archive_migration_state
   SET phase='abandoned', revision=revision+1, updated_at=?
   WHERE id='active' AND migration_id=? AND phase='copying' AND revision=?
     AND writes_started_at IS NULL
     AND lease_owner IS NULL AND lease_until IS NULL;
   ```

3. Require exactly one changed row and read the state back. Confirm `abandoned`,
   revision increased by exactly one, unchanged `tables_json`, unchanged NULL
   write/lease markers, and preserved target data. Zero changes means a guard no
   longer matches; investigate the fresh state instead of widening the predicate.
   An uncertain acknowledgement also requires a fresh read before any retry.
4. Configure and read back a measured fixed import capacity plan for the shared
   databases before restoring the runner. The recovery plan uses CORE
   500,000,000 bytes, ARCHIVE 8,000,000,000 bytes, and AUDIT 4,000,000,000 bytes,
   without an `autoRecovery` override. The existing per-database hard-limit and
   per-batch reserve checks still apply; an 8 GB archive plan remains below the
   fixed-plan 8.5 GB safety ceiling. Check current usage and remaining headroom.
5. Deploy `VISTOS_STORAGE_MODE=shared` and `VISTOS_JOBS_RUNNER_ENABLED=true` while
   the jobs rule is still inactive. Keep read sync and the existing approved jobs
   import enabled; keep financial and execution writer flags false. Read back
   jobs and `/api/integrations/vistos/readiness?view=capacity` from the original
   archive, then reactivate only `jobs-vistos-read`. Confirm a new successful run
   and checkpoint progress.

The existing migration API reports `abandoned` on an idempotent `start` with the
same ID; it cannot reset the manifest. A different ID is rejected while that
control row exists. Copy, verification, approval and isolated routing reject the
abandoned state, including after an accidental later deployment of `copying`
mode. A future isolation attempt needs a deliberately prepared new migration
with an empty target and a new stable source snapshot; do not reuse this stale
partial copy or remove its terminal marker as a shortcut.

## Validation

`npm run test:vistos-archive` exercises the real SQLite schemas, keyset resume,
atomic failed pages, all-column content verification, altered checkpoint rejection,
write fencing, missing bindings, scoped routing, mixed-database batches and admin
API authorization. It also checks guarded abandonment, preservation of partial
copy evidence, rejection of stale migration work, and shared-source resumption
before any isolated write. `npm run test:vistos-jobs-payments` also includes existing
jobs/payment safety and the covering-index query-plan tests.
