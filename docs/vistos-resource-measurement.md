# KAI-40: synthetic resource measurements before production integration

This is a measurement harness under scripts/, never application/runtime code.
It does not deploy, migrate, contact R2, read business exports or authorize import.

Run through the dedicated GitHub Actions workflow. Exact archive/CSV/XLSX/validator
and binding revisions are sparse checked out and Git blob verified. Prepared
branches remain unchanged. The main fingerprint blob is also verified.

The harness generates only deterministic synthetic fixtures in the cloud runner's
temporary directory and removes them after completion. Five valid scenarios run
both the actual reader alone and the complete read-only bound validation over a
copying memory archive: exactly 20,000,000 B CSV with long cells in UTF-8/UTF-16LE,
200,000 distinct CSV IDs, and stored/deflated XLSX with exactly 8,388,608 B selected
worksheet XML and 30,000 data rows. Three invalid scenarios cover the next byte
of CSV, the next data row, and the next byte of worksheet XML.

Every case/mode runs twice in a fresh Node process, serially, with explicit GC
before the measured interval and --max-old-space-size=512. There is a 120-second
case timeout and a 15-minute job ceiling. Timeouts/crashes and unexpected outcomes
fail the job; they are not silently omitted. Expected rejected files must remain
incomplete with the expected generated code. Valid results require exact rows,
true EOF and exact source bytes. Bound validation must perform zero writes and
retain all no-write/no-authorization flags.

measurements.json includes input SHA-256, bytes, immutable component blobs, source
head, environment, CPU user/system deltas, wall time, process memory before/after
and current address-space peak RSS from /proc/self/status VmHWM (KiB converted
to bytes). The raw process.resourceUsage().maxRSS is retained separately: across
fresh children it can retain an identical launcher-era floor, so it is not the
primary summary metric. Both include module load, input read and memory archive
setup, not a validation-only peak. Subtracting high-water values is invalid. CPU/time cover decoding/validation,
excluding fixture archive setup and the explicit GC. 512 MiB limits V8 old space,
not total RSS. Synchronous allocation peaks are captured by OS lifetime high-water,
not estimated with interval timers.

Reader-only and bound modes deliberately differ: the latter includes full schema
preflight, identity-map retention, repeated byte/hash checks and copying archive
readbacks. Archive copies are a synthetic adapter behavior, not an R2 model.
Two runs are repeatability evidence, not a statistical latency percentile/SLO.

The workflow writes the full JSON, Markdown summary, log records and a report
SHA-256, and preserves them as a 90-day Actions artifact. Record findings and
measurement limits in the native Linear report for persistent handover.

A successful benchmark means assertions and measurement collection completed;
it does not mean the observed resources satisfy a production budget. Results
must not be translated directly into Cloudflare Worker RSS/CPU acceptance.
Production still requires target workerd/provider tests, real authorized bindings,
delivery/export compatibility, concurrency and capacity/SLO decisions. KAI-21 and
KAI-32 remain open. No size limit or production setting changes in this PR.
