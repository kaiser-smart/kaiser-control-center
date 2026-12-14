# Vistos: canonical export rows and conditional version plan

This is an isolated preparation step of NAN-20, not the completed importer or
an approved platform design. No route, binding, migration, production writer or
scheduler is introduced. NAN-23 remains the production-import prerequisite.

## Server-only preparation

`normalizeVistosExportPage` shares the existing preflight's parsing and validation.
It returns canonical rows only if the whole decoded page is valid. These records
contain private source values; never return them from public import-preview or
include them in public logs/CI artifacts. Public preflight output stays unchanged.
Exact decimals remain strings and empty values remain null. Time-zone uncertainty
or insufficient Modified precision gives no comparable precise source version.

`planVistosImportPage` accepts at most 500 rows, a verified server-loaded schema,
installation, an original-file manifest and existing-record observations. Its
private output contains proposed conditional operations; writeReady,
productionWrite and importExecuted remain false even for a valid plan.

Identity is the framed tuple (installation, entity, sourceId), keeping Company
and DirectoryWithBranch distinct. Batch identity binds original-file checksum,
installation, entity, complete schema semantics and reviewed scope revision.
Page identity additionally binds page position and decoded-input audit hash.
Field-set hashes distinguish missing columns from explicit null values.

All inputs come from the future reviewed staging adapter, never directly from
an upload request. That adapter must compute the checksum from original bytes,
authorize every row and FK target and perform successful indexed identity reads.
scopeAndRelationsVerified is a server assertion, not a caller's permission.
Unknown lookups never establish absence. A schema does not prove company scope,
relationship targets, completeness or delta coverage. Unknown columns and label
references block proposed writes; retain originals before resolving them.

## Version decisions

| Observation | Decision |
| --- | --- |
| Successful scoped absence | Insert candidate with expected absence |
| Identical content and precise/null version | Unchanged |
| Newer precise incoming Modified | Conditional update candidate |
| Older precise incoming Modified | Preserve stored newer source |
| Same Modified, different content | Review; no update |
| Different content with unknown/imprecise Modified | Review; no update |
| Changed mapping/columns, unknown provenance, tombstone | Review |
| Missing scope/FK verification or missing read result | Review; no insert |

The earlier-page identity ledger is queried only for the current page's IDs.
Do not pass the current page's own journal entry as an earlier page on retry, or
load a complete large file ledger into memory. Duplicate source IDs across pages
require review. Overlapping exports are not silently given an authority order.

## Writer contract still to implement

Enforce each expected state using unique scoped identities and an atomic
transaction. Insertion requires continued absence. Update requires the same
storage revision, Modified, schema/field-set hashes and content hash. After a
concurrent API change, re-read and re-plan; never turn a failed condition into a
blind upsert. Record outcomes, lease fencing and import checkpoint must commit
atomically with business writes in the same chosen storage domain. Resolve an
unknown transaction outcome through the journal before retry. Cross-D1 operations
cannot rely on a shared transaction. This planner alone supplies no transaction,
durable checkpoint, lease or fencing guarantee.

Missing rows never imply deletion. Import progress never advances API checkpoints
or marks bootstrap complete without independent coverage reconciliation.

The final adapter also needs original-file R2 retention and restore checks,
bounded XLSX/CSV decoding, explicit scope classification, complete counts, FK
verification, measured capacity and delta overlap. No production table is selected
by this PR. No live export or business record belongs in GitHub or CI fixtures.

## Verification and remaining acceptance

Run npm run test:vistos-module. Synthetic tests cover public preflight parity,
exact decimals, invalid pages, namespace separation, replay, unknown reads,
older-API protection, equal-version conflicts, timestamp precision, mapping
differences, tombstones, cross-page duplicates and conditional expected state.
Concurrency and partial-application tests validate the planner's contract;
they do not prove an implemented production transaction.

NAN-20 still requires missing source IDs/FKs, complete source exports, verified
source/Modified contracts, architecture approval in NAN-23, the eventual writer,
isolated cloud recovery tests and an approved production batch followed by a
real scheduled API run. This preparation must not close either issue.
