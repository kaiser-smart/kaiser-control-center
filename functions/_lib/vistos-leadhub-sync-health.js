import { WRITER_QUIET_MS, LEGACY_QUIET_MS } from "./vistos-leadhub-writer.js";

const FRESH_MS = 15 * 60 * 1000;
const ALARM_GRACE_MS = 60 * 1000;
const CLOCK_TOLERANCE_MS = 30 * 1000;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const timestamp = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? Date.parse(value) : null;

// Pure, bounded evaluation of the existing protected status. It never schedules,
// retries, reconciles, releases a lock, or sends a notification. Only fixed
// reason codes and aggregate counts may leave this helper.
export function classifyVistosLeadHubSyncHealth(status, now = Date.now()) {
  const blocked = [];
  const review = [];
  const add = (list, code) => { if (!list.includes(code)) list.push(code); };
  if (!Number.isFinite(now)) throw new TypeError("Invalid monitoring clock");
  if (!status || status.reason === "not_initialized") {
    return { version: 1, checkedAt: new Date(now).toISOString(), state: "BLOCKED",
      alertRecommended: true, reasonCodes: ["NOT_INITIALIZED"], deliveryComplete: false };
  }
  if (!["ACTIVE", "WRITER_BUSY_OR_RECONCILIATION_REQUIRED"].includes(status.syncStatus)) add(blocked, "RUN_STATUS_UNVERIFIED");
  if (status.safetyIncident) add(blocked, "SAFETY_INCIDENT");
  if (status.subscriptionsWriteEnabled !== false || status.messagesEnabled !== false) add(blocked, "SAFETY_FLAGS_UNVERIFIED");
  if ([status.totals?.subscriptionChanges, status.totals?.messagesSent,
    status.lastRunSummary?.messagesSent, status.lastRunSummary?.restoredSubscriptions].some(value => Number(value) > 0)) add(blocked, "SAFETY_COUNTER_NONZERO");
  if (status.lastFailureCurrent) add(blocked, "LATEST_ATTEMPT_FAILED");
  const successAt = timestamp(status.lastSuccessfulAt);
  const capturedAt = timestamp(status.capturedCheckpoint || status.checkpoint);
  const appliedAt = timestamp(status.appliedCheckpoint);
  for (const [time, prefix] of [[successAt, "LAST_SUCCESS"], [capturedAt, "SOURCE_CAPTURE"]]) {
    if (time === null || time > now + CLOCK_TOLERANCE_MS) add(blocked, prefix + "_UNVERIFIED");
    else if (now - time >= FRESH_MS) add(blocked, prefix + "_STALE");
  }
  const lock = status.writerLock;
  if (lock?.active) {
    const next = lock.phase && lock.nextAttemptAt ? timestamp(lock.nextAttemptAt) : null;
    const expires = timestamp(lock.expiresAt);
    const started = timestamp(lock.startedAt);
    const eligibleAt = next ?? (expires === null ? (started === null ? null : started + LEGACY_QUIET_MS) : expires + WRITER_QUIET_MS);
    if (eligibleAt === null || (lock.phase && lock.nextAttemptAt && next === null)) add(blocked, "WRITER_TIMING_UNVERIFIED");
    // The writer also knows private legacy claim/terminal timestamps. Its
    // explicit not-yet-due result takes precedence over the public fallback.
    else if (lock.recoveryDue !== false && now >= eligibleAt + ALARM_GRACE_MS) add(blocked, "WRITER_RECOVERY_OVERDUE");
  }
  const entries = [
    ["pending", status.pending],
    ["identitiesPending", status.identityChecksPending],
    ["retriesPending", status.recordRetries?.pending],
    ["identitiesQuarantined", status.quarantinedProfiles],
    ["retriesQuarantined", status.recordRetries?.quarantined],
    ["profilesRejected", status.profileReadRejectedRecords],
    ["csvQuarantined", status.csvBatch?.counts?.QUARANTINED ?? (status.csvBatch ? undefined : 0)],
    ["csvReserved", status.csvBatch?.counts?.RESERVED ?? (status.csvBatch ? undefined : 0)],
    ["csvChecked", status.csvBatch?.counts?.CHECKED ?? (status.csvBatch ? undefined : 0)]
  ];
  const counts = Object.fromEntries(entries.map(([name, value]) => [name, count(value)]));
  if (Object.values(counts).some(value => value === null)) add(blocked, "COUNTS_UNVERIFIED");
  for (const [name, code] of [
    ["identitiesQuarantined", "IDENTITIES_QUARANTINED"],
    ["retriesQuarantined", "RETRIES_QUARANTINED"],
    ["profilesRejected", "PROFILE_READ_REJECTIONS"],
    ["csvQuarantined", "CSV_QUARANTINED"]
  ]) if (counts[name] > 0) add(review, code);
  const workPending = counts.pending > 0 || counts.identitiesPending > 0
    || counts.retriesPending > 0 || counts.csvReserved > 0 || counts.csvChecked > 0;
  const checkpointApplied = appliedAt !== null && capturedAt !== null && appliedAt === capturedAt;
  // A capture is durable queuing, not proof of target delivery.
  if (!workPending && !checkpointApplied) add(review, "CHECKPOINT_NOT_APPLIED");
  const state = blocked.length ? "BLOCKED" : review.length ? "REVIEW" : workPending || lock?.active ? "WORKING" : "HEALTHY";
  return {
    version: 1, checkedAt: new Date(now).toISOString(), state,
    alertRecommended: blocked.length > 0 || review.length > 0,
    reasonCodes: [...blocked, ...review], counts,
    deliveryComplete: state === "HEALTHY" && checkpointApplied && !lock?.active
  };
}
