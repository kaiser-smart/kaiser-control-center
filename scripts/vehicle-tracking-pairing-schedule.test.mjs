import assert from "node:assert/strict";
import worker from "../workers/vehicle-tracking-history-runner.js";

const originals = {
  fetch: globalThis.fetch,
  setTimeout: globalThis.setTimeout,
  log: console.log,
  error: console.error
};
const env = {
  APP_BASE_URL: "https://pairing-test.invalid",
  VEHICLE_TRACKING_HISTORY_SYNC_TOKEN: "synthetic-test-token"
};
const historyPath = "/api/vehicle-tracking/internal-history-sync";
const analyticsPath = "/api/vehicle-tracking/internal-history-analytics-sync";
const pairingPath = "/api/vehicle-tracking/internal-trip-job-pairing-sync";
const flush = () => new Promise((resolve) => originals.setTimeout(resolve, 0));

async function scheduledAt(value, options = {}) {
  const calls = [];
  const timers = [];
  const tasks = [];
  const errors = [];
  let releaseAnalytics;
  const analyticsResponse = new Promise((resolve) => { releaseAnalytics = resolve; });
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, env.APP_BASE_URL, "tests must never call production");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer synthetic-test-token");
    calls.push({ path: parsed.pathname, body: JSON.parse(init.body) });
    if (parsed.pathname === analyticsPath) return analyticsResponse;
    return Response.json({ status: "ok", runId: "synthetic-run" });
  };
  globalThis.setTimeout = (callback, delay) => {
    timers.push({ callback, delay });
    return timers.length;
  };
  console.log = () => {};
  console.error = (...args) => errors.push(args);
  await worker.scheduled(
    { scheduledTime: Date.parse(value) },
    options.missingToken ? { ...env, VEHICLE_TRACKING_HISTORY_SYNC_TOKEN: "" } : env,
    { waitUntil: (task) => tasks.push(task) }
  );
  return { calls, timers, tasks, errors, releaseAnalytics };
}

try {
  const due = await scheduledAt("2026-07-15T07:30:00.000Z");
  assert.deepEqual(due.calls.map((call) => call.path), [historyPath, analyticsPath]);
  assert.equal(due.timers.length, 0, "cooldown must start after analytics completes");
  due.releaseAnalytics(Response.json({ status: "ok", runId: "analytics-ok" }));
  await flush();
  assert.equal(due.timers.length, 1);
  assert.equal(due.timers[0].delay, 12_000, "pairing must use the configured cooldown after analytics");
  assert.equal(due.calls.filter((call) => call.path === pairingPath).length, 0);
  due.timers[0].callback();
  await Promise.all(due.tasks);
  const pairing = due.calls.filter((call) => call.path === pairingPath);
  assert.equal(pairing.length, 1);
  assert.deepEqual(pairing[0].body, {
    scheduledAt: "2026-07-15T07:30:00.000Z",
    days: 7,
    triggeredBy: "cloudflare-cron"
  });
  assert.equal(due.errors.length, 0);

  const analyticsOnly = await scheduledAt("2026-07-15T07:35:00.000Z");
  analyticsOnly.releaseAnalytics(Response.json({ status: "ok" }));
  await Promise.all(analyticsOnly.tasks);
  assert.deepEqual(analyticsOnly.calls.map((call) => call.path), [historyPath, analyticsPath]);
  assert.equal(analyticsOnly.timers.length, 0);

  const failed = await scheduledAt("2026-07-15T07:45:00.000Z");
  failed.releaseAnalytics(Response.json({ error: "synthetic D1 overload" }, { status: 503 }));
  await Promise.all(failed.tasks);
  assert.equal(failed.calls.some((call) => call.path === pairingPath), false);
  assert.equal(failed.timers.length, 0, "failed analytics must not start pairing or a retry loop");
  assert.equal(failed.errors.length, 1);

  const historyOnly = await scheduledAt("2026-07-15T07:31:00.000Z");
  await Promise.all(historyOnly.tasks);
  assert.deepEqual(historyOnly.calls.map((call) => call.path), [historyPath]);
  assert.equal(historyOnly.timers.length, 0);

  const missing = await scheduledAt("2026-07-15T08:00:00.000Z", { missingToken: true });
  assert.equal(missing.calls.length, 0);
  assert.equal(missing.tasks.length, 0);
  assert.equal(missing.errors.length, 1);

  const status = await (await worker.fetch()).json();
  assert.equal(status.tripJobPairingIntervalMinutes, 15);
  assert.equal(status.tripJobPairingCooldownSeconds, 12);
  assert.equal(status.dashboardActivationAllowed, false);
} finally {
  globalThis.fetch = originals.fetch;
  globalThis.setTimeout = originals.setTimeout;
  console.log = originals.log;
  console.error = originals.error;
}

console.log("vehicle tracking pairing schedule tests: ok");
