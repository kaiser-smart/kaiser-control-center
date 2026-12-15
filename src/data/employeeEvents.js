import { hasPermission } from "../permissions.js";

export const EMPLOYEE_EVENT_KINDS = Object.freeze(["namedays", "vacations", "anniversaries"]);
const ENDPOINT = "/api/home/employee-events";
const REFRESH_MS = 300_000;
const SCOPES = new Set(["company", "directReportsAndSelf", "self"]);
const MILESTONES = new Set([5, 10, 15, 20]);

export function employeeEventsIdentity(user) {
  return JSON.stringify([user?.id, user?.role, user?.active, user?.status, user?.managerId,
    user?.department, user?.companyId, user?.companyIds, user?.accessScopeVersion,
    user?.permissions, user?.modules, user?.allowedModules, user?.deniedModules]);
}

function pragueDate(timestamp) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(timestamp));
  const value = kind => parts.find(part => part.type === kind)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function normalizedCategory(kind, source) {
  if (source?.status === "forbidden") return { status: "forbidden", items: [] };
  const scope = SCOPES.has(source?.scope) ? source.scope : "self";
  if (!source || !SCOPES.has(source.scope) || !["ready", "partial"].includes(source.status)) {
    return { status: "unavailable", scope, count: null, complete: false, dataComplete: false, hasMore: source?.hasMore === true, items: [] };
  }
  // A team scope must never reveal other employees' lengths of employment.
  if (kind === "anniversaries" && scope === "directReportsAndSelf") {
    return { status: "unavailable", scope: "self", count: null, complete: false, dataComplete: false, hasMore: source.hasMore === true, items: [] };
  }
  let invalid = !Array.isArray(source.items);
  const unique = new Map();
  for (const item of Array.isArray(source.items) ? source.items : []) {
    if (!item || typeof item.id !== "string" || !item.id || typeof item.employeeId !== "string"
      || !item.employeeId || typeof item.displayName !== "string" || !item.displayName.trim()
      || (kind === "anniversaries" && !MILESTONES.has(item.years))) {
      invalid = true;
      continue;
    }
    unique.set(item.id, {
      id: item.id, employeeId: item.employeeId, displayName: item.displayName.trim(),
      ...(kind === "anniversaries" ? { years: item.years } : {}),
      ...(kind === "vacations" ? { halfDay: typeof item.halfDay === "boolean" ? item.halfDay : null } : {})
    });
  }
  const items = [...unique.values()];
  const dataComplete = !invalid && (source.dataComplete === true
    || (source.dataComplete === undefined && source.status === "ready"));
  const complete = dataComplete && source.complete === true && source.hasMore !== true;
  return {
    status: complete ? "ready" : "partial", scope, count: items.length,
    complete, dataComplete, hasMore: source.hasMore === true, items
  };
}

function normalizePayload(payload, user, transitMs) {
  if (!payload || payload.timeZone !== "Europe/Prague"
    || !/^\d{4}-\d{2}-\d{2}$/.test(payload.date || "")) throw new Error("invalid_events_response");
  if (typeof payload.accessScopeVersion !== "string"
    || payload.accessScopeVersion !== String(user.accessScopeVersion ?? "")) {
    const error = new Error("changed_events_scope");
    error.code = "events_scope_changed";
    throw error;
  }
  const generated = Date.parse(payload.generatedAt);
  const rollover = Date.parse(payload.nextRolloverAt);
  if (!Number.isFinite(generated) || !Number.isFinite(rollover)
    || rollover <= generated || rollover - generated > 26 * 60 * 60_000
    || pragueDate(generated) !== payload.date || pragueDate(rollover - 1) !== payload.date
    || pragueDate(rollover) === payload.date) throw new Error("invalid_events_time");
  // The server's Prague day is authoritative even when the device clock is wrong.
  // Account conservatively for time spent in flight, including a midnight crossing.
  const remainingMs = rollover - generated - Math.max(0, transitMs);
  if (remainingMs <= 0) throw new Error("expired_events_response");
  const categories = Object.fromEntries(EMPLOYEE_EVENT_KINDS.map(kind => [kind,
    normalizedCategory(kind, payload.categories?.[kind])
  ]));
  const hasMore = payload.hasMore === true || Object.values(categories).some(category => category.hasMore);
  const cursor = payload.nextCursor || EMPLOYEE_EVENT_KINDS.map(kind => payload.categories?.[kind]?.nextCursor).find(Boolean);
  return {
    date: payload.date, timeZone: "Europe/Prague", generatedAt: payload.generatedAt,
    nextRolloverAt: payload.nextRolloverAt, accessScopeVersion: payload.accessScopeVersion,
    categories, hasMore, nextCursor: hasMore && typeof cursor === "string" ? cursor : null,
    refreshMs: Math.max(REFRESH_MS, Math.min(1_800_000, (Number(payload.refreshAfterSeconds) || 300) * 1000)),
    remainingMs
  };
}

function appendPage(previous, next) {
  if (previous.date !== next.date || previous.accessScopeVersion !== next.accessScopeVersion) return null;
  const categories = {};
  for (const kind of EMPLOYEE_EVENT_KINDS) {
    const before = previous.categories[kind];
    const after = next.categories[kind];
    if (before.status === "forbidden" || after.status === "forbidden") {
      categories[kind] = { status: "forbidden", items: [] };
      continue;
    }
    if (before.scope !== after.scope) return null;
    if (before.status === "unavailable" || after.status === "unavailable") {
      categories[kind] = { ...after, status: "unavailable", count: null, complete: false, items: [] };
      continue;
    }
    const items = [...new Map([...before.items, ...after.items].map(item => [item.id, item])).values()];
    const dataComplete = before.dataComplete && after.dataComplete;
    const complete = dataComplete && after.complete;
    categories[kind] = {
      ...after, items, count: items.length, status: complete ? "ready" : "partial",
      complete, dataComplete
    };
  }
  return { ...next, categories };
}

/** Session-bound, memory-only state. The existing session guard remains authoritative. */
export function createEmployeeEventsState({
  request, onChange = () => {}, canRefresh = () => true, verifySession = async () => {},
  win = globalThis.window, doc = globalThis.document,
  monotonicNow = () => globalThis.performance?.now() ?? Date.now(), random = Math.random,
  setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
  clearTimer = timer => globalThis.clearTimeout(timer)
}) {
  let user = null;
  let key = "";
  let active = false;
  let epoch = 0;
  let resumeEpoch = 0;
  let resuming = false;
  let blockedScope = false;
  let view = null;
  let pending = null;
  let refreshTimer = null;
  let rolloverTimer = null;

  const visible = () => doc?.hidden !== true && doc?.visibilityState !== "hidden";
  const online = () => win?.navigator?.onLine !== false;
  const permitted = candidate => Boolean(candidate?.id && hasPermission(candidate, "absence", "view"));
  const ready = () => active && permitted(user) && key === employeeEventsIdentity(user)
    && visible() && online() && !resuming && !blockedScope && canRefresh();

  function cancelTimers() {
    if (refreshTimer !== null) clearTimer(refreshTimer);
    if (rolloverTimer !== null) clearTimer(rolloverTimer);
    refreshTimer = rolloverTimer = null;
  }

  function forget(reason = "loading") {
    epoch += 1;
    pending?.controller.abort();
    pending = null;
    cancelTimers();
    view = key ? { data: null, loading: false, pageLoading: false, error: reason, pageError: "", attemptAt: null, expiresAt: null } : null;
  }

  function clear() {
    active = false;
    user = null;
    key = "";
    resuming = blockedScope = false;
    resumeEpoch += 1;
    forget();
  }

  function expire() {
    if (!active || !view?.data || monotonicNow() < view.expiresAt) return;
    forget("rollover");
    if (ready()) void load(false);
    onChange();
  }

  function schedule() {
    cancelTimers();
    if (!ready() || !view || pending) return;
    const current = monotonicNow();
    if (view.data) rolloverTimer = setTimer(expire, Math.max(0, view.expiresAt - current));
    const wait = Math.max(0, (view.attemptAt ?? current) + (view.data?.refreshMs || REFRESH_MS) + random() * 15_000 - current);
    refreshTimer = setTimer(() => {
      refreshTimer = null;
      if (!ready()) {
        forget(online() ? "paused" : "offline");
        onChange();
        return;
      }
      void load(false, true);
    }, wait);
  }

  async function recheckChangedScope() {
    blockedScope = true;
    forget("session");
    onChange();
    try { await verifySession(); } catch { /* The guard owns session errors and the sign-in flow. */ }
  }

  function load(append, notifyStart = false) {
    if (!ready()) return Promise.resolve();
    if (view?.data && monotonicNow() >= view.expiresAt) {
      forget("rollover");
      append = false;
    }
    if (pending) return pending.promise;
    if (append && (!view?.data?.hasMore || !view.data.nextCursor)) return Promise.resolve();
    const controller = new AbortController();
    const ticket = epoch;
    const requestKey = key;
    const started = monotonicNow();
    const previous = view?.data;
    const operation = { controller, promise: null };
    pending = operation;
    view ||= { data: null, error: "", pageError: "", expiresAt: null };
    view.loading = !append;
    view.pageLoading = append;
    view.pageError = "";
    view.error = "";
    // Paging must not postpone the five-minute refresh of earlier pages.
    if (!append) view.attemptAt = started;
    if (refreshTimer !== null) clearTimer(refreshTimer);
    refreshTimer = null;
    const path = append ? `${ENDPOINT}?cursor=${encodeURIComponent(previous.nextCursor)}` : ENDPOINT;
    const isCurrent = () => ticket === epoch && pending === operation && key === requestKey
      && key === employeeEventsIdentity(user);
    operation.promise = (async () => {
      try {
        const payload = await request(path, { signal: controller.signal, cache: "no-store" });
        if (!isCurrent()) return;
        if (!ready()) {
          forget(online() ? "paused" : "offline");
          onChange();
          return;
        }
        const next = normalizePayload(payload, user, monotonicNow() - started);
        const merged = append ? appendPage(previous, next) : next;
        if (!merged) {
          // A cursor can outlive the day. Start a new traversal, never join days/scopes.
          if (previous.accessScopeVersion !== next.accessScopeVersion
            || EMPLOYEE_EVENT_KINDS.some(kind => previous.categories[kind].scope !== next.categories[kind].scope)) {
            void recheckChangedScope();
          } else {
            forget("rollover");
            void load(false);
            onChange();
          }
          return;
        }
        view.data = merged;
        view.expiresAt = monotonicNow() + next.remainingMs;
      } catch (error) {
        if (!isCurrent() || controller.signal.aborted || error?.name === "AbortError") return;
        if (error?.code === "events_scope_changed") {
          void recheckChangedScope();
          return;
        }
        if (error?.status === 401 || error?.code === "session_changed") {
          clear();
          onChange();
          return;
        }
        if (!ready()) {
          forget(online() ? "paused" : "offline");
          onChange();
          return;
        }
        if (append && ![403, 409].includes(error?.status)) {
          view.pageError = "Další část přehledu se nepodařilo načíst. Zkuste to znovu.";
        } else if (error?.status === 409) {
          forget("rollover");
          void load(false);
          onChange();
          return;
        } else {
          view.data = null;
          view.expiresAt = null;
          view.error = error?.status === 403 ? "forbidden" : "unavailable";
        }
      } finally {
        if (isCurrent()) {
          pending = null;
          view.loading = view.pageLoading = false;
          schedule();
          onChange();
        }
      }
    })();
    if (notifyStart) onChange();
    return operation.promise;
  }

  function ensure(candidate, { force = false, notify = false } = {}) {
    if (!permitted(candidate)) {
      clear();
      return Promise.resolve();
    }
    const nextKey = employeeEventsIdentity(candidate);
    if (nextKey !== key) {
      clear();
      key = nextKey;
      user = candidate;
      view = { data: null, loading: false, pageLoading: false, error: "loading", pageError: "", attemptAt: null, expiresAt: null };
    } else user = candidate;
    active = true;
    if (!ready()) {
      if (view?.data || pending) forget(online() ? "paused" : "offline");
      return Promise.resolve();
    }
    if (view.data && monotonicNow() >= view.expiresAt) forget("rollover");
    if (pending) return pending.promise;
    if (!force && view.attemptAt !== null && monotonicNow() - view.attemptAt < (view.data?.refreshMs || REFRESH_MS)) return Promise.resolve();
    return load(false, notify);
  }

  function snapshot(candidate) {
    if (!active || !permitted(candidate) || employeeEventsIdentity(candidate) !== key) return null;
    if ((!ready() || (view?.data && monotonicNow() >= view.expiresAt)) && view?.data) {
      forget(!online() ? "offline" : "paused");
    }
    return view ? { ...view, identity: key } : null;
  }

  async function resume() {
    if (!active || !visible() || !online()) return;
    const ticket = ++resumeEpoch;
    resuming = true;
    forget("checking");
    onChange();
    try { await verifySession(); } catch { /* The guard determines whether refreshing is safe. */ }
    if (ticket !== resumeEpoch || !active) return;
    resuming = false;
    if (ready()) await ensure(user, { force: true, notify: true });
    else {
      if (view) view.error = "paused";
      onChange();
    }
  }

  function pause(reason) {
    if (!active) return;
    resumeEpoch += 1;
    resuming = false;
    forget(reason);
    onChange();
  }

  const onVisibility = () => visible() ? void resume() : pause("paused");
  const onOffline = () => pause("offline");
  const onOnline = () => void resume();
  const onPageHide = () => pause("paused");
  const onPageShow = event => { if (event.persisted) void resume(); };
  doc?.addEventListener("visibilitychange", onVisibility);
  win?.addEventListener("offline", onOffline);
  win?.addEventListener("online", onOnline);
  win?.addEventListener("pagehide", onPageHide);
  win?.addEventListener("pageshow", onPageShow);

  function invalidate(candidate = user) {
    if (!active) return Promise.resolve();
    forget("loading");
    return ensure(candidate, { force: true, notify: true });
  }

  function dispose() {
    clear();
    doc?.removeEventListener("visibilitychange", onVisibility);
    win?.removeEventListener("offline", onOffline);
    win?.removeEventListener("online", onOnline);
    win?.removeEventListener("pagehide", onPageHide);
    win?.removeEventListener("pageshow", onPageShow);
  }

  return {
    ensure, snapshot, clear, suspend: clear, invalidate, dispose,
    refresh: () => user ? ensure(user, { force: true, notify: true }) : Promise.resolve(),
    loadMore: () => load(true, true)
  };
}
