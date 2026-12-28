const PREFIX = "monitoring/data-box-plus";
const LOCK = `${PREFIX}/sync-lease.json`;
const MAX_AGE = 45 * 60_000;
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
function parts(now) { return Object.fromEntries(fmt.formatToParts(new Date(now)).filter(p => p.type !== "literal").map(p => [p.type, p.value])); }
function recent(value, now, max = MAX_AGE) { const t = Date.parse(value || ""); return Number.isFinite(t) && t <= now && now - t < max; }
async function object(bucket, key) { const entry = await bucket.get(key); return entry ? { etag: entry.etag, value: await entry.json() } : null; }
async function put(bucket, key, value, onlyIf) { return bucket.put(key, JSON.stringify(value), { onlyIf, httpMetadata: { contentType: "application/json" } }); }

// Normal scheduled sync and private recovery share the same atomic lease.
// A process crash leaves a bounded lease; it never creates an unlocked retry.
export async function withDataBoxSyncLease(env, task, { now = Date.now(), source = "scheduler" } = {}) {
  const bucket = env.SMART_ODPADY_DOCUMENTS;
  if (!bucket?.get || !bucket?.put) throw new Error("sync_lease_storage_missing");
  const current = await object(bucket, LOCK);
  if (Number(current?.value?.leaseUntil) > now) return { status: "already_running" };
  if (source === "monitor" && recent(current?.value?.lastAttemptAt, now)) return { status: "recent_attempt" };
  const state = { owner: crypto.randomUUID(), source, startedAt: new Date(now).toISOString(), lastAttemptAt: new Date(now).toISOString(), leaseUntil: now + 10 * 60_000 };
  const claimed = await put(bucket, LOCK, state, current ? { etagMatches: current.etag } : { etagDoesNotMatch: "*" });
  if (!claimed) return { status: "already_running" };
  try {
    const result = await task();
    await put(bucket, LOCK, { ...state, leaseUntil: 0, finishedAt: new Date().toISOString(), status: result?.status || "completed" }, { etagMatches: claimed.etag });
    return result;
  } catch (error) {
    await put(bucket, LOCK, { ...state, leaseUntil: 0, finishedAt: new Date().toISOString(), status: "uncertain" }, { etagMatches: claimed.etag });
    throw error;
  }
}

export async function recoverDataBoxSync(env, task, { now = Date.now() } = {}) {
  const local = parts(now);
  if (local.hour !== "08") return { status: "not_due" };
  const report = (await object(env.SMART_ODPADY_DOCUMENTS, `${PREFIX}/latest.json`))?.value;
  if (!report || !recent(report.checkedAt, now, 10 * 60_000) || report.status === "unverifiable" || report.active !== false
    || !report.issues?.includes("scheduler_stale") || !report.mailboxes?.length
    || recent(report.latestAttemptAt, now)) return { status: "not_needed" };
  const runDate = `${local.year}-${local.month}-${local.day}`;
  if (report.runDate !== runDate) return { status: "not_needed" };
  return withDataBoxSyncLease(env, async () => {
    const key = `${PREFIX}/recovery/${runDate}.json`;
    const claim = { startedAt: new Date(now).toISOString(), status: "running" };
    const claimed = await put(env.SMART_ODPADY_DOCUMENTS, key, claim, { etagDoesNotMatch: "*" });
    if (!claimed) return { status: "duplicate_prevented" };
    try {
      const result = await task();
      const status = ["success", "partial", "failed"].includes(result?.status) ? result.status : "unconfirmed";
      await put(env.SMART_ODPADY_DOCUMENTS, key, { ...claim, status, finishedAt: new Date().toISOString(), syncRunId: result?.syncRunId || null }, { etagMatches: claimed.etag });
      return { status, syncRunId: result?.syncRunId || null };
    } catch {
      await put(env.SMART_ODPADY_DOCUMENTS, key, { ...claim, status: "uncertain", finishedAt: new Date().toISOString() }, { etagMatches: claimed.etag });
      return { status: "uncertain" };
    }
  }, { now, source: "monitor" });
}
