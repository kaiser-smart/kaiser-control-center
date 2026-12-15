import assert from "node:assert/strict";
import test from "node:test";
import { createEmployeeEventsState } from "../src/data/employeeEvents.js";
import { createEmployeeEvents, renderEmployeeEvents } from "../src/components/EmployeeEvents.js";

const USER = { id: "viewer-1", role: "management", active: true, companyId: "company-1", accessScopeVersion: "scope-1" };
const CATEGORIES = ["namedays", "vacations", "anniversaries"];
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };

function item(id, overrides = {}) {
  return { id: `event:${id}`, employeeId: String(id), displayName: `Zaměstnanec ${id}`, ...overrides };
}

function category(overrides = {}) {
  return { status: "ready", scope: "company", complete: true, dataComplete: true, hasMore: false, count: 0, items: [], ...overrides };
}

function payload(overrides = {}) {
  return {
    date: "2026-12-15", timeZone: "Europe/Prague", generatedAt: "2026-12-15T10:00:00Z",
    nextRolloverAt: "2026-12-15T23:00:00Z", accessScopeVersion: "scope-1", refreshAfterSeconds: 300,
    hasMore: false, nextCursor: null,
    ...overrides,
    categories: Object.fromEntries(CATEGORIES.map(kind => [kind, category(overrides.categories?.[kind])]))
  };
}

function environment(overrides = {}) {
  const win = new EventTarget();
  const doc = new EventTarget();
  win.navigator = { onLine: true };
  doc.hidden = false;
  doc.visibilityState = "visible";
  doc.activeElement = null;
  let now = 0;
  let sequence = 0;
  const timers = new Map();
  const requests = [];
  const changes = [];
  const options = {
    win, doc, monotonicNow: () => now, random: () => 0,
    setTimer(callback, delay) { const id = ++sequence; timers.set(id, { at: now + delay, callback }); return id; },
    clearTimer(id) { timers.delete(id); },
    request: async (url, options) => { requests.push({ url, options }); return payload(); },
    onChange: () => changes.push(now),
    ...overrides
  };
  const create = () => createEmployeeEventsState(options);
  async function advance(milliseconds) {
    const until = now + milliseconds;
    let runs = 0;
    while (true) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > until) break;
      assert.ok(++runs < 1000, "timers must not create a request loop");
      now = next[1].at;
      timers.delete(next[0]);
      next[1].callback();
      await flush();
    }
    now = until;
    await flush();
  }
  return { win, doc, options, create, requests, changes, timers, advance, now: () => now };
}

test("entry permission is checked before any API request", async () => {
  const env = environment();
  const state = env.create();
  await state.ensure(null);
  await state.ensure({ ...USER, active: false });
  await state.ensure({ ...USER, role: "pracovnik", deniedModules: ["absence"] });
  assert.equal(env.requests.length, 0);
  assert.equal(state.snapshot(USER), null);
  state.dispose();
});

test("one deduplicated no-store request exposes only the narrow event DTO", async () => {
  const response = deferred();
  const calls = [];
  const env = environment({ request: (url, options) => { calls.push({ url, options }); return response.promise; } });
  const state = env.create();
  const first = state.ensure(USER);
  const second = state.ensure(USER);
  assert.equal(first, second);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/home/employee-events");
  assert.equal(calls[0].options.cache, "no-store");
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  response.resolve(payload({ categories: { namedays: { items: [item("a", { salary: 80000, employmentStart: "2001-01-01" })] } } }));
  await first;
  assert.deepEqual(state.snapshot(USER).data.categories.namedays.items, [item("a")]);
  await state.ensure(USER);
  assert.equal(calls.length, 1);
  state.dispose();
  assert.equal(env.timers.size, 0);
});

test("logout aborts a pending request and ignores its late success", async () => {
  const response = deferred();
  let signal;
  const env = environment({ request: (_, options) => { signal = options.signal; return response.promise; } });
  const state = env.create();
  const pending = state.ensure(USER);
  state.clear();
  assert.equal(signal.aborted, true);
  response.resolve(payload({ categories: { namedays: { items: [item("secret")] } } }));
  await pending;
  assert.equal(state.snapshot(USER), null);
  assert.equal(env.changes.length, 0);
  state.dispose();
});

test("a changed identity, manager, company or permission scope cannot reuse a response", async () => {
  for (const change of [{ id: "viewer-2" }, { managerId: "manager-2" }, { companyIds: ["company-2"] }, { accessScopeVersion: "scope-2" }, { permissions: [{ moduleId: "absence", action: "view", allowed: true }] }]) {
    const responses = [deferred(), deferred()];
    let index = 0;
    const env = environment({ request: () => responses[index++].promise });
    const state = env.create();
    const first = state.ensure(USER);
    const nextUser = { ...USER, ...change };
    const second = state.ensure(nextUser);
    responses[0].resolve(payload({ categories: { namedays: { items: [item("old-person")] } } }));
    await first;
    assert.equal(state.snapshot(USER), null);
    assert.equal(state.snapshot(nextUser).data, null);
    responses[1].resolve(payload({ accessScopeVersion: nextUser.accessScopeVersion, categories: { namedays: { items: [item("new-person")] } } }));
    await second;
    assert.equal(state.snapshot(nextUser).data.categories.namedays.items[0].employeeId, "new-person");
    state.dispose();
  }
});

test("offline clears names immediately; online waits for the existing session guard", async () => {
  const verification = deferred();
  let checks = 0;
  const env = environment({ verifySession: () => { checks += 1; return verification.promise; } });
  const state = env.create();
  await state.ensure(USER);
  env.win.navigator.onLine = false;
  env.win.dispatchEvent(new Event("offline"));
  assert.equal(state.snapshot(USER).data, null);
  assert.equal(state.snapshot(USER).error, "offline");
  await env.advance(900_000);
  assert.equal(env.requests.length, 1);
  env.win.navigator.onLine = true;
  env.win.dispatchEvent(new Event("online"));
  await flush();
  assert.equal(checks, 1);
  assert.equal(env.requests.length, 1);
  assert.equal(state.snapshot(USER).error, "checking");
  verification.resolve();
  await flush();
  assert.equal(env.requests.length, 2);
  state.dispose();
});

test("hidden tabs stop polling and resume only when the guard permits rendering", async () => {
  let guardAllows = true;
  const env = environment({ canRefresh: () => guardAllows });
  const state = env.create();
  await state.ensure(USER);
  env.doc.hidden = true;
  env.doc.visibilityState = "hidden";
  env.doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(state.snapshot(USER).data, null);
  await env.advance(900_000);
  assert.equal(env.requests.length, 1);
  guardAllows = false;
  env.doc.hidden = false;
  env.doc.visibilityState = "visible";
  env.doc.dispatchEvent(new Event("visibilitychange"));
  await flush();
  assert.equal(env.requests.length, 1);
  guardAllows = true;
  await state.ensure(USER);
  assert.equal(env.requests.length, 2);
  state.suspend();
  await env.advance(900_000);
  assert.equal(env.requests.length, 2);
  state.dispose();
});

test("visible refresh is bounded to five minutes and a route suspension cancels it", async () => {
  const env = environment();
  const state = env.create();
  await state.ensure(USER);
  await env.advance(299_999);
  assert.equal(env.requests.length, 1);
  await env.advance(1);
  assert.equal(env.requests.length, 2);
  state.suspend();
  await env.advance(600_000);
  assert.equal(env.requests.length, 2);
  assert.equal(state.snapshot(USER), null);
  state.dispose();
});

test("Prague midnight drops the prior day before a new response, including DST dates", async () => {
  for (const [date, generatedAt, nextRolloverAt] of [
    ["2026-03-29", "2026-03-29T21:59:55Z", "2026-03-29T22:00:00Z"],
    ["2026-10-25", "2026-10-25T22:59:55Z", "2026-10-25T23:00:00Z"]
  ]) {
    const nextDay = deferred();
    let count = 0;
    const env = environment({ request: () => ++count === 1
      ? Promise.resolve(payload({ date, generatedAt, nextRolloverAt, categories: { namedays: { items: [item("yesterday")] } } }))
      : nextDay.promise });
    const state = env.create();
    await state.ensure(USER);
    assert.equal(state.snapshot(USER).data.date, date);
    await env.advance(4999);
    assert.equal(count, 1);
    await env.advance(1);
    assert.equal(count, 2);
    assert.equal(state.snapshot(USER).data, null);
    assert.equal(state.snapshot(USER).loading, true);
    state.dispose();
    nextDay.resolve(payload());
    await flush();
    assert.equal(state.snapshot(USER), null);
  }
});

test("a scope version different from /api/me is never rendered and triggers one guard check", async () => {
  let checks = 0;
  let requests = 0;
  const env = environment({ request: async () => { requests += 1; return payload({ accessScopeVersion: "changed", categories: { namedays: { items: [item("secret")] } } }); }, verifySession: async () => { checks += 1; } });
  const state = env.create();
  await state.ensure(USER);
  await flush();
  assert.equal(state.snapshot(USER).data, null);
  assert.equal(state.snapshot(USER).error, "session");
  assert.equal(checks, 1);
  await state.ensure(USER);
  await env.advance(600_000);
  assert.equal(requests, 1);
  state.dispose();
});

test("paging all categories accumulates verified items, deduplicates and finishes clean data", async () => {
  const cursor = "opaque+/=cursor";
  const pages = [
    payload({ hasMore: true, nextCursor: cursor, categories: Object.fromEntries(CATEGORIES.map(kind => [kind, {
      status: "partial", complete: false, dataComplete: true, hasMore: true, nextCursor: cursor,
      items: kind === "namedays" ? [item("first")] : []
    }])) }),
    payload({ categories: { namedays: { items: [item("first"), item("second")] } } })
  ];
  const paths = [];
  const env = environment({ request: async path => { paths.push(path); return pages.shift(); } });
  const state = env.create();
  await state.ensure(USER);
  const first = state.snapshot(USER);
  const html = renderEmployeeEvents(first, USER);
  assert.match(html, /Načíst další část/);
  assert.doesNotMatch(html, /Dnes v tomto přehledu nikdo nemá schválenou dovolenou/);
  assert.doesNotMatch(html, /Některá výročí nelze určit/);
  assert.equal(first.data.categories.anniversaries.dataComplete, true);
  await state.loadMore();
  assert.equal(paths[1], `/api/home/employee-events?cursor=${encodeURIComponent(cursor)}`);
  const final = state.snapshot(USER).data;
  assert.equal(final.categories.namedays.items.length, 2);
  assert.equal(final.categories.namedays.count, 2);
  assert.equal(final.categories.namedays.status, "ready");
  assert.equal(final.categories.vacations.complete, true);
  assert.equal(final.hasMore, false);
  assert.match(renderEmployeeEvents(state.snapshot(USER), USER), /Dnes v tomto přehledu nikdo nemá schválenou dovolenou/);
  state.dispose();
});

test("an earlier data-quality gap remains partial after the final page; errors stay independent", async () => {
  const pages = [payload({ hasMore: true, nextCursor: "p2", categories: {
    namedays: { status: "partial", complete: false, dataComplete: false, hasMore: true, items: [item("a")] },
    vacations: { status: "unavailable", complete: false, dataComplete: false, hasMore: true, count: null },
    anniversaries: { status: "partial", complete: false, dataComplete: true, hasMore: true }
  } }), payload({ categories: { namedays: { items: [item("b")] }, vacations: { items: [item("c", { halfDay: false })] } } })];
  const env = environment({ request: async () => pages.shift() });
  const state = env.create();
  await state.ensure(USER);
  await state.loadMore();
  const data = state.snapshot(USER).data;
  assert.equal(data.categories.namedays.count, 2);
  assert.equal(data.categories.namedays.dataComplete, false);
  assert.equal(data.categories.namedays.complete, false);
  assert.equal(data.categories.namedays.status, "partial");
  assert.equal(data.categories.vacations.status, "unavailable");
  assert.equal(data.categories.vacations.count, null);
  assert.deepEqual(data.categories.vacations.items, []);
  assert.equal(data.categories.anniversaries.status, "ready");
  state.dispose();
});

test("loading another page does not postpone the five-minute refresh of earlier data", async () => {
  const paths = [];
  const env = environment({ request: async path => {
    paths.push(path);
    return payload({ hasMore: true, nextCursor: "p2", categories: {
      namedays: { status: "partial", complete: false, dataComplete: true, hasMore: true, items: [item("a")] }
    } });
  } });
  const state = env.create();
  await state.ensure(USER);
  await env.advance(240_000);
  await state.loadMore();
  assert.equal(paths.length, 2);
  await env.advance(60_000);
  assert.deepEqual(paths, ["/api/home/employee-events", "/api/home/employee-events?cursor=p2", "/api/home/employee-events"]);
  state.dispose();
});

test("a failed next page keeps only the already verified subset and permits a retry", async () => {
  let calls = 0;
  const env = environment({ request: async () => {
    if (++calls === 2) throw Object.assign(new Error("internal failure must not be displayed"), { status: 503 });
    return payload({ hasMore: true, nextCursor: "p2", categories: { namedays: { status: "partial", complete: false, hasMore: true, items: [item("verified")] } } });
  } });
  const state = env.create();
  await state.ensure(USER);
  await state.loadMore();
  const view = state.snapshot(USER);
  assert.equal(view.data.categories.namedays.count, 1);
  assert.equal(view.data.hasMore, true);
  assert.match(view.pageError, /Zkuste to znovu/);
  assert.doesNotMatch(renderEmployeeEvents(view, USER), /internal failure/);
  await state.loadMore();
  assert.equal(calls, 3);
  state.dispose();
});

test("a cursor for another day restarts the traversal without merging old people", async () => {
  const today = payload({ hasMore: true, nextCursor: "old-cursor", categories: { namedays: { status: "partial", complete: false, hasMore: true, items: [item("old")] } } });
  const tomorrow = payload({ date: "2026-12-16", generatedAt: "2026-12-16T00:00:00Z", nextRolloverAt: "2026-12-16T23:00:00Z", categories: { namedays: { items: [item("new")] } } });
  const pages = [today, tomorrow, tomorrow];
  const paths = [];
  const env = environment({ request: async url => { paths.push(url); return pages.shift(); } });
  const state = env.create();
  await state.ensure(USER);
  await state.loadMore();
  await flush();
  assert.deepEqual(paths, ["/api/home/employee-events", "/api/home/employee-events?cursor=old-cursor", "/api/home/employee-events"]);
  assert.equal(state.snapshot(USER).data.date, "2026-12-16");
  assert.deepEqual(state.snapshot(USER).data.categories.namedays.items.map(value => value.employeeId), ["new"]);
  state.dispose();
});

test("rendering distinguishes partial, unavailable and forbidden without unsafe names or links", async () => {
  const env = environment({ request: async () => payload({ categories: {
    namedays: { status: "forbidden", count: 123, items: [item("forbidden-person")] },
    vacations: { scope: "directReportsAndSelf", status: "partial", complete: false, dataComplete: false, items: [item("a", { displayName: '<img src=x onerror="steal()">', halfDay: null })] },
    anniversaries: { scope: "self", items: [item("viewer-1", { years: 10 })] }
  } }) });
  const state = env.create();
  await state.ensure(USER);
  const html = renderEmployeeEvents(state.snapshot(USER), USER);
  assert.match(html, /Dnes v mém týmu/);
  assert.match(html, /Moje výročí/);
  assert.match(html, /10 let ve firmě/);
  assert.match(html, /část dne není upřesněna/);
  assert.match(html, /&lt;img src=x onerror=&quot;steal\(\)&quot;&gt;/);
  assert.doesNotMatch(html, /<img|href=|forbidden-person|Dnešní svátky|>123</);
  const inaccessible = payload({ categories: {
    namedays: { status: "partial", complete: false, dataComplete: false },
    vacations: { status: "unavailable", count: null },
    anniversaries: { status: "forbidden" }
  } });
  const manual = { ...state.snapshot(USER), data: inaccessible };
  const missing = renderEmployeeEvents(manual, USER);
  assert.match(missing, /Úplný přehled dnes nelze určit/);
  assert.match(missing, /Údaje se nepodařilo načíst/);
  assert.doesNotMatch(missing, />0<|nikdo nemá|Moje výročí|Pracovní výročí/);
  state.dispose();
});

test("invalid milestones and team-wide employment lengths are not displayed", async () => {
  for (const source of [
    { items: [item("a", { years: 6 })] },
    { scope: "directReportsAndSelf", items: [item("coworker", { years: 10 })] }
  ]) {
    const env = environment({ request: async () => payload({ categories: { anniversaries: source } }) });
    const state = env.create();
    await state.ensure(USER);
    const html = renderEmployeeEvents(state.snapshot(USER), USER);
    assert.doesNotMatch(html, /6 let ve firmě|10 let ve firmě|Zaměstnanec coworker/);
    assert.equal(state.snapshot(USER).data.categories.anniversaries.complete, false);
    state.dispose();
  }
});

test("expansion, accessible control and keyboard focus survive a same-day refresh", async () => {
  const env = environment({ request: async () => payload({ categories: { namedays: { items: [1, 2, 3, 4].map(id => item(id)) } } }) });
  let html = "";
  let focused = 0;
  const root = new EventTarget();
  root.contains = value => Boolean(value?.inRoot);
  const currentButton = () => ({
    id: "employee-events-namedays-toggle", inRoot: true, disabled: false,
    dataset: { employeeEventsAction: "expand", employeeEventsKind: "namedays" },
    getAttribute: () => "false", closest: selector => selector === "[data-employee-events]" ? root : button,
    focus() { focused += 1; env.doc.activeElement = this; }
  });
  let button = currentButton();
  root.querySelector = selector => selector === "#employee-events-namedays-toggle" ? button : null;
  const widget = createEmployeeEvents({ ...env.options, onChange: () => {
    html = widget.markup(USER);
    button = currentButton();
  } });
  widget.bind(root);
  widget.bind(root);
  await widget.ensure(USER);
  html = widget.markup(USER);
  assert.match(html, /Zobrazit všechny \(4\)/);
  assert.doesNotMatch(html, /Zaměstnanec 4/);
  env.doc.activeElement = button;
  const click = new Event("click");
  Object.defineProperty(click, "target", { value: button });
  root.dispatchEvent(click);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /Zaměstnanec 4/);
  assert.equal(focused, 1);
  await widget.invalidate(USER);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /Zaměstnanec 4/);
  assert.ok(focused >= 2);
  widget.clear();
  assert.equal(widget.markup(USER), "");
  widget.dispose();
});

test("finishing pagination moves focus to refresh when the load-more button disappears", async () => {
  const pages = [payload({ hasMore: true, nextCursor: "p2", categories: {
    namedays: { status: "partial", complete: false, dataComplete: true, hasMore: true, items: [item("a")] }
  } }), payload({ categories: { namedays: { items: [item("b")] } } })];
  const env = environment({ request: async () => pages.shift() });
  const root = new EventTarget();
  root.contains = value => Boolean(value?.inRoot);
  let html = "";
  const button = (id, action) => ({
    id, inRoot: true, disabled: false, dataset: { employeeEventsAction: action },
    getAttribute: () => "false", closest(selector) { return selector === "[data-employee-events]" ? root : this; },
    focus() { env.doc.activeElement = this; }
  });
  const more = button("employee-events-more", "more");
  const refresh = button("employee-events-refresh", "refresh");
  root.querySelector = selector => selector === "#employee-events-refresh" ? refresh
    : selector === "#employee-events-more" && html.includes('id="employee-events-more"') ? more : null;
  const widget = createEmployeeEvents({ ...env.options, onChange: () => { html = widget.markup(USER); } });
  widget.bind(root);
  await widget.ensure(USER);
  env.doc.activeElement = more;
  const click = new Event("click");
  Object.defineProperty(click, "target", { value: more });
  root.dispatchEvent(click);
  await flush();
  assert.doesNotMatch(html, /id="employee-events-more"/);
  assert.equal(env.doc.activeElement.id, "employee-events-refresh");
  widget.dispose();
});
