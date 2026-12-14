# Bounded invoice publication recovery

A scheduled publication can encounter D1 overload after committing earlier pages.
The confirmed publication cursor is the authority on progress. Neither a caller
offset nor an HTTP error proves whether the last attempted atomic page committed.

The existing publication loop now handles only D1 overload during a page's source/lease checks, page read, commit
or its immediate checkpoint read. It reads back the durable publication row,
requires the same source identity, revisions, current lease owner and valid
lease, and compares every page counter and last row against the exact attempted
page. An unchanged checkpoint permits replay with half the row limit. An exactly
committed transition advances from that page without replaying its rows or
incrementing counters twice. Any other transition stops with
`receivables_publication_progress_unverified`.

At most two overload recoveries are permitted per invocation, with 500 ms and
1000 ms backoff. Failed attempts consume the existing maxPages budget. The
existing 20-second deadline, 250-row ceiling, 1.5 MB page ceiling, source-version
checks and leases remain in force. A permanent failure, unreadable recovery
state or exhausted retry budget remains an explicit error. No broad reset,
schema migration, provider write, new initial import or larger quota is added.

The API exposes `attempts`, `overloadRecoveries` and `recoveredPages` alongside
the existing page count. A committed page at the attempt/deadline boundary may
return partial progress and let the next scheduled invocation continue. Final
publication/acknowledgement uses the existing completion checks.

Regression coverage uses actual SQLite transactions, simulates rollback during
invoice writes and an overloaded reply after COMMIT, checks checkpoint-read
failure, exact counters, reduced pages, exhausted retry/attempt budgets, source
changes and owner changes. It also retains existing tests for atomicity, unknown
finance, manual holds, ACK retry, large payloads and idempotent resumption.

This change makes transient overload recoverable; it does not assert which
concurrent workload caused a production overload or complete other Vistos
integration tasks. Deployment and source-to-publication freshness must be checked
independently in NAN-25.

Scheduled internal publication starts with 50-row pages instead of 250, retaining
the existing maximum of 20 page attempts and 20-second loop budget. This reduces
the maximum automatic write burst without increasing source API frequency or
changing the source schedule. Explicit public API callers retain the 250-row
upper bound; overload recovery can shrink their pages.

The shared source lease cleanup retries D1 overload at most twice. Its existing
owner predicate is retained on every attempt, so a response lost after a release
or a later owner cannot cause another invocation's lock to be cleared. A
persistent cleanup failure still surfaces and expiry remains the fallback.
