# KAI-35 — fuel imports and audited assignments

## Release boundary

This branch prepares application code, additive migrations and isolated tests.
It does not activate a production importer, create historical assignments or
confirm a source contract. A successful build, scheduled heartbeat or synthetic
test is not proof of a complete source import.

The implementation builds on the merged NAN-22 access model. Assignment writes
remain restricted to the active administrator. CCS additionally applies the
explicit `view_personal` permission to all personal projections, filters and
exports. Do not copy production exports, identities or secrets into CI fixtures.

## What changes

- Stable Vistos vehicle identities, including inactive vehicles and equipment
  without GPS or registration plates; employee-card identities are independent.
- Evidence-backed, nonoverlapping time intervals for source identifiers, chips
  and cards. Preview, revision checks, immutable audit and idempotent readback
  protect create, close and revoke operations.
- ORWII source observations remain unchanged by assignment decisions. The same
  resolved vehicle identity drives the displayed rows, filters, totals and CSV.
- Czech operating days use `Europe/Prague`, including daylight-saving changes.
  Bounded scans and snapshot checks reject an incomplete or changed export.
- Open fuel reports refresh without discarding assignment forms. Unavailable
  data retain an explicit error or stale state instead of becoming zero fuel.
- CCS diagnostics distinguish the runtime phase and safe error category.
  Monthly ingestion stages larger files and publishes the complete period
  atomically; partial staging is never included in the report.
- A closed CCS month can only be revised through an explicit audited request.
  Source corrections require a version-checked replacement of the prior
  observation, preserving both original payloads without counting both costs.

See [fuel-identity-assignments.md](fuel-identity-assignments.md) and
[CCS_INTEGRATION_SPEC.md](CCS_INTEGRATION_SPEC.md) for limits and contracts.

## Migration and deployment order

1. Recheck the reviewed commit against the current `main`, all relevant CI
   checks, actual Cloudflare domain/project bindings and the rollback versions.
   Preserve concurrent finance and employee-access changes.
2. Verify the following additive migrations against an isolated D1 target and
   confirm capacity and restore readiness for the selected production databases.
   Do not apply unrelated pending migrations.
   - CORE: `0012_fleet_fuel_identity_assignments.sql`.
   - ARCHIVE: `20261215_orwii_read_revision.sql`.
   - AUDIT: `20261215_orwii_history_review.sql` for the optional bounded
     historical source review.
   - ARCHIVE: `20261215_ccs_import_staging.sql` after the existing CCS base and
     monthly schema have been independently confirmed.
3. Configure `ORWII_IDENTITY_ACCOUNT_ID` only after confirming which source
   account owns the existing archive. A later account change requires a scoped
   migration; changing the label cannot transfer historical assignments.
4. Use the existing protected release process for the reviewed Pages commit.
   Deploy the ORWII and CCS Worker bundles separately with their existing
   database/R2/browser bindings. A Pages deployment does not update Workers.
5. An authorized administrator supplies CCS credentials directly to the Worker
   secret store. The confirmed account, timezone, exact product units, validity
   period and documentary evidence belong in `CCS_SOURCE_CONTRACT_JSON`.
   Missing evidence remains a visible setup requirement.
6. Historical ORWII review remains disabled until its account scope and
   documented `ORWII_HISTORY_REVIEW_FROM` have been approved. With
   `ORWII_HISTORY_REVIEW_MODE=enabled`, one older UTC day is checked after a
   successful recent import. Differences are retained in separate AUDIT tables;
   this check never rewrites source observations or confirms a historical owner.
   See [orwii-history-review.md](orwii-history-review.md).
7. Preserve the existing schedules: ORWII hourly at minute 17; CCS on day 5 at
   08:00 `Europe/Prague`, with a 15-minute recovery check.
8. Verify the deployed commit and Worker versions, permissions, report/CSV
   parity and retained confirmations. Accept CCS as operational only after an
   actual scheduled acquisition with independent source count and amount,
   original R2 bytes/readback, complete receipt and an idempotent repeat.

Production migration, release and historical confirmations require approval of
their concrete target and effect. The implementation does not supply missing
credentials, timezone/unit evidence or historical chip/card handover dates.

## Rollback

Restore the recorded Pages and Worker versions independently. Retain the
additive tables, source exports, decisions and audit. Older application code may
not display new confirmations; pause new decisions if the UI is rolled back.
Correct an assignment through a versioned close or revoke operation, never by
deleting its evidence. Code rollback does not undo database changes.

## Evidence

The PR links the exact head and GitHub Actions results. Fuel UI checks use
synthetic isolated APIs in Chromium and WebKit. Real provider throughput,
source completeness, current MyFleetcor authentication and production rollout
remain separately documented acceptance steps.
