# Current planned jobs

The Modified priority stream cannot prove that today's planned jobs are complete: a job scheduled months ago may not have changed in December. On 13 December 2026 the live Vistos UI with Začátek <= 13 December and Konec >= 13 December showed 91 jobs, while Smart had only part of that selection.

The gated current_planned stream uses DateStart_To and DateEnd_From for a provider superset of the current Prague calendar day. Its native wall-clock bounds are midnight one day before and one day after the day. This conservative margin avoids relying on unverified source timezone and inclusive/exclusive instant boundaries. The existing normalized inclusive calendar fields remain authoritative for display. Every imported detail must have valid DateStart and DateEnd inside the provider superset; an ignored filter aborts the page without committing source rows or advancing the checkpoint.

Activation requires plannedFilterVerified=true together with the existing verified DateStart/DateEnd calendar mapping and mandatory details. Keep it disabled until the administrator's bounded read-audit planningDay probe confirms native filtering. Reconcile all source UI IDs against imported records before declaring the current list complete.

A partial window stays fixed through errors and midnight. A completed generation is due again on the next Prague calendar day. Due recent_modified refreshes retain priority; the current window runs before Modified priority/history between refreshes. The same shared 60/minute limit, entity/runner leases, capacity checks and backlog threshold remain in force.

The read-only GET /api/integrations/vistos/read-audit accepts planningDay=YYYY-MM-DD and rejects mixing it with Modified or parent filters. It reports source counts, stable IDs and checked detail dates; it does not mark the contract verified automatically.

Tests cover native bounds, fractional boundary values, Prague midnight and DST, malformed dates, ignored filters, disabled contracts, 429 recovery without offset loss, frozen windows across midnight and return to history after completion. Disable only this stream by setting plannedFilterVerified=false; never rewrite source values or checkpoints to claim completion.
