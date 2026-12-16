# KAI-2: comparison generation in read-only diagnostics

A historical comparison can restart after source count, anchor or ordering checks fail. Its offset belongs to that generation; a lower offset does not by itself mean stored source records were deleted. The importer already retains previously observed rows. Existing status projections omitted the generation, so callers could not reliably distinguish a new comparison from progress in the old one.

This change includes the existing generation in non-parent stream summaries, metadata-only checkpoint pages and GET /api/jobs streams. Parent group totals remain aggregate counts, without a meaningless aggregate generation. No comparison payload, lease owner, last source ID or source field is added to diagnostics.

No importer, write, lease, capacity, budget, migration, scope or restart policy changes. This improves evidence; it does not prevent or retrospectively explain every restart. Compare offsets only within one installation/entity/mode/generation. Use stored import totals separately and do not infer source completeness.

Validation: existing SQLite history tests plus a real importer anchor-shift restart, generation exposure through all three projections, unchanged checkpoints after reads, preservation of earlier source records, parent scope and keyset pagination. Runs in existing cloud GitHub Actions workflow. No real source values or production exports are in this change.

Production acceptance remains separate: review exact PR/head, deploy through the existing approved Pages process, then observe generation and offset together. This PR must not close all of KAI-2 or KAI-3.
