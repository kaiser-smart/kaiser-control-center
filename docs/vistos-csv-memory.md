# KAI-41: reduce CSV allocation while retaining the decoder contract

This is an isolated candidate under scripts/lib, based on immutable prepared
CSV #377 at b6b0de6e7f92bba0b86bd429b9d8978943e68a7f, blob
4624cbd94c34315d865fd73838697b80baffea42. It is not imported by the application.
No production version, API, limits, migrations, deployment or business data change.
The pending original review branch and other prepared branches remain untouched.

The candidate keeps the original character path for the first 16 code units of
any field, avoiding regex/slice setup for common short IDs and captions. It then
appends contiguous plain spans from the existing bounded decoded
chunk, avoiding string-node allocation per code unit. Quotes, delimiters, NUL,
line endings, after-quote rejection and the first offending limit unit retain
the original single-unit path. Spans stop before both cell and record limits;
the next unit follows original precedence, including record-before-cell failure.
Positions and limits remain in UTF-16 code units. Decoder chunk limits, page
bounds, snapshot semantics, source cancellation and complete/EOF handling remain
unchanged. UTF-16 surrogate pairs, BOM and Windows-1250 keep their existing rules.

The original 50-case CSV regression source (blob
3fa70fdf71c2bccc0231f55f4aac3d3c25572084) is retained with only import adaptations:
the candidate import and pinned preflight import. It includes a real synthetic
20,000,000-byte stream and next-byte rejection. Additional differential tests
compare complete events, positions, generated error codes/counters and source
lifecycle against the exact hash-verified original across valid/malformed CSV,
lowered limits and equal-position precedence, UTF-8/UTF-16LE/UTF-16BE/Windows-1250,
split boundaries, late errors, transport faults and early cancellation.

The KAI-40 measurement harness is reused from bc23d69915439eb36ad639762ad0064ec76b480e.
It runs original and candidate variants on the same runner, each with 26 fresh
process measurements (52 total), two repetitions per case/mode. Identical SHA-256,
sizes, output row/page/EOF counts, issues/statuses and no-write flags are asserted.
XLSX is unchanged and retained as an environment/control profile.

The helper verifies all original component blobs and chooses the candidate only
under an explicit benchmark flag; declared CSV revision then names the measured
PR head. The measurement harness still loads the same pinned original archive,
whole-file validator and bound-reference implementation. The memory archive is
synthetic and copying, not R2. The new comparison checks the same environment
and produces full baseline/optimized JSON, comparison JSON, hashes and a 90-day
Actions artifact. Persistent findings and records are saved to native Linear.

Primary peak RSS is current-address-space VmHWM on Linux, including process
setup and archive fixture copies, not validation-only memory. Raw rusage maxRSS
is also retained with its launcher-era floors. 512 MiB caps V8 old space, not
RSS. CPU/wall figures are two observations, not an SLO or statistical percentile.
Baseline runs precede candidate runs serially; no timing claim should ignore
host/GC variation. Full reports expose regressions and profiles without savings.

This changes allocation strategy for the measured plain spans, not the global
identity map, copying archive protocol or XLSX representation. It cannot alone
establish a production memory budget. Actual target workerd/provider, concurrency,
real exports, source relationships, durable staging, authorization and architecture
acceptance remain separate. KAI-21 and KAI-32 remain open.
