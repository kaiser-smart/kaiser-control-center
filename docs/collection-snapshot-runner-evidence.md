# Snapshot runner evidence (NAN-27 / NAN-7)

The Worker used to record every non-successful internal Pages snapshot response
as skipped, failed_count=0. It discarded the HTTP status, and a malformed HTTP
200 could become another skipped attempt. Duplicate invocation also replaced the
rule's last outcome with skipped, potentially hiding its original failure.

The internal transport now separates errors from verified configuration/capacity
blocks. Both automation audit tables and rule state retain the actual outcome;
duplicate slots keep their own skipped invocation without replacing the rule's
source attempt. HTTP failures get an allowlisted server code or a generated
HTTP-specific code. The safe message retains the numeric status. A transport
failure records unknown outcome rather than copying the thrown error.

Successful responses must identify a ready Vistos communal batch with matching
bounded row counts and a nonnegative issue count. Explicit waiting remains a
non-successful skipped attempt; missing configuration is blocked. Only scheduler
metadata crosses the helper boundary; source rows, HTML, arbitrary server errors,
cookies and provider credentials are not forwarded into audit/logging. The Worker
completion log includes only safe code/status/outcome metadata.

## Production evidence and its limits

Read-only indexed audit inspection on 14 December 2026 confirmed failures in the
14:15 and 14:30 Europe/Prague slots, both approximately 125 seconds long. They had
collection_routes_pages_snapshot_failed with skipped and failed_count=0. The
14:45 and 15:00 slots then completed; the latter referenced 3390 source rows.
The index-bounded query read 13 rows and wrote none. Existing source data were
not reimported, reset or edited.

The historical HTTP status and cause were not recorded. Sampled observability
did not return those individual requests. Duration alone does not establish a
524 response, a provider timeout or D1 overload. This change fixes the proven
classification/provenance gap; it does not claim to fix a proven underlying
source/edge timeout. New exact failure codes make the next occurrence diagnosable.

## Retry and deployment boundary

No immediate retry is introduced. An interrupted or unsuccessful POST may have
already persisted or published a batch. Do not retry/reset its journal based on
the transport failure alone. Same-slot uniqueness remains; the next ordinary
15-minute slot can run normally. No scheduler, source filter, API budget, capacity
limit, checkpoint, snapshot publication or operational route logic changes.

The correction is in the scheduled Worker's code path. Deploy the reviewed Worker
through the existing process only after Radim decides. Pages endpoint behavior,
bindings, secrets and migrations are unchanged. Existing failed history is not
rewritten. After rollout, verify an actual scheduled slot, the audit/rule/log
metadata and retained snapshot availability. Synthetic error tests establish the
failure contract; production fault injection is not required or authorized here.
NAN-27 remains open until approved rollout and verification. Wider NAN-7 is still
subject to its original acceptance, source contracts and remaining watchdog work.

## Verification

node --test scripts/collection-routes-snapshot-runner.test.mjs

Synthetic helper cases cover HTTP failures including 524, invalid JSON/HTTP 200,
malformed ready envelopes, source identity/count inconsistency, safe data
projection, configuration and capacity blocks and transport uncertainty. Actual
runner tests use SQLite and the original migrations to verify both audit rows,
rule state, counters, deduplication, preserved errors and next-slot recovery.
The workflow also runs existing snapshot freshness, capacity, publication and
daily draft preparation regressions, catalog, syntax, build and whitespace checks.
