# Verified Vistos invoice publication

## Flow and schedule

The dedicated invoice runner reads changes from Vistos at **06:30, 10:30,
14:30 and 18:30 Europe/Prague** every day. Its existing 15-minute Cloudflare cron
also resumes interrupted imports, finishes publication, and catches a missed
source slot. Catch-up compares the source watermark with the most recent planned
slot, including across a daylight-saving transition. It does not require a page
visit. A resumed or scheduled incremental import waits while historical invoice
reconciliation is merging into the master snapshot. The same guard is enforced
on the server, including manually invoked incremental operations.

The source import is read-only in Vistos. Its completed master lives in ARCHIVE.
Publication copies validated invoice values into the Smart CORE invoice mirror.
It does not post a payment to Vistos, import bank payments, calculate a live
rating, activate collection workflows, or send customer communication.

The worker retains **DB_ARCHIVE and DB_AUDIT only**. The existing authenticated
Pages endpoint performs CORE writes. No new worker binding or token is needed.
The archive capacity guard and constant-time runner token comparison remain in
place. The additive CORE migration is
`migrations/modular/core/0011_receivable_ledger_publications.sql`.

## Finance interpretation

Preview, publication, reconciliation, payment matching and rating adapters use
the shared `receivables-invoice-finance.js` interpretation. Raw source fields take
precedence over old normalized zeroes. Missing, invalid and contradictory values
remain visible as evidence. They cannot fabricate a zero balance or a paid state.
An explicit `AmountPaid: null` may mean no recorded payment only for the proven
InvoiceIssued contract with `IsPaid: false`; a missing field does not acquire
that meaning.

Currency and invoice status reference IDs are resolved only from source-proven
reference dictionaries. Unresolved currency IDs stay in distinct `VISTOS:<id>`
groups. A missing remaining amount that can be derived from known total and paid
amounts, and an unresolved currency identifier, are warnings rather than automatic
review items. They do not silently acquire an ISO currency code.

Unknown or contradictory new invoice money is held only in the publication review
table. For an existing invoice, the previous numeric values are preserved as
historical evidence and its status becomes `needs_review`; these values are not
verified current KPI totals. A failed source detail read adds
`SOURCE_DETAIL_UNAVAILABLE` and uses the same quarantine rule. Known amounts with
missing required metadata can be mirrored with `needs_review` and an explanation.

Manual `disputed`, `legal_handoff` and `insolvency_hold` states are preserved with
explicit provenance in `_ledgerPublication.manualStatus`. The original source
payment status is recorded separately. Consequently a source-derived dispute can
follow a later source payment, while an operator's hold survives both a source
update and a temporary quarantine.

## Durable publication

`POST /api/receivables/ledger/sync-vistos` with
`{"persist":true,"limit":250,"maxPages":20}` publishes or resumes the current
completed master. Existing receivables manage permission is required. A caller's
offset cannot skip work: continuation always uses the durable CORE cursor.
Without `persist:true`, the endpoint remains a read-only paginated preview.
An explicit preview batch must exist and be complete. A persisted batch must be
the current completed master.

Each invocation processes at most 20 pages, each at most 250 source rows, subject
to a soft 20-second work budget. Source reads and bulk JSON write payloads each
have a 1.5 MB UTF-8 ceiling. An oversized individual row stops with a reviewable
error rather than being silently skipped. Source reads use keyset pagination.
Bulk `json_each` statements avoid per-invoice query and bind-parameter growth.

The source version hashes the completed batch, source mapping revision, source
watermark, row count, finance revision and verified reference dictionaries. Thus
a payment change within the same master batch invalidates the publication.

Source imports, reference changes, historical reconciliation and publication
share an ARCHIVE lease. Publication additionally claims a CORE lease. Every
customer, invoice, quarantine, review and cursor write checks the source version,
CORE lease owner, expiry and revision. Each page's invoice writes and checkpoint
commit in one CORE transaction. A rolled-back page advances neither money nor
cursor; a lost response after commit resumes after that committed cursor. Cleanup
cannot release another invocation's lease.

Completion is recorded only after all expected source rows have been processed
and the source version is checked again. Reviews are retained for the current
version and the last completed version, rather than accumulating indefinitely.
Source snapshots, raw invoice evidence and invoice records are not deleted by
this retention rule.

After CORE commits completion, an ARCHIVE acknowledgement records the published
source and finance revisions and statistics. The worker can therefore decide
whether another publication pass is needed without CORE access. If this final
acknowledgement fails, the response distinguishes `done:true` from
`runnerAcknowledged:false`; the next pass retries the acknowledgement without
replaying invoice writes.

## Status and recovery

Release 0.1.914 distinguishes active source work from interrupted historical full
imports. Publication and reconciliation share one read-only pending-source check:
a full import stops blocking only when its `created_at` is strictly earlier than
the selected completed master's `created_at`. Comparison uses SQLite date values,
so equivalent ISO and database timestamp formats are handled chronologically.
An equal, newer or invalid timestamp remains blocking, as does every unfinished
incremental batch regardless of age. `updated_at` does not establish supersession.
Historical batches, statuses, counters and source invoice rows remain untouched;
this fix does not mark an incomplete import complete or delete its evidence.

`GET /api/receivables/status` includes `ledgerPublication` and the Prague source
schedule. Publication status reports current and last published source versions,
watermarks, processed/published/excluded/review counts, cursor, last publication
time, waiting reason and last error. A missing migration, pending source import,
active reconciliation merge or changed source is explicitly stale. A completed
publication with reviews is `published_with_review`; completion does not certify
quarantined records as valid.

The internal authenticated runner endpoint accepts `publish` and automatically
starts publication after a completed source pass. Its response reports actual
ledger progress and whether writes occurred. If publication fails after work may
have committed, it reports `writesLedgerMayHaveCommitted:true`, allowing a caller
to inspect the durable state instead of assuming no writes happened.

Publication can be retried without resetting its cursor. A new source version
automatically restarts progress for that version while preserving the previous
publication's watermark and review evidence. An unfinished reconciliation merge
must finish before an incremental import or publication proceeds.

## Verification

### Reviewed UI source patch

The receivables UI and customer directory changes are stored as the readable, versioned unified patch
`patches/receivables-current-finance.patch`. This is a transport bridge for the
large existing `src/app.js`: the checked-in original remains intact, while
`scripts/receivables-ui-source.mjs` deterministically materializes exactly the
already tested application source. It applies every hunk at its exact position
and verifies the complete input and output with SHA-256:

| Source | SHA-256 |
| --- | --- |
| Original | `3d406801bc09e5fda8b2bf33268a477f594921cae0ee62b2c6eec1f271862433` |
| Tested combined target | `05a2c20e0adcb799ce5ad1dfc9c29e59a28bbcf6be7febb05ce4691c37dc6006` |

The reviewed 2026-12-06 rebase preserves the previous finance-only target
`473c0284aff54739c519516f107f13b0ef2700021a2f7dee1f1c6db4e4978e94`
and adds only the customer directory UI integration: customer routes, navigation,
list mounting and existing diagnostics moved into customer settings. The 15
finance hunks and 15 customer hunks do not overlap in the pinned original.
Applying either set first produces the same combined target. The content of the
finance-only-to-combined diff was checked against every hunk of the reviewed
customer-only diff. The original source hash and all exact-position checks remain
unchanged; the earlier finance-only target is not an additional accepted input.

The existing build applies this patch only to `dist/src/app.js`, after copying
sources and before the existing module-import versioning step. The development
server uses the same helper when serving the original `/src/app.js`; a preview
of `dist` serves the already built file. There is no browser-side patching,
evaluation of patch contents or additional access permission.

An already materialized target is accepted unchanged, covering a delayed direct
source upload. Any other input hash, hunk mismatch or incorrect result stops the
build; the development server returns an error instead of a partly changed app.
Future unrelated edits to `src/app.js` require an explicitly reviewed patch
rebase and new pinned hashes, or integration of the materialized source followed
by removal of this bridge. Do not weaken the hash checks to accept an unknown
base.

`scripts/receivables-ui-source.test.mjs` verifies exact combined target materialization,
both UI integrations, rejection of modified finance or customer patch content,
rejection of unrelated input and idempotence on the target. The finance UI tests
read the same materialized source as build and development serving.

Synthetic SQLite tests in `scripts/receivables-ledger-publication.test.mjs` cover
bounded cursor resume, raw-over-legacy interpretation, source-version changes,
atomic rollback, lost committed responses, lease loss, acknowledgement recovery,
manual hold provenance, unavailable source detail, review retention, source merge
barriers, read-only GET normalization, UTF-8 limits and internal authentication.

`scripts/receivables-invoice-sync-runner.test.mjs` covers all daily Prague slots,
both DST transitions, a blocked 06:30 slot caught at 06:45 without another 07:00
source request, initial activation retries, publication-only resume, same-slot
deduplication and the existing capacity guard. Source import recovery tests retain
coverage of interrupted staging, atomic master application and complete invoice
pagination.

## Release 0.1.913 worker artifact

`docs/releases/0.1.913/receivables-invoice-sync-runner.js` is the versioned, bundled worker for the Cloudflare editor deployment. It contains no credentials; existing ARCHIVE/AUDIT bindings, variables and the runner secret remain configured in Cloudflare. Generate it from this release with:

```sh
npx --yes esbuild@0.25.0 workers/receivables-invoice-sync-runner.js --bundle --format=esm --minify --outfile=docs/releases/0.1.913/receivables-invoice-sync-runner.js
```

Deploy only after the matching Pages API is live. Keep the existing `*/15 * * * *` trigger and disabled public URLs. The artifact is a release record, not the source entrypoint for future Wrangler deployments.

## Indexed publication updates

Bulk customer and invoice updates explicitly include the nonempty source-ID
predicates used by the existing unique partial indexes. SQLite can then drive
each update from the bounded JSON page and look up its target by index, rather
than scan the full ledger once for every JSON row. Customer lookups use the same
predicates. This changes query planning only: the atomic batch, source-version
CAS, lease ownership, financial validation and durable cursor are unchanged.

The summary review deduplication and customer association use the same partial
source-ID index predicates. The customer predicates stay in the LEFT JOIN ON
clause so reviews without an assigned customer remain visible in the totals.
