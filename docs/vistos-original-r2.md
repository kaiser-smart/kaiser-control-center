# KAI-32: verified original-file storage in R2

Server-only component; no production bucket, route, upload permission or importer
is activated. The storage caller must authenticate/authorize the installation,
entity and scope. The component is not an authorization layer or an approved
physical data architecture.

The first version accepts at most 20,000,000 bytes, snapshots them before awaits,
computes SHA-256 from the actual original bytes, and asks R2 to verify the same
checksum on conditional creation. It deliberately buffers this bounded file.
Larger/streaming/multipart uploads and CSV/XLSX decoding are separate work.
The declared csv/xlsx format and source-export clock are preserved, not certified.

## Identity and provenance

Namespace hashing includes installation, entity, full scope descriptor, scope
revision, declared format and exact raw source-export clock. Reusing a revision
label with different company/range semantics cannot alias another namespace.
Object and manifest keys contain hashes, never filenames or personal data.

Within a namespace, actual file SHA-256 identifies the original. Conditional
creation never overwrites an existing object. Its immutable-by-component custom
metadata retains first uploader, original filename, timestamp, exact length and
hash. This is not a bucket-level WORM/retention policy: privileged bucket access
can change objects, and later integrity checks must detect that.

The manifest is published only after restoring the stored object and verifying
its exact size/hash and provenance. Reuploading the same bytes under a new name
or actor retains the first upload record. No public response contains source
bytes or uploader/name; inspectVistosOriginal is a private server-only read.

archiveState=verified means restored bytes were checked. formatVerified,
coverageVerified and importReady remain false. Missing PK/FK does not stop
preservation of the original, but remains a blocker for import/upsert.

## Failure semantics

R2 objects and manifests are not a cross-object transaction. A lost write reply
is resolved by exact-key readback, not a blind overwrite. Unavailable readback
stays unverified. A failed manifest can leave an intact original; retry safely
publishes the manifest while preserving original uploader/name/time. The library
does not delete retained originals on failure.

Corrupt bytes, provenance or manifests, an unexpected readiness claim, malformed
JSON, wrong identity and excessive size remain explicit errors. No auto-delete,
source-count confirmation, API checkpoint advance or business writes are added.

## Cloud verification boundary

The portable 17-case suite passes in GitHub Actions CI using a memory R2 adapter.
The real R2 run is pending explicit approval after automatic approval review
rejected the temporary Worker upload. No R2 test cases have run yet.
The intended provider check runs the same suite in a new private R2 bucket bound to
a temporary, non-public scheduled Worker. A uniquely scoped control object uses
an ETag-conditional claim; completed/running states cannot replay the suite.
The only bindings are that new R2 bucket and non-secret scope/run identifiers.
Faults (lost reply, missing readback and corrupt fixtures) are deliberate test
injections, not observed provider incidents. One synthetic object has 17,901,556
bytes to exercise the stated bounded upload size, not production throughput.

Capture source hashes, case results and control readbacks. Stop the temporary
cron, remove the Worker, delete only explicit listed keys in the verified test
bucket, confirm it is empty, then delete it and verify exact resource absence.
Never apply fixture corruption or cleanup to an existing application bucket.

Provider reference:
https://developers.cloudflare.com/r2/api/workers/workers-api-reference/

## Current evidence (2026-12-15)

Source commit c38965b837b04cbb24a6b73b51fbefbf9a2d6d46 passed all six
PR workflows, including 133 module tests and the portable 17-case suite in CI.
The CI adapter was subsequently tightened to keep its conditional check and
write synchronous after hashing; the new head must pass CI again.

The upload to Cloudflare account 3b25838c1e15dbfe5f3ac0c273826576 was rejected
before Worker creation. The prepared temporary EU bucket
codex-kai32-proof-df80f0be was confirmed empty, deleted, then GET returned 404.
Worker codex-kai32-r2-f431accb was also confirmed absent (404). No cron was added.
KAI-32 remains open until the real provider verification passes; KAI-21 remains
open for the remaining import work and Radim's production decision.
