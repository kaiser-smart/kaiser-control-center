# Cloud mailbox check at 08:00

The existing `kaiser-data-box-daily-digest-runner` also performs a server health
check every five minutes. Enable it with `DATA_BOX_MORNING_CHECK_ENABLED=true`
on this Worker. Its existing dedicated token authenticates the
`morning-check` mode of the existing internal digest endpoint. No token is
copied, exposed in HTTP responses, or required on a Mac.

Every day, including weekends, the endpoint waits during 08:00–08:45
Europe/Prague for the morning server synchronization to finish. It verifies
the completed audit, scheduler freshness and each currently active credential's
mailbox status. Inactive and removed mailboxes are excluded. Running work is
reported as waiting; an unavailable audit is unverifiable, not proof of failed
ISDS synchronization. If the scheduler has no attempt for over 45 minutes and no active run, the\nmonitor requests one supported recovery sync through a private Worker service\nbinding. A shared atomic R2 lease prevents overlap with normal scheduled sync,\nand a daily recovery claim prevents repeated or uncertain recovery attempts.\nThe existing sync runner keeps its own secret, processes mailboxes separately\nand continues after a mailbox error. An unavailable audit cannot trigger recovery.

Private R2 evidence in `SMART_ODPADY_DOCUMENTS`:
- `monitoring/data-box-plus/latest.json`: latest actual health check.
- `monitoring/data-box-plus/daily/YYYY-MM-DD.json`: finalized daily result.
- `monitoring/data-box-plus/last-completed.json`: new-message baseline.

The first out-of-window check seeds the baseline, without claiming an 08:00
run. New-message counts are newly stored received records since the previous
completed check, using immutable `stored_at`, not `messages_downloaded`,
updated rows, or unread totals. Historical archive backfill can therefore count
as newly stored, and the notice uses that precise label.

A daily notice is sent only for issues or newly stored messages, to
oplustil@kaiserservis.cz, who must already be an approved daily-digest
recipient. It uses the existing SendGrid configuration and communication audit.
Healthy days without new records are silent. No databox message is sent.
An atomic R2 create-if-absent claim prevents concurrent or repeated notices.
Sending/unknown outcomes are not automatically resent. Provider acceptance
does not establish mailbox delivery.

The separate weekday 09:00 digest, its five recipients, and the half-hourly
ISDS synchronization are preserved. No new ChatGPT scheduled task is used.

## Deployment and acceptance

1. Merge the reviewed branch only after the morning, digest, database and
   full build checks pass. Verify the Cloudflare Pages production commit.
2. Upload the reviewed sync service, recovery/lease helper and sync module,\n   preserving its existing bindings and schedule. Then upload the digest runner\n   and its digest-window module with a named DataBoxSyncRecovery service binding,\n   retaining
   the existing secret binding, APP_BASE_URL, digest enable flag and logging.
   Set the monitor flag true, and the cron to `*/5 * * * *`.
3. Read back the live source, bindings and schedule. Observe at least two
   real scheduled checks with advancing private R2 timestamps and compare
   their per-mailbox results with the live audit.
4. Only then pause the local `denn-na-ten-datov-ch-schr-nek` automation. Do not
   delete it. Read back PAUSED. The first 08:00 run is a future acceptance
   milestone if commissioning occurs outside the window; do not claim it ran.

The private service probe is read-only and allows live commissioning to verify\nthe recovery connection without simulating an outage or running another sync.\n\nTests use SQLite and an in-memory conditional R2 implementation. They forbid
real network access and test DST, weekends, active scope, counts, running and
stale work, audit outage, authentication, competing claims and provider
acceptance without delivery claims.
