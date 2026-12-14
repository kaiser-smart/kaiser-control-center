# Invoice runner execution evidence

`GET /api/receivables/status` reports the dedicated invoice Worker's observed
execution separately from invoice publication. A flag on Pages cannot establish
whether the independently deployed Worker is enabled. No provider request,
business write, migration, scheduler change or retry is performed by this GET.

`cloudRunnerEnabled` is now `true | null`: true means a recent scheduled attempt
was observed; null means that current execution cannot be established. It never
claims the Worker is disabled merely because Pages lacks a flag. Consumers must
handle null as unknown. `cloudRunner.pagesExecutionFlag` preserves the separate
Pages configuration value without treating it as Worker configuration authority.

`cloudRunner.state` is `observed`, `running`, `waiting`, `blocked`, `error`,
`stale` or `unknown`. A recent failed attempt proves that the scheduler invoked
the endpoint, so it has enabled=true and state=error. A completed `dry_run`
attempt means the internal request succeeded; it does not mean all source data
was loaded or published. `ledgerPublication` remains the publication authority.

The read uses the existing AUDIT `(module_key, started_at)` index and selects
at most 16 metadata records in the preceding 48 hours for the exact runner and
`invoice-cloudflare-cron` trigger. No raw messages or business rows are returned.
`lastSuccessfulAttemptAt` is the latest successful request in that bounded
history, not an all-time last success or a provider-data freshness timestamp.

Evidence becomes stale 30 minutes after the latest attempt started. The Worker
currently returns without recording a run when no action is due or a preflight
blocks it before run insertion. Consequently stale/missing history is explicitly
unverified execution, not proof that cron stopped. Worker configuration must be
checked independently through Cloudflare; controller heartbeats covering every
tick and verified alert delivery remain separate work in NAN-7.

Missing bindings, missing tables, database failures, invalid timestamps and
unknown outcomes yield explicit unknown evidence. Neither a Pages flag nor a
database error fabricates a healthy scheduler. Existing authentication and
receivables view permission checks run before diagnostic queries.

Verification: `node --experimental-vm-modules --test scripts/receivables-invoice-runner-status.test.mjs`.
The suite exercises the actual SQL on SQLite, query plans with unrelated history,
read-only behavior, missing evidence, failures, staleness and the real API handler
with isolated auth/publication dependencies.
