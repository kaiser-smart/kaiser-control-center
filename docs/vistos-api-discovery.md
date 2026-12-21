# Bounded Vistos API metadata discovery

This adds optional `view=schema&entity=Payment` and `view=catalog` modes to the existing admin-only GET /api/integrations/vistos/read-audit endpoint. The original request without a view retains its existing read-audit behavior and entity allowlist.

The schema view only logs in and reads GetSchemaEntity for a fixed allowlist. It returns technical field names and a declaration match flag. Source metadata names Directory and c_AnalysesIvo are individual probe targets, never aliases for Company or AnalysesIvo. The catalog view logs in and reads one DbObject page of at most 1,000 metadata objects. It never follows another page, reads a business record, performs a detail request or changes a contract.

Each view uses two logical operations (login and one metadata read). The existing Execute client can refresh an expired source session once and retry that metadata read, for at most four HTTP requests. All requests, including refresh and retry, consume the same shared budget. There is no business retry loop.

Both modes require the existing shared request budget, preserve an earlier deadline and cap the deadline at 25 seconds. Budget accounting can write operational records in D1; business records and Vistos are never modified. Error responses identify only login/schema/catalog, a fixed code and a numeric upstream status. Provider messages, response bodies, captions and credentials are omitted. Counts missing or inconsistent, capped catalogs, wrong entity declarations and malformed metadata cannot establish completeness or source-data verification.

A successful discovery reports writeReady=false, sourceDataVerified=false, completeImport=false and contractChanged=false. It does not enable a source in the module, verify a company scope, confirm FK mappings or authorize an import. Availability of a schema and availability of a list projection are separate observations.

Cloud tests exercise the real Execute client using synthetic responses and a synthetic budget store. They cover authentication/permissions, wire methods, call bounds, count/cap handling, malformed metadata, safe errors, redaction, expiry and budget exhaustion. Existing read-audit tests run alongside discovery tests.

This PR contains no installation-specific evidence, customer data or source exports. Live validation of the new modes requires separate review and deployment. Before any new production import, the source contracts, consistent snapshot/change semantics, storage staging and architecture must be accepted according to the existing parent task.
