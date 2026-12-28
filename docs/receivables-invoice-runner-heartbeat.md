# Scheduled invoice tick evidence

The dedicated invoice Worker runs every 15 minutes. Its original work history
only records an invocation after work has been selected. An idle, source-barrier
or capacity-blocked return therefore did not record a tick. The last work
attempt becoming old is not sufficient evidence that the controller stopped.

The Worker now wraps its existing action in an awaited heartbeat lifecycle.
It uses the existing AUDIT `module_automation_runner_runs` table with a distinct
runner name, `receivables-vistos-invoice-heartbeat`. Binding metadata identifies
`DB_AUDIT` / `SMART_ODPADY_AUDIT` explicitly. A stable primary key derived
from the exact scheduled instant bounds the standard schedule to 96 new rows
per day and makes duplicate tick metadata idempotent. Only the invocation that
inserted a running row may finish it. A duplicate cannot overwrite a live or
completed tick. This does not change the business runner's own deduplication.

There are at most two metadata statements per invocation: INSERT OR IGNORE and
an owner-scoped UPDATE. Fixed status messages distinguish idle, waiting,
duplicate, completed, blocked and failed outcomes. No source rows, customer IDs,
tokens, raw error messages or returned business payloads are persisted here.
Audit failures emit a bounded error code and never retry, suppress, repeat or
replace business work. A lost insert response may leave a running row; the
status correctly becomes stale instead of inventing a completion.

Worker configuration enables stored invocation/custom logs and samples 10% of
traces, so an AUDIT outage still has independent platform evidence. The deployed
settings previously had no observability configuration. Existing compatibility
date, bindings, secrets and placement are preserved; no external log destination
or alert recipient is added.

`GET /api/receivables/status` adds `cloudRunner.heartbeat` and `workState`. An
independent indexed AUDIT read retrieves at most one tick over 48 hours; the
existing work history remains independently bounded at 16 attempts. A fresh
idle tick proves the Worker ran even when its last actual work was hours ago.
It never changes `lastAttemptAt` or `lastSuccessfulAttemptAt`, never clears the
last work error, and never changes `ledgerPublication`. A heartbeat older than
30 minutes is stale; malformed, unavailable or missing tick evidence is unknown.
During rollout, absent heartbeat rows retain the existing work-evidence behavior
and explicitly show an unknown heartbeat; a Pages flag is still not authority
for enabling the separate Worker.

This is the tick-evidence portion of NAN-7, tracked as KAI-6 (formerly NAN-26). It does not add
notifications, an independent controller, automatic recovery, a new import,
new source API calls, a migration, capacity settings or a new schedule. Those
remain separate acceptance work. Existing permissions guard the status endpoint.

Deploying only Pages does not instrument the dedicated Worker. Production
acceptance requires the reviewed Pages code and Worker bundle, then an actual
idle cron tick, matching work/publication status and released source leases.
Do not invoke a financial sync just to test a heartbeat. Unit tests use the real
SQLite schema, verify the existing index at scale, and exercise the real Worker
handler with an isolated business callback attached to `ctx.waitUntil`.

Platform contracts checked against Cloudflare documentation:
- https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/
- https://developers.cloudflare.com/d1/worker-api/prepared-statements/
- https://developers.cloudflare.com/workers/observability/logs/workers-logs/
- https://developers.cloudflare.com/workers/observability/traces/
