# Lossless Vistos source-field overflow

A source archive can contain a historical field value larger than D1's currently
documented 2,000,000-byte string/BLOB/row limit. Its existence does not establish
that inserting the same physical cell into another database is supported. Do not
raise the physical limit, concatenate oversized SQL values, truncate content, skip
the row, or restart an active migration.

## Representation and scope

Apply migrations/vistos-archive/0002_source_field_chunks.sql only to the selected
DB_VISTOS_ARCHIVE target. The original source and any abandoned target stay intact.
The helper table is auxiliary physical storage; it is not a tenth logical table
in the fixed migration manifest, and it adds no column to the original nine tables.

An oversized fields_json value is stored as immutable BLOB chunks, each no larger
than 256 KiB. The original row contains a strict versioned $vistosFields:2 marker
with record identity, installation, exact UTF-8 length, chunk count and SHA-256.
The original string is reconstructed byte for byte before existing decode,
disclosure, merge or fingerprint logic runs. SQL filters continue to use the
unchanged denormalized columns. No field value is dropped or reclassified.

The marker is an internal storage format, never the public DTO. The isolated
database adapter hydrates first, all, run, raw and batch results, including
projected fields through hidden verified source identity. Unsupported SQL
expressions or predicates over physical fields_json fail closed instead of
inspecting a marker as business data. A marker-looking original is wrapped and
hydrated exactly once, so provider content cannot redirect a read to another row.

An operation containing overflow references preflights the aggregate logical UTF-8
size of all returned rows before allocating a payload or reading a chunk. The 4 MB
read budget is shared across every result in a batch and applies to raw/all/run as
well as first. Ordinary results in that operation count too; normal-only reads keep
their previous behavior. An oversized result fails closed before hydration.

Only isolated application writes may create chunks. Import, detail refresh and
verified readback return chunk statements guarded by the same lease/CAS predicate
as the original record and execute them in the same D1 batch. They never perform
an independent source/archive write. Existing identical chunks are idempotent;
a conflicting payload aborts the transaction. Old versions are retained.

## Continuing an already active copy

1. Keep copying mode, all writers paused, the read rule inactive and the same
   target binding and migration ID. Deploy the reviewed chunk-aware code through
   the existing Git deployment guard.
2. Apply the additive target-only schema and verify columns, types, primary key
   and empty auxiliary storage. The existing logical target rows and migration
   state must remain unchanged.
3. Read the current migration revision and continue copy-page. Do not reset the
   cursor or logical hash. The code recognizes the original nine-table state
   without new proof fields and initializes the optional physical proof only when
   it first stores an overflow reference.
4. Continue verify-page through all nine tables. Source fields are read in bounded
   byte slices, decoded only after reassembly, and compared to hydrated target
   values. Missing, extra, reordered, cross-record or tampered chunks fail closed.
5. Approve cutover only after verification. Approval rechecks every physical
   reference against the pinned count/hash and reads the full referenced bytes.
   Deleting an entire chunk set is detected even if no remaining chunk identifies
   that set. A proof request is bounded to 100 references, 100 MB total logical
   bytes and 15 seconds. Exceeding any proof budget leaves the migration verified
   and unapproved; a separately reviewed paged-proof extension is required.
6. Only a ready migration may switch to isolated mode. Keep writers paused until
   independent scoped job/detail and capacity readbacks succeed. Resume the
   authorized read runner afterwards.

A logical row/page still fits the existing 4 MB budget. Unsupported oversized
columns outside fields_json remain blocked. Physical D1 rows and bound values
retain the 2 MB guard. The handler reserves 36 statements for an overflow page,
13 for an ordinary page, at most 700 for page work and 200 for other request work.
It returns the confirmed prefix when the next page would exceed that budget.

## Recovery and rollback floor

Before isolated writes, the untouched source remains available under the existing
controlled rollback process. Preserve the new target binding and migration ID
when rolling back code; never replace the whole configuration with an older one.

Once a target contains an overflow marker, continuing the migration and every
isolated reader must use a build containing
vistos-source-overflow.js and the hydrating database adapter. A pre-overflow
application build is not a compatible isolated rollback target. After the first
isolated write, the existing writes_started_at guard still forbids returning to
the stale shared source. Keep the current target authoritative and repair forward,
or perform a separately approved reverse reconciliation.

Schema or content validation errors leave the original logical data and cursor
intact. Read durable status after an ambiguous acknowledgement. Do not delete
chunks, remove markers, substitute empty JSON, disable integrity checks, or
change the source as an operational shortcut.
