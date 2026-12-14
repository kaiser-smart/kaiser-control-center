# Vistos module and first-import preparation

## Purpose

The Vistos module exposes separate views of the provider's entities and a
graphical overview of permitted sources already used in Smart Odpady. It
connects the existing customer directory, fleet and qualified Smart evidence
alongside the raw Vistos archive. Existing customer directory URLs and the jobs
integration remain available. `ContractRow` represents contract items; it is
never substituted for `ServiceListItem`.

The module distinguishes archive reads, live provider reads, existing Smart
projections, unverified completeness, missing permissions and source failures.
A connected source can be usable with no raw archive records. Connection means
that a permitted reading method is available; it does not assert that the
upstream is currently responding or that the source is complete. An initial
checkpoint's expected count is historical evidence, not the current provider
total. A successful page and an empty archive do not prove a complete import.

## Routes

- `/vistos` and `/vistos/dashboard`: module and graphical overview.
- `/vistos?entity=ServiceList`: an entity view, with bounded pagination, exact
  source ID and a text filter explicitly limited to the currently loaded page.
- Existing `/zakaznici/firmy` and `/zakaznici/kontakty` remain available.
- `GET /api/vistos/entities` and `GET /api/vistos/dashboard`: the current registry,
  permitted sources, separate scoped archive/projection counts and bounded main
  synchronization streams. These requests do not scan every live entity.
- `GET /api/vistos/entities/{entity}`: `page`, `pageSize` (1–50), exact `id`,
  `mode` (`auto`, `archive`, `live`, `existing`) and optional permitted `columns`.
  The frontend accepts `archive`, `live` or `existing` in the URL and sends the
  selected explicit mode after resolving the catalog's `defaultMode`.
- `POST /api/vistos/import-preview`: analysis of an already decoded CSV/XLSX
  slice, at most 500 rows, 250 columns and 1 MiB JSON. This is not a binary XLSX
  upload endpoint, storage action or executable import.

## Access and source contracts

All module endpoints retain `vistos:view`, installation/company assignments,
personal and financial field permissions. Invoice and payment views additionally
require receivables access. Source fields that were stored without a disclosure
classification remain undisclosed. Provider responses are projected to explicit
columns and safe scalar/reference values.

Native sources keep their existing module checks. Vehicles additionally require
fleet access. The communal contract subset additionally requires collection
routes and financial access. A role or permission change clears cached rows;
401/403 responses clear the displayed rows and catalog. Delayed responses cannot
cross entity navigation or an owner/permission change.

The two existing shared directory entities retain their source-wide directory
meaning. Other live entity views require an existing verified read/order and
company mapping contract. Admin status alone does not invent a tenant mapping.
Missing mappings are shown as blocked availability and cannot trigger a source
scan or a background import. Source requests use the shared budget and a deadline.

### Available source kinds

| Mode | Meaning | Scope and limitations |
| --- | --- | --- |
| `archive` | Raw Vistos records retained in the scoped archive | `storedCount` and archive completeness describe only this storage. |
| `live` | An approved live Vistos reader, including the customer directory and Vistos vehicle master | A T-Cars fallback is not a Vistos vehicle source. The dashboard does not request a live total. |
| `existing` | An existing qualified Smart projection with source identity and provenance | Invoice evidence and the current communal contract subset remain partial projections. A local count is not the complete provider total. |

The server declares the default source. Qualified existing invoice and contract
evidence takes precedence when available; native Contact, DirectoryWithBranch
and Vehicle readers use the live source before a raw archive. Other eligible
areas can use the archive or an approved live reader. The UI lists the available
choices with their source labels and refuses a disabled choice. If the selected
mode changes on refresh, rows from the previous source are discarded before
reading the replacement.

The catalog supplies `sources[]` with `mode`, `label`, `available`, separate
`count`/`countVerified`/`countObservedAt`, `provider`, `nativeModule`,
`sourceEntity` and `scopeDescription`. Source completeness, health and age are
separate from connectivity. `sourceUpdatedAt` describes source evidence;
`loadedAt` only describes this response. `syncStatus` refers to the default
source; `archiveSyncStatus` and the archive source's own `syncStatus` retain the
archive state. `managed_by_module` and `on_demand` never imply that an archive
delta synchronization has been enabled.

DirectoryWithBranch is a shared view that can overlap Company and DirectoryBranch;
its IDs are not silently relabelled as those entities' IDs. A waiting Company or
DirectoryBranch view offers an explicit link to the shared directory only if
that source is available. Bank transactions do not become Vistos Payment records
merely because they appear in finance.

Contract pages read the same bounded, verified snapshot used for their overview.
They select one representative per parent before pagination and project only
permitted scalar fields. They do not join the archive back to an aggregated
parent list: an unfavorable query plan can otherwise repeat that aggregation
for every row and exceed the database deadline. Regression tests exercise the
query plan with unrelated historical batches and updated planner statistics.

### Dashboard and record presentation

Coverage measures connected data areas. Archive and existing-source record
counts are shown separately and are never added into a purported unique total.
A source count is displayed only with its own verification. Live sources without
a confirmed total show “Živý zdroj” and no zero-valued bar. The archive count and
archive completeness remain explicitly labelled secondary information.

Partial or stale projections retain visible scope and age labels even when
connected. An invoice row with `quality.status: "review"` shows “Částky vyžadují
kontrolu”; internal diagnostic flags are not added as table data. Unknown amounts
remain distinct from zero. Source decimal strings, nulls and booleans are
preserved when rendering, and all values and source descriptions are escaped.

The dashboard refreshes its metadata once per minute while visible. Entity pages
are read on opening, source/filter/page changes or explicit refresh; the minute
timer does not fan out into per-entity provider requests. Text filtering is
limited to the disclosed columns of the current page. Exact source ID filtering
and server pagination are validated against the returned identity, requested
mode and page contract.

## Import preview contract

The request contains `entity`, `columns`, `rows`, optional `exportedAt`, and
optional `scope`. The caller must be an administrator with module access and
integration management rights. The server obtains column names and captions
from the exact entity's `GetSchemaEntity`; it rejects client-provided schema or
`verified` claims. Caption conflicts are errors when used as export headings.
Technical API column names are preferred.

Use exact source decimal text, not a floating-point conversion. Preserve source
identity, empty values, dates and foreign IDs separately. Only a reviewed source
time zone can interpret local timestamps; host time zone and caller claims do
not establish one. A source FK caption is not a stable referenced identity.

The preview returns safe counts, column names, row numbers, diagnostic codes and
an audit hash. It returns no source rows, persists no files or records, advances
no checkpoint and reports `writeReady: false`. A complete write workflow still
needs approved relationship/company mappings, source counts, input manifests,
capacity assessment, recoverability, export-time delta overlap and a verified
production batch. A `full` declaration alone never verifies completeness.

## Deployment and verification

Before approved production rollout, apply
`migrations/vistos-archive/0003_vistos_module_scope.sql` only to the existing
`DB_VISTOS_ARCHIVE` database after confirming the actual binding. The covering
index keeps scoped counts away from large payload columns. It does not modify
source data, permissions, source contracts or checkpoints.

Use the existing protected production deployment workflow and exact reviewed
commit. No new bindings, provider credentials or persistent source data are
introduced by this change. A preview deployment without database bindings cannot
establish production behavior.

Required verification: module and import-preview unit/API tests; customer route
compatibility; pinned app patch and finance regressions; generated connector
catalog; syntax/build; isolated browser interactions at mobile and desktop
widths with synthetic data. After deployment, independently verify allowed and
denied views, scoped counts, archive/live/existing source selection and error
presentation. Browser regressions cover native sources with an empty archive,
existing-source precedence, partial-source and row-quality labels, metadata-only
minute refresh, the shared-directory link, source-change cleanup, permission
revocation and late responses at 320, 375, 768 and 1440 pixel widths.
No production business mutation is required for verification.

Rollback restores the previous application version. The additional index can
remain; no imported records or data migrations are undone by code rollback.
Original exports and production records must never be committed to this public
repository or included in CI fixtures/artifacts.
