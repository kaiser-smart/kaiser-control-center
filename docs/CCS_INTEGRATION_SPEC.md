# CCS monthly server integration

The implementation is separate from proof of a live connection. Production activation requires the verified private account, storage migrations, a dedicated cloud Worker with its own secrets, and a successful unattended source run. Do not put credentials, account identifiers, browser sessions, private exports or business control totals in this repository.

## Monthly operation

- The normal period is the preceding complete calendar month. The scheduled start is the fifth day at 08:00 Europe/Prague. Two UTC trigger times cover summer/winter time; the local calendar gate determines the one due period. Recovery runs every 15 minutes.
- A stable account/period job and an immutable completed-period receipt prevent a second download or import of a completed month. A failed job retains its original dates across month boundaries. Older history is not silently selected by a new manual request.
- After downtime, recovery selects the oldest missing month at or after the first proven completed period, at most one per tick. Before the fifth, older overdue months can recover while the newly closed month waits for its own term. A new account starts with the preceding month, without inventing account history.
- Pages only queues a request. Only `kaiser-ccs-sync-runner` owns `BROWSER`, `CCS_USERNAME` and `CCS_PASSWORD`. No copy of source credentials belongs in Pages, the client application, logs, repository, GitHub variables or a task prompt.
- The Worker has no public application route; its HTTP handler returns 404. Scheduled processing holds an account lease and verifies the owner again inside the atomic database commit.
- Source failures retain data and a sanitized reason. Authentication rejection, interactive MFA/CAPTCHA, an unsupported export transport or changed schema require administrator action; they are not retried as repeated sign-in attempts.

## Source adapter

`acquireMyFleetcorExport({from,to,account,signal}, env)` performs a normal login and navigates the public MyFleetcor UI. It verifies the displayed account, selected calendar dates, table pagination and total, then uses the visible Excel export control. It does not call an inferred private CCS API, reuse the user's cookies, change account settings or bypass an authentication challenge.

The portal may show an announcement of future two-factor authentication. That announcement is distinct from an active challenge. If a challenge is required for the actual login, acquisition stops and reports the need for intervention.

Cloudflare's remote CDP browser does not guarantee access to a downloaded file through `download.path()`, `saveAs()` or `createReadStream()`. The adapter therefore captures only the original XLSX Blob associated with the explicitly requested export. It preserves the normal download behavior, bounds the payload and closes the browser in `finally`. If that transport cannot be proven, the run fails with `ccs_export_transport_unavailable`; there is no guessed-endpoint fallback.

The acquisition result contains original bytes, format, exact dates and this independently checked proof:

```js
{
  bytes, format: 'xlsx', from, to, complete: true,
  evidence: { account, from, to, rowCount, grossMinor, currency }
}
```

A successful browser download alone is not proof of a successful unattended Cloudflare run.

## Import and evidence

- The strict XLSX reader validates the single worksheet, exact 23-column schema, ZIP bounds/CRC, text card identifiers, dates and integer monetary totals. Formulas, macros, external links and unsafe numeric card identifiers are rejected.
- The account and period must match the request. Provider row count and total must match parsed rows. A header-only month requires independent proof of zero rows and zero total; an empty or failed response is never interpreted as an empty month.
- The original file is saved in private `R2_ARCHIVE` under its SHA-256. A readback hash must match before the D1 import and completed-period receipt commit together.
- A same-file retry is idempotent. Equal-looking rows in a different export remain auditable review observations instead of silently adding costs or deleting potentially distinct purchases.
- A completed period has its own receipt even if two genuinely empty monthly exports have identical bytes. File identity alone does not establish which month was checked.
- The atomic import limit remains 750 transactions. A larger month stops with an explicit reason and needs a verified smaller-window import; no silent truncation occurs. Reconciliation and CSV output retain their existing bounds.
- Source quantity units and transaction timezone remain unverified. Purchased quantities are not presented as measured consumption. A card label or plate does not prove the driver at purchase time. Existing ORWII and vehicle economics are unchanged.

## Status and user controls

`sourceConfigured` comes only from a recent dedicated-Worker heartbeat and contains no credentials. It is not proof of working acquisition. `sourceConnected` additionally requires a receipt with verified provider totals and no newer failure. Last success, monthly receipts, next monthly start, server heartbeat and queued/blocked jobs remain separately visible.

`POST /api/ccs` with `action: 'sync'` queues the preceding complete month. It does not execute browser acquisition in the Pages request. Repeating the request for a completed period returns `alreadyCompleted: true`.

An account that has not been configured continues to return an inactive status. That result does not by itself prove whether its tables already exist.

## Activation and validation

1. Verify the current production baseline and the private account against an actual downloaded export. Confirm which existing ARCHIVE database and private R2 bucket the application uses.
2. Apply only the CCS base migration if absent and the additive monthly migration. Preserve all existing data and unrelated migrations.
3. Deploy reviewed, tested code through the existing guarded main-branch release process. The dedicated Worker needs `nodejs_compat`, the browser binding, existing archive/core bindings, private R2 and the reviewed cron expressions.
4. Configure the verified account in Pages and the Worker. Set the username and password only in the dedicated Worker's secret store through an authorized secure configuration flow. The initial empty Worker or configured schedule is not a successful source connection.
5. Run one real unattended monthly acquisition. Check original bytes, UI/source row count and total, R2 readback, committed observations, completed-period receipt and application readback. Repeat the completed-period request and verify no new acquisition or costs.
6. Record the exact deployment, Worker version, source result and actual scheduled invocation privately. Synthetic tests, a manual portal download and configured cron triggers are not substitutes for those observations.

Targeted regression commands:

```sh
node --test scripts/ccs-import.test.mjs scripts/ccs-server.test.mjs scripts/ccs-myfleetcor.test.mjs
python3 scripts/ccs-read-export.test.py
```

Private source tests use files outside this repository. Do not upload private fixtures or control totals to public CI.

## Rollback

Stop the dedicated Worker's triggers, restore the previous guarded Pages deployment if necessary, and verify the actual restored code. Retain private source originals, receipts, jobs and observations. Do not drop imported records or alter unrelated fleet tables. Restoring Pages alone does not stop Worker execution.

## Reference boundaries

- The official CCS portal and FAQ describe transaction exports and monthly document availability; they do not prove an account-specific unattended API entitlement.
- CCS Carnet APIs apply to a different product. Historic BBS automatic-download references are not treated as an active channel for this account.
- Cloudflare Browser Run/Playwright documents the binding and compatibility requirements. Its download filesystem limitations require the explicit transport verification above.
