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

Each page is bounded to 1,000 rows and a total of 4 MB of raw column data and
serialized UTF-8 payloads. It uses at most two JSON parameters, each at most
2,000,000 bytes including escapes, commas and its own array framing. Individual
raw and serialized rows also retain the 2 MB bound. A larger page is shortened
to an ordered prefix; rows are never reordered to fill a parameter. SQLite
integers outside the exactly representable JavaScript range are rejected before
reading their numeric values. Each `json_each` insert preserves column values;
the copy never parses text JSON fields into objects. One or two INSERTs and the
checkpoint share the same target transaction. Verification independently bounds
the target mirror as well as the source page. At most 50 pages are accepted
in one request, with a 15-second loop deadline. A target transaction commits the copied rows and
cursor together and releases its owner lease atomically, protected by the same
revision and owner comparison. The response is the acknowledged committed state;
an uncertain commit still requires a fresh status read before retrying. Independent
freeze reads and source/target schema reads run concurrently on every page.
Each page executes at most 13 SQL statements, including two data INSERTs, first-page counts and
empty-table transitions. Fifty pages plus a 200-statement reserve for authentication,
connector bookkeeping and error cleanup stay within 850 statements per request.
Cloudflare's [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
allow a 50 MB aggregate query result while retaining the 2 MB string/row limit.
Raw source and mirror fetches remain bounded to 4 MB of column data; transport
JSON escaping and field names add overhead below that aggregate result ceiling.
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

## Validation

`npm run test:vistos-archive` exercises the real SQLite schemas, keyset resume,
atomic failed pages, all-column content verification, altered checkpoint rejection,
write fencing, missing bindings, scoped routing, mixed-database batches and admin
API authorization. `npm run test:vistos-jobs-payments` also includes existing
jobs/payment safety and the covering-index query-plan tests.
