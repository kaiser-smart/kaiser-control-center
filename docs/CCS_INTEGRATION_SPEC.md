# CCS monthly server integration

The implementation is separate from proof of a live connection. Production activation requires the verified private account, storage migrations, a dedicated cloud Worker with its own secrets, and a successful unattended source run. Do not put credentials, account identifiers, browser sessions, private exports or business control totals in this repository.

## Monthly operation

- The normal period is the preceding complete calendar month. The scheduled start is the fifth day at 08:00 Europe/Prague. Two UTC trigger times cover summer/winter time; the local calendar gate determines the one due period. Recovery runs every 15 minutes.
- A stable account/period job and a completed-period receipt prevent a second download or import of a completed month during normal operation. An explicitly requested revision has its own immutable request/audit trail and compares the existing receipt before replacing its latest pointer. A failed job retains its original dates across month boundaries. Older history is not silently selected by a new manual request.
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
- A month may contain at most 5,000 transactions and the original XLSX at most 4 MiB. Up to 500 rows use the existing atomic path. Larger exports are first staged in bounded, fenced batches (at most 120 rows/256 KiB and 96 bound parameters per statement). The complete source count, contiguous source-row range and monetary total are checked again in the final transaction. That transaction publishes all observations, the export and completed-period receipt together, then removes staging. Reports never read staging; an interrupted chunk cannot appear as a complete or partially successful month.
- A retry replaces staged rows under the new lease owner. A newer owner prevents an older attempt from publishing. A lost final-commit reply is accepted only after readback proves the same receipt, job owner, file hash and counters. Missing staging schema blocks large imports; it does not create schema during a scheduled run. The explicit size/row ceilings remain enforced with no truncation. Reconciliation and CSV output retain their existing bounds.
- Source quantity units and transaction timezone remain unverified unless a specific, confirmed source contract applies. The implementation below does not assert such a contract exists for the production account. Purchased quantities are not presented as measured consumption. A card label or printed driver name does not prove who drove.

## Confirmed source contract and identities

`CCS_SOURCE_CONTRACT_JSON` is an optional, non-secret deployment setting. Do not populate it from an assumed Czech timezone, the browser timezone, a product name or an illustrative sample. First obtain the provider/export documentation and explicitly confirm the account, validity interval, timezone and units for the exact product labels. Record who confirmed it and the private evidence reference. A contract has this shape; every value below is synthetic:

```json
{
  "version": 1,
  "status": "confirmed",
  "accountId": "D000001",
  "timezone": "Europe/Prague",
  "validFrom": "2026-01-01",
  "validTo": null,
  "evidenceId": "synthetic-provider-contract",
  "confirmedBy": "synthetic-administrator",
  "confirmedAt": "2026-01-01T00:00:00.000Z",
  "units": { "Nafta": "l" }
}
```

The supported timezones are explicit `Europe/Prague` and `UTC`; supported unit values are `l`, `kWh`, `kg` and `ks`. Product keys match exactly. Rows outside the confirmed date interval or with an unmapped product retain unverified fields. Ambiguous autumn times remain ambiguous; a date-only transaction covers the entire local day, including 23/25-hour days. The source values and local-time duplicate identity remain stable when a contract is introduced.

Automatic card-to-vehicle assignment is wired into the import only for rows with both verified timezone and unit. It uses `fleet_fuel_identity_assignments` from the additive CORE identity migration. The confirmed account/card assignment must cover the whole possible transaction interval. A card transferred during a date-only interval remains ambiguous. The assignment points to the stable Vistos vehicle identity, including vehicles without TCars. Missing identity schema leaves the row unassigned; it never falls back to a current plate or a driver's name.

The legacy `card_assignment` action remains non-automatic for compatibility. New documented history uses the shared fuel-assignment preview/confirm flow, including optimistic scope version and an idempotency request ID. Old aliases are not automatically promoted into historical truth. CCS cards never establish the person: a person may be confirmed independently from the employee directory, including former employees. Manual row confirmation carries evidence and the actor and survives later requests for the same export/period. Manual vehicle choices come from the Vistos master and person choices from employee cards; login accounts and TCars-only aliases are insufficient.

Report rows, detail, CSV and vehicle/person groups apply the same current shared-assignment snapshot. Closing or revoking a card assignment therefore changes historical attribution without rewriting source transactions, quantities or amounts. Import-time automatic matches are only a recorded proposal; they cannot remain confirmed after the underlying decision changes. Manual vehicle and person decisions have separate provenance, so confirming one never promotes the other. Existing legacy IDs/evidence remain visible as `legacy_unverified` until explicitly resolved against the main directory.

A single bounded archive query supplies the filtered row set for pagination, complete totals, groups and CSV. The limit is 20,000 matching rows; exceeding it requires a narrower period and returns an explicit limit error rather than partial totals. Raw notes and full original payloads are omitted from this aggregate projection. Lists return 100 rows per page; group lists expose their 200-group limit/truncation flag. Users allowed to view CCS but not to manage personal bindings receive empty restricted assignment options, keeping the permitted source report usable without exposing the employee directory.

Every report/detail/CSV projection additionally enforces `ccs-fuel:view_personal`. Without it, the API removes source names and notes, person IDs, person grouping and decision evidence, marks the personal branch `restricted`, and rejects a person filter. An explicit personal-data denial also applies to a role that otherwise has broad module access. Passing no user into a report helper produces a restricted projection. A vehicle decision never grants access to the evidence text because that text can also contain personal information.

## Explicit revisions and corrected purchases

`POST /api/ccs` with `action: 'revise_period'` is administrator-only. It requires the complete already imported month, the current receipt's `expectedJobId` and `expectedFileHash`, a documented reason and a stable `requestId`. It does not launch a browser in Pages. One audited revision job is queued for the normal cloud runner. Repeating the same request is idempotent; another request for an already pending revision or a changed baseline is rejected. A lost enqueue reply is resolved against the exact request event.

The runner only treats a job as a revision when its immutable request event matches the job, account and period. It verifies the baseline before acquisition and again in the final transaction. The new original XLSX is retained in R2; the previous original, ledger rows and prior receipt proof remain in the audit. An unchanged file produces a new verification receipt without another ledger copy. A changed file produces review observations, including apparently new purchases; it does not automatically add costs or remove earlier accepted rows. A failed final receipt/audit write rolls back the new ledger, and a lost successful commit reply is read back before any retry.

`review_source_correction` and `review_revision` cannot use `accept_new`: that would count the original purchase and its corrected version together. An administrator must either mark a proven duplicate or use `action: 'replace'`. The read-only `view=correction` displays compatible accepted originals and the new amount. Replacement requires the exact original/correction IDs, both current update timestamps, a reason and `requestId`. The candidate must share the source event and printed time; a date-only coincidence is insufficient. One transaction marks the old observation as superseded, accepts the correction, preserves independently confirmed person/vehicle decisions and appends the audit. Both source payloads and originals remain available. Concurrent edits roll back the whole decision; an uncertain reply is resolved from its immutable request receipt.

Duplicate comparison uses the original printed timestamp even for records written by the old importer. A later confirmed UTC conversion therefore cannot turn the same existing purchase into a second accepted cost.

## Status and user controls

`sourceConfigured` comes only from a recent dedicated-Worker heartbeat and contains no credentials. It is not proof of working acquisition. `sourceConnected` additionally requires a receipt with verified provider totals and no newer failure. Last success, monthly receipts, next monthly start, server heartbeat and queued/blocked jobs remain separately visible.

Each scheduled completion writes a bounded `runner_finished` outcome to the existing event ledger. `scheduler.lastResult`/`lastResultAt`, `scheduler.healthy` and `lastRunnerError` distinguish runtime health from the receipt-backed import success. Health requires a recent terminal result at or after the latest heartbeat; a new heartbeat with a missing outcome cannot borrow health from an old success. Failures contain only allowlisted `code` and `phase`, for example `ccs_storage_busy` / `heartbeat_write` or `ccs_source_unavailable` / `source_login`. Provider HTML, SQL, stack traces, cookies, account values and credentials are not copied into diagnostics. If storage cannot retain the outcome, the Worker still emits that safe diagnostic and rejects `waitUntil`; a technical failure must not become Cloudflare `outcome=ok` just because it was caught. An expected blocked configuration remains visibly blocked without repeated login attempts.

`POST /api/ccs` with `action: 'sync'` queues the preceding complete month. It does not execute browser acquisition in the Pages request. Repeating the request for a completed period returns `alreadyCompleted: true`.

The CCS workspace offers a documented month-revision request, shows the old/new amount before replacement, and lets the reviewer explicitly select which identity branch is being confirmed. A person-only confirmation never also sends an unchanged automatic vehicle as a manual decision. The open workspace refreshes through read requests every 30 seconds; it preserves a revision draft and marks retained data as stale after an outage. A lost read permission clears the previous projection, including any open personal detail.

An account that has not been configured continues to return an inactive status. That result does not by itself prove whether its tables already exist.

## Activation and validation

1. Verify the current production baseline and the private account against an actual downloaded export. Confirm which existing ARCHIVE database and private R2 bucket the application uses.
2. Apply only the CCS base migration if absent, the additive monthly migration, `migrations/modular/archive/20261215_ccs_import_staging.sql` for large-month staging, and the separately reviewed CORE fuel-identity migration for confirmed assignments. Preserve all existing data and unrelated migrations. No migration is applied by the import path.
3. Deploy reviewed, tested code through the existing guarded main-branch release process. The dedicated Worker needs `nodejs_compat`, the browser binding, existing archive/core bindings, private R2 and the reviewed cron expressions.
4. Configure the verified account in Pages and the Worker. Set the username and password only in the dedicated Worker's secret store through an authorized secure configuration flow. The initial empty Worker or configured schedule is not a successful source connection.
5. Run one real unattended monthly acquisition. Check original bytes, UI/source row count and total, R2 readback, committed observations, completed-period receipt and application readback. Repeat the completed-period request and verify no new acquisition or costs.
6. Record the exact deployment, Worker version, source result and actual scheduled invocation privately. Synthetic tests, a manual portal download and configured cron triggers are not substitutes for those observations.

Targeted regression commands:

```sh
node --test scripts/ccs-import.test.mjs scripts/ccs-server.test.mjs scripts/ccs-myfleetcor.test.mjs
python3 scripts/ccs-read-export.test.py
node scripts/ccs-workspace-browser.test.mjs
CCS_TEST_BROWSER=webkit node scripts/ccs-workspace-browser.test.mjs
```

Private source tests use files outside this repository. Do not upload private fixtures or control totals to public CI.

The KAI-35 regression suite uses synthetic XLSX/SQLite data to cover a 5,000-row month, interrupted chunks, missing/corrupt staging, lease takeover, lost final-commit replies, sanitized runtime failures, contract gates, date-only transfers, manual person confirmation, explicit personal-data denials, month revisions and atomic corrected purchases. The browser test uses the real component with isolated synthetic API responses, blocks external network access and checks four widths, independent identity choices, correction comparison, the revision baseline, safe refresh and permission loss. These checks validate implementation in isolation; a browser command only counts as passed when the selected engine actually runs it. They do not prove a live MyFleetcor login, Cloudflare D1 capacity/performance, the source timezone/units, historical CCS recovery or production deployment. Confirm those separately before marking the integration operational.

## Rollback

Stop the dedicated Worker's triggers, restore the previous guarded Pages deployment if necessary, and verify the actual restored code. Retain private source originals, receipts, jobs and observations. Do not drop imported records or alter unrelated fleet tables. Restoring Pages alone does not stop Worker execution.

## Reference boundaries

- The official CCS portal and FAQ describe transaction exports and monthly document availability; they do not prove an account-specific unattended API entitlement.
- CCS Carnet APIs apply to a different product. Historic BBS automatic-download references are not treated as an active channel for this account.
- Cloudflare Browser Run/Playwright documents the binding and compatibility requirements. Its download filesystem limitations require the explicit transport verification above.
