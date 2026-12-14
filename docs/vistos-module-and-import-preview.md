# Vistos module and first-import preparation

## Purpose

The Vistos module exposes separate views of the provider's entities and a live
overview of records already stored in Smart Odpady. It preserves the existing
customer directory URLs and the jobs integration. `ContractRow` represents
contract items; it is never substituted for `ServiceListItem`.

The module distinguishes archive reads, live provider reads, missing imports,
unverified completeness, missing permissions and source failures. An initial
checkpoint's expected count is historical evidence, not the current provider
total. A successful page and an empty archive do not prove a complete import.

## Routes

- `/vistos` and `/vistos/dashboard`: module and graphical overview.
- `/vistos?entity=ServiceList`: an entity view, with bounded pagination, exact
  source ID and a text filter explicitly limited to the currently loaded page.
- Existing `/zakaznici/firmy` and `/zakaznici/kontakty` remain available.
- `GET /api/vistos/entities` and `GET /api/vistos/dashboard`: the current registry,
  scoped stored counts and bounded main synchronization streams.
- `GET /api/vistos/entities/{entity}`: `page`, `pageSize` (1–50), exact `id`,
  `mode` (`auto`, `archive`, `live`) and optional permitted `columns`.
- `POST /api/vistos/import-preview`: analysis of an already decoded CSV/XLSX
  slice, at most 500 rows, 250 columns and 1 MiB JSON. This is not a binary XLSX
  upload endpoint, storage action or executable import.

## Access and source contracts

All module endpoints retain `vistos:view`, installation/company assignments,
personal and financial field permissions. Invoice and payment views additionally
require receivables access. Source fields that were stored without a disclosure
classification remain undisclosed. Provider responses are projected to explicit
columns and safe scalar/reference values.

The two existing shared directory entities retain their source-wide directory
meaning. Other live entity views require an existing verified read/order and
company mapping contract. Admin status alone does not invent a tenant mapping.
Missing mappings are shown as blocked availability and cannot trigger a source
scan or a background import. Source requests use the shared budget and a deadline.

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
denied views, scoped counts, stored/live source selection and error presentation.
No production business mutation is required for verification.

Rollback restores the previous application version. The additional index can
remain; no imported records or data migrations are undone by code rollback.
Original exports and production records must never be committed to this public
repository or included in CI fixtures/artifacts.
