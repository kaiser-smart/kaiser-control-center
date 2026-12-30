# KAI-42: compact exact identity and first-position storage

This is an isolated preparation under scripts/lib, not an application importer.
No production version/API/limits/migration/provider upload/business exports change.
Original prepared review branches remain unchanged.

The candidate derives from validator #379, immutable commit
827412369281befbfa4c2d38435cd07479a72a84, blob
37cd21428ae0387bc3b0aba1c455e16ddaefad2c. A factory captures trusted prepared
preflight/footer/numericId function references; it is not authorization and must
never receive upload-provided functions. Tests use hash-verified original imports.

The pinned numericId accepts only canonical positive safe integers. Consequently
its approved string ID maps injectively to Number, with no hashing, rounding,
leading-zero normalization or acceptance of extra IDs. Unsupported or unsafe IDs
remain invalid under the unchanged helper and preflight.

The global Map stores exact numeric keys and signed 1-based position slots.
Positive means first-seen; negative means already duplicated. The old occurrence
counter was used solely for that first/second distinction; full occurrence and
identity counters still increment for every duplicate as before.

Positions use lazily allocated 1024-row blocks. CSV retains all four possible
position keys in Float64Array, including optional rowNumber and safe-integer line
coordinates beyond 32 bits. XLSX uses Uint32Array for its validated rowNumber
within 1,048,576. Zero encodes an absent position field; only original positive
sanitized position values are stored. No accepted coordinate is narrowed.

A firstPosition object is materialized only for an issue that fits the existing
sample cap. A cache retains the original shared-object alias for repeated sampled
duplicates and is bounded by maxIssues. Counts remain complete after truncation.
The unique ID cap and all original error/EOF/footer/batch semantics are unchanged.
Storage is still O(unique IDs), finite and in process memory, not durable staging.

The original validator regression source, blob
cfede6ffafb435af7b3a4e323860c7b637ca6a65, is retained with import-only adaptations.
Differential tests compare full reports to the pinned original over safe-ID
boundaries, invalid IDs, duplicates across 1024/2048/4096 slots and page/batch
edges, repeated/truncated samples and aliasing, large CSV coordinates, sparse
XLSX positions, randomized mixed rows, limits and failure/EOF cases.

Both benchmark variants use the exact same prepared KAI-41 span CSV reader,
cc4a705a62e1946a03270aa7e6a9b772942b9677, blob
df7e3fcaebb9592b5bc0706e04a3485e564f528b. Only the validator differs. Original
archive/XLSX/binding references are unchanged and verified by Git blob hashes.
The candidate validator revision is the current PR head.

The KAI-40/41 harness runs 36 fresh-process measurements per variant (72 total),
two repetitions per case/mode: original reader/bound controls plus direct
reader+validator profiles for 200,000 ordinary and large-safe IDs, and a 200,000
row file containing 100,000 unique IDs twice. Expected duplicate rejection must
still reach real EOF with exact source bytes/rows and no passed binding.
The comparison asserts identical SHA/size, counts, pages, EOF, statuses, issues
and no-write flags in all 36 matching case/repetition rows.

Peak memory is Linux /proc/self/status VmHWM, including process/input setup and,
for bound mode, copying memory-archive preparation. Direct validator mode has no
archive but includes the same reader. CPU/wall exclude setup; raw rusage peaks
are retained separately. 512 MiB caps old space, not RSS. Baseline precedes
candidate on the same runner. Two observations are not an SLO/statistical
percentile, worst-case XLSX guarantee or actual workerd/R2 capacity acceptance.
Controls and regressions without savings are reported alongside improvements.

Full baseline/candidate/comparison JSON, hashes and a 90-day Actions artifact
are produced; persistent findings and complete process records go to Linear.
KAI-21/KAI-32 remain open for target architecture/provider/auth/staging,
actual source PK/FK/coverage/concurrency and separately approved production work.
