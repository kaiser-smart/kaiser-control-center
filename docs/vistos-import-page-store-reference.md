# KAI-30: isolated import-page persistence reference

This executable reference follows PR #370's private planner. It lives under
scripts/lib and is not imported by any production handler. The SQL under
scripts/fixtures is an in-memory CI schema, **not a production migration**.
No new physical storage architecture, deployed table, binding, route, scheduler,
budget, production writer or source scope is selected or activated.

## Atomic protocol

A pre-existing scoped batch is leased with a monotonically increasing fencing
token using one conditional UPDATE. Claims never create a batch. Same-owner
renewal also increases the fence, invalidating older attempts.

commitIsolatedVistosImportPage validates page and plan hashes, scoped identities,
decisions, canonical field hashes, summary, cursor and size bounds. A page is
limited to 40 rows and 128 KiB of serialized plan, below the planner's limit.
A future staging reader must decode at that bound; do not slice an already
planned page without recomputing its manifest offsets and page identity.

The reference prepares one D1-style batch containing:
1. A journal entry guarded by exact batch scope, ordinal, cursor, owner, fence
   and database-time lease validity.
2. One persistent seen-identity entry per row, guarded by expected absence or
   exact revision/content/schema/field-set/Modified plus a false tombstone.
   Unique batch/identity keys also reject duplicates on later pages.
3. Insert/update candidates only; unchanged and older rows retain their current
   stored data. Missing source rows never cause deletions.
4. Conditional checkpoint advance with lease validity checked again.
5. Journal confirmation that requires exactly one preceding checkpoint update.

A failed guard deliberately violates a NOT NULL constraint and aborts the whole
batch. A zero-row conditional update cannot silently advance the checkpoint.
The final guard uses SQLite changes() on the immediately preceding checkpoint
statement. The fixture's table constraints are part of this reference contract.

The reference relies on one database transaction. Cloudflare documents ordered
atomic batch execution and rollback on failure:
https://developers.cloudflare.com/d1/worker-api/d1-database/#batch .
Individual statement limits still apply:
https://developers.cloudflare.com/d1/platform/limits/ .
No SQL BEGIN/COMMIT commands are sent by the reference adapter. They are used
only inside the Node SQLite test double that models D1Database.batch.

## Unknown outcomes and replay

Read the exact journal before writing. After a lost batch reply, read once;
matching committed evidence resolves success without another write. Failed
readback stays vistos_import_commit_unverified. Confirmed absence after a failed
batch requires re-read/re-plan; no blind upsert, write retry or cursor reset.

A journaled page must match its original plan hash. Replanning an already
committed page can produce a different hash and is an explicit journal conflict.
For uncertain retries retain the original server-generated plan. A replay returns
that page's historical next offset with checkpointIsCurrent=false; it never
rewinds or claims to report the current batch cursor.

The future adapter must supply a primary/consistent D1 session, successful
authorized scope/FK reads, original-file R2 manifest/checksum, measured capacity,
and the reviewed batch creation/lease policy. These private plans and fields must
not be accepted directly from an upload request, returned by public preview,
logged, or exposed in CI artifacts. This reference is not an authorization layer.

## Verification and remaining work

GitHub Actions runs real in-memory SQLite statements with D1-shaped prepare,
bind and atomic batch methods. Scenarios cover failure after every statement,
late API update and concurrent insert, lease expiry and takeover, fencing,
persistent duplicate IDs, wrong cursor, old-page replay, exact decimal strings,
older/unchanged preservation, lost reply, failed readback, malformed/oversized
plans and indexed conditional reads.

CI is synthetic cloud-hosted SQLite, not a deployed D1 integration or a scale/
capacity benchmark. Before production: approve KAI-24 architecture; select the
actual storage domain, indexes, constraints and consistent session; implement
capacity and trusted staging/batch creation; verify on disposable cloud D1;
provide missing PK/FK/complete exports and API contracts; exercise API/import
concurrency and restore; obtain Radim's exact deployment decision and verify
a real scheduled run. KAI-21 and KAI-9 remain open.
