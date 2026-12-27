# Publication overload cooldown (NAN-29 / NAN-7)

A read-only status check on 14 December 2026 at 15:25 Prague confirmed that the
14:30 source version (35237 rows) had stopped after 750 processed rows. The last
completed publication still represented 10:30. Both application GET and a primary
key D1 metadata query showed an overload error referring to a 10-second resource
window. The source and CORE publication versions differed; resume was required.
No cursor, lease or business record was modified during this diagnosis.

The existing recovery waited 500ms, then 1000ms. Both retry delays can land within
the same rejected 10-second window. The minimum delay is now 10500ms, followed by
the existing exponential multiplier. This is not a guarantee of recovered D1
capacity or a diagnosis of the particular queries causing total resource use.

The original 20-second publication budget, page sizes, maximum attempts and two
recovery ceiling remain. If the delay cannot fit, no further in-call retry occurs;
the durable checkpoint/error stays for the next standard scheduled invocation.
The budget can therefore stop a permanently overloaded call after fewer retries.
This changes timing, not the permitted work or accounting interpretation.

Before waiting, the existing exact durable readback still distinguishes committed,
not committed and unverified outcomes. Committed rows are never replayed. Before
the next attempt, the existing code rechecks source version and both leases and
reduces the page size. Lost ownership or an unexplained transition stops writes.

Tests keep the real SQL/SQLite transaction and lost-reply cases. A new synthetic
database rejects writes for a real ten-second interval, then verifies complete
publication without duplicates. Another test leaves insufficient budget and
verifies no further in-call write and safe next-invocation resume. Real timers
are used; a zero-delay mock would not prove this timing requirement.

No schema, source filter, API budget, capacity ceiling, concurrency, protected
manual state, customer messaging, new import or production rollout is introduced.
Radim decides deployment of the reviewed Pages code. The eventual verification
must observe a real scheduled continuation of the newer source version. Passing
tests or progress made by the previously deployed code is not that proof. Wider
NAN-7 and resource architecture work remain open; the overload's full cause is
not claimed to be solved by this cooldown.
