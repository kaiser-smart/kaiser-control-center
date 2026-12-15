# KAI-37: read-only whole-file validation across decoder pages

validateVistosFile(source, options, runtimeSchema) consumes a trusted server
decoder's async event iterator. It is not an upload API, staging writer or
authorization layer. Supply a server-loaded verified schema; never accept an
upload-supplied verified=true flag. No source bytes or business records are
written, no Vistos API is called and no Cloudflare resource is selected here.

This component can be prepared and cloud-tested independently of the pending R2
test/architecture/deployment decisions. That independence does not authorize the
blocked R2 upload, a production import or a merge of other review branches.

## Validation scope

Options declare csv/xlsx, entity, optional lower limits, and for XLSX an exact
sheetName and explicit headerRow (default 1). CSV's header is its first record.
XLSX rows before the declared header are counted as explicit preamble and trigger
a review warning; no header is guessed if that row is missing.

The existing export preflight validates a header once and field values in
bounded batches. Header issues are not multiplied by the number of batches.
Default legacy preflight behavior is unchanged. Its new internal phase=header
returns headerValid without canStage, phase=rows resets already-checked header
warnings, and recognizeFooter=false prevents slice-local footer skipping.
Row phases do not report a batch's short creation window as a whole-file result.

Positional CSV strings and typed XLSX values are checked without number/date
guessing. Excel errors remain file errors, including unmapped columns. A numeric
XLSX cell mapped to date/datetime requires a schema encoding explicitly matching
the workbook's excel1900/excel1904 system. Text/date cells cannot silently inherit
a numeric serial encoding. Exact numeric lexemes remain strings and the existing
schema's decimal rules still apply; scientific notation is not converted via
Number. Actual source ID validation uses the existing numericId contract.

A bounded map detects repeated valid source IDs over the entire single-entity
file, across both decoder pages and preflight batches. Identical and conflicting
repeats are both rejected; nothing silently picks a winner. Counts distinguish
additional occurrences from the number of distinct repeated identities.
Diagnostics keep first/repeated source positions, not the source ID itself.

The last nonempty record is retained as a candidate. Only after a valid decoder
completion AND actual iterator EOF may it be excluded as a Vistos export footer.
Empty records after it do not change that. A footer-like record in the middle,
including the last row of an earlier page, is ordinary data and is validated.
For XLSX the caption must actually be a string cell and remaining cells must be
blank/missing strings or explicit blanks. A typed error or date cannot disguise
itself as a removable string footer.

## Protocol and completion

Expected decoder versions are vistos-csv-v1 and vistos-xlsx-v1. Page numbering,
stable headers/configuration, physical CSV record/line positions, actual XLSX
row/cell addresses, row/page totals and source-byte counters are checked.
Pages must be incomplete and writeReady=false. A workbook event is mandatory for
XLSX. Counts include source blank/footer records and actual observed sparse rows;
unobserved XLSX row-index gaps are not invented as empty records.

A completion marker alone is insufficient: duplicate/trailing events, a later
decoder exception, absent markers or mismatched counters cannot pass. Any early
stop closes the source iterator. The schema/options are snapshotted before
asynchronous source consumption, and page events before awaited validation.

A report distinguishes parseComplete from validationPassed. A structurally
complete file with bad IDs/values can have parseComplete=true but still be
rejected. Missing/failed decoding remains incomplete; protocol violations are
rejected without claiming completion. Interim counts in an incomplete/rejected
early-stop report are partial observations, never a completed import.

Even a passed report is only validated_for_review. canStage, writeReady,
fileIdentityVerified and sourceCoverageVerified always remain false.
Whole-source completeness, original SHA-256, company authorization, actual FK
resolution and delta cutover remain explicit review requirements. There is no
claim of global API reconciliation, original-byte verification or resumable
staging. A report is not a trusted publish token or a durable checkpoint.

## Bounds and diagnostics

| Bound | Hard maximum / default |
| --- | ---: |
| Source data records / identity keys | 200,000 / 200,000 |
| Source columns / server schema fields | 250 / 250 (independent caps) |
| Captured cell UTF-16 units | 100,000 |
| Decoder rows per page / serialized page UTF-8 bytes | 500 / 1,048,576 |
| Validation batch rows / sum of cell-array JSON bytes | 500 / 1,048,576 |
| Issue samples | 200 |
| Serialized runtime schema bytes | 65,536 |
| Decoder source byte count | 20,000,000 |

All overrides can only lower caps. State retains one bounded page/batch, one
pending nonempty row, bounded identity positions and issue samples; full file
rows are not collected. The identity map is ephemeral and explicitly bounded.
This is not a measured Workers memory/CPU/concurrency acceptance; that remains
necessary with actual imports and selected physical architecture.

Issue counts remain complete within the observed input even when samples are
truncated. Decoder exceptions are represented as file_decoder_failed; arbitrary
exception messages are not copied. Issues retain safe codes, physical positions
and column indexes, excluding cell values, raw captions and source IDs. Counts
do not authorize publication. Original decoder diagnostics can be inspected
separately under the server's existing permissions.

## Cloud evidence and integration boundary

Unit tests run inside test:vistos-module. A dedicated cloud CI step additionally
checks out the exact prepared CSV and XLSX revisions in isolated fixture paths:
- CSV b6b0de6e7f92bba0b86bd429b9d8978943e68a7f (PR #377)
- XLSX 0dc5efde89cf9d99f61da2e12e045399092faa36 (PR #378)

The end-to-end suite verifies all four decoder Git blob hashes before imports.
It runs actual CSV and generated stored/deflated XLSX through those readers and
this validator, covering global duplicates, footer boundaries, sparse/multiline
positions, date1904 contracts and late failures. No upstream review branch is
modified or merged. No real business export is checked into GitHub.

These checks do not prove compatibility with the actual Vistos exports.
Integrating the readers, original archive and durable unpublished staging,
binding reports to source/scope/schema revisions, resolving PK/FK/coverage and
running an approved production batch remain work in KAI-21.
