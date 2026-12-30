# KAI-39: private binding of whole-file validation to an archived original

This isolated read-only composition reference under scripts/lib is not an
application route, production importer or staging writer. It can be prepared
and tested without the pending Cloudflare upload/R2 approval. No real business
exports or source values are in this change.

## Trust boundary

validateBoundVistosOriginal(bucket, input, services) receives authenticated,
authorized installation/entity/scope and a runtime schema from a trusted server
caller. The caller supplies trusted prepared module imports and their source
revisions. Never expose services, a user-supplied verified schema, or this entry
point as an upload API. This component is not an authorization layer.

The reference snapshots all JSON input and trusted service references before
the first await. It uses inspectVistosOriginal to check the original and its
manifest, then independently restores and hashes the exact selected bytes.
Only that private bounded snapshot is passed to the actual CSV/XLSX reader and
whole-file validator. A positive result requires actual decoder EOF, matching
source-byte count, successful whole-file validation, unchanged decoded bytes,
and a final inspection confirming the same complete archive manifest.

The binding includes actual original SHA-256/size/namespace, the complete
verified manifest hash, full installation/entity/scope/export-clock semantics,
the full server schema (not just its revision label), exact decoder and
validation options, and declared trusted component revisions. Canonical object
key ordering is stable; array/field ordering is retained. Changing relevant
semantics changes the profile even when bytes or revision names are reused.

The final validation hash covers a strictly projected private report with
counts, safe codes and source positions. Original filenames, actors, raw cells,
schema labels and arbitrary exception messages are not returned. First-upload
provenance is verified through the archive component and represented by hashes;
renamed reuploads retain its existing manifest.

## Result meaning

A positive status is only validated_for_review. bindingComplete means the
selected point-in-time original/profile/validation association completed.
originalBytesVerified refers to the verified snapshot; it is not a bucket WORM
or retention guarantee. A later privileged archive change requires another
inspection before any future import.

A failed validation can still report originalBytesVerified=true while retaining
validationPassed=false and bindingComplete=false. Missing/unavailable archive
evidence remains incomplete. Hash mismatch, inconsistent manifest/protocol or
changed archive remains rejected/incomplete without a positive binding.

canStage, writeReady, importReady, authorizationVerified, sourceCoverageVerified
and durable remain false. A binding digest is not a signature, attestation,
publish token, durable checkpoint or permission to write. Do not accept a
client-presented digest/report as proof of authenticity or reuse it without a
future trusted storage/authorization protocol.

## Bounds

Original bytes are limited to 20,000,000 B, runtime schema to 65,536 B, full scope
to 4,096 B and each options object to 8,192 B. The entry point is buffered; it
does not claim streaming/multipart support or a production memory/CPU/SLO
benchmark. Original readback plus decoder buffering can hold multiple bounded
copies. Reader and validator limits remain enforced by those components.

Metadata is JSON-only, depth/node/size bounded and snapshotted. Accessors,
cycles, undefined values, sparse arrays, extra decoding options and unsupported
profiles fail closed. Component errors are mapped to generated codes; arbitrary
backend or decoder messages are not copied.

## Immutable cloud verification

GitHub Actions checks out the exact prepared component revisions in separate
fixture directories and verifies all nine Git blob hashes before imports:
- archive #376: 2d63542f4f24177064554d7ae819cd5ad36a39a6;
- CSV #377: b6b0de6e7f92bba0b86bd429b9d8978943e68a7f;
- XLSX #378: 0dc5efde89cf9d99f61da2e12e045399092faa36;
- validation #379: 827412369281befbfa4c2d38435cd07479a72a84.

The main checkout's shared fingerprint implementation is also hash-verified.
Fixtures use actual original storage/inspection code over an in-memory bucket,
actual CSV and stored/deflated XLSX readers, and the actual whole-file validator.
Tests cover byte/manifest swaps, final archive continuity, caller mutations,
schema/scope/options/code revisions, duplicates, EOF failures, workbook date
systems, unsupported profiles, private errors and zero writes during binding.

These are synthetic integration tests. They do not prove actual R2 provider
behavior, compatibility with delivered exports, production authorization,
source PK/FK/coverage, staging durability or import/API concurrency.

## Remaining integration

Review this reference alongside the exact upstream revisions. Production needs
a selected/reviewed storage architecture, real authorized bindings, the pending
provider test, actual source contracts and complete exports, private durable
staging and receipt authenticity/replay policy, capacity acceptance and a
separately approved production batch. KAI-21 and KAI-32 remain open. No upstream
review branch is changed or implicitly approved by this work.
