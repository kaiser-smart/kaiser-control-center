import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  createDataBoxDigestResendController, dataBoxDigestResendCanSend, dataBoxDigestResendMarkup,
  openDataBoxDigestResend, syncDataBoxDigestResend
} from "../src/components/DataBoxDigestResend.js";
import {
  createDataBoxDigestResendPageApi, mountDataBoxDigestResendPage
} from "../src/components/DataBoxDigestResendPage.js";

const ENDPOINT = "/api/data-box-plus/daily-digest-resend";
const REQUEST_ID = "d2e7fb17-22a3-4adf-9946-91a5a6834cd8";
const SOURCE_ID = "ds-digest-2026-12-02";
function review(overrides = {}) {
  return {
    ready: true, code: null, message: "Přehled je připravený ke kontrole.",
    source: { id: SOURCE_ID, runDate: "2026-12-02", periodLabel: "1. 12. 2026", subject: "Datové schránky · 1. 12. 2026", originalMessageCount: 2 },
    sender: { email: "sender@example.invalid", name: "Odesílatel přehledu", replyTo: "sender@example.invalid" },
    recipients: Array.from({ length: 5 }, (_, i) => `recipient-${i + 1}@example.invalid`),
    review: { messageCount: 2, mailboxCount: 3, warnings: [] }, request: null, ...overrides
  };
}
function request(status, overrides = {}) {
  return { requestId: REQUEST_ID, runId: `manual-${REQUEST_ID}`, sourceRunId: SOURCE_ID, status,
    providerAccepted: status === "accepted", deliveryConfirmed: false, canRetry: false, ...overrides };
}
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

test("opening and refreshing review never sends email; all five server recipients and original period are visible", async () => {
  const calls = [];
  const controller = createDataBoxDigestResendController({ apiJson: async (path, options) => {
    calls.push({ path, ...options }); return review();
  } });
  await controller.submit();
  assert.equal(calls.length, 0, "Unreviewed content cannot be submitted");
  await controller.open(); await controller.refresh();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.method === "GET" && call.path === ENDPOINT && call.cache === "no-store"));
  const state = controller.getState();
  assert.equal(dataBoxDigestResendCanSend(state), true);
  const html = dataBoxDigestResendMarkup(state);
  for (const address of state.recipients) assert.ok(html.includes(address));
  assert.ok(html.includes("1. 12. 2026") && html.includes("sender@example.invalid"));
  assert.ok(html.includes("Odeslat znovu"));
  controller.dispose();
});

test("explicit confirmation sends only source, one stable request ID and confirmed; double click cannot duplicate POST", async () => {
  const gate = deferred(); const calls = []; let idCount = 0;
  const controller = createDataBoxDigestResendController({ createRequestId: () => { idCount++; return REQUEST_ID; }, apiJson: async (path, options) => {
    calls.push({ path, ...options }); return options.method === "POST" ? gate.promise : review();
  } });
  await controller.open();
  const first = controller.submit();
  await controller.submit();
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  assert.equal(idCount, 1);
  assert.deepEqual(JSON.parse(calls.at(-1).body), { sourceRunId: SOURCE_ID, requestId: REQUEST_ID, confirmed: true });
  gate.resolve({ request: request("accepted") }); await first;
  await controller.submit();
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  const html = dataBoxDigestResendMarkup(controller.getState());
  assert.match(html, /Poskytovatel e-mail přijal/);
  assert.match(html, /Doručení do schránek zatím není potvrzené/);
  controller.dispose();
});

test("an uncertain response keeps the original UUID and offers status GET, never an automatic POST retry", async () => {
  const calls = [];
  const controller = createDataBoxDigestResendController({ createRequestId: () => REQUEST_ID, apiJson: async (path, options) => {
    calls.push({ path, ...options });
    if (options.method === "POST") throw new Error("connection lost after submit");
    if (path.includes("requestId=")) return review({ ready: false, review: null, request: request("accepted") });
    return review();
  } });
  await controller.open(); await controller.submit();
  assert.equal(controller.getState().requestId, REQUEST_ID);
  assert.equal(controller.getState().uncertain, true);
  assert.equal(dataBoxDigestResendCanSend(controller.getState()), false);
  await controller.submit(); await controller.refresh();
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  assert.equal(calls.at(-1).path, `${ENDPOINT}?requestId=${REQUEST_ID}`);
  assert.equal(controller.getState().request.requestId, REQUEST_ID);
  assert.equal(controller.getState().review.messageCount, 2, "Lean status must retain the previously reviewed content");
  assert.equal(dataBoxDigestResendCanSend(controller.getState()), false);
  controller.dispose();
});

test("reopening after a page reload adopts server identity and blocks accepted, sending and unknown attempts", async () => {
  for (const status of ["accepted", "sending", "unknown"]) {
    const calls = [];
    const controller = createDataBoxDigestResendController({ createRequestId: () => { throw new Error("Must reuse server identity"); }, apiJson: async (path, options) => {
      calls.push({ path, ...options }); return review({ ready: false, request: request(status) });
    } });
    await controller.open(); await controller.submit();
    assert.equal(controller.getState().requestId, REQUEST_ID);
    assert.equal(calls.length, 1);
    assert.equal(dataBoxDigestResendCanSend(controller.getState()), false);
    controller.dispose();
  }
});

test("a verified pre-send retry requires another explicit confirmation and preserves the server UUID", async () => {
  const calls = []; const failed = request("failed", { canRetry: true });
  const controller = createDataBoxDigestResendController({ createRequestId: () => { throw new Error("Must preserve original UUID"); }, apiJson: async (path, options) => {
    calls.push({ path, ...options });
    return options.method === "POST" ? { request: request("accepted") } : review({ request: failed });
  } });
  await controller.open();
  assert.equal(calls.length, 1);
  assert.equal(dataBoxDigestResendCanSend(controller.getState()), true);
  await controller.submit();
  assert.equal(JSON.parse(calls.at(-1).body).requestId, REQUEST_ID);
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  controller.dispose();
});

test("incomplete review, duplicate recipients and terminal states fail closed", async () => {
  const invalid = [
    { ready: false }, { source: null }, { sender: { email: "not-an-address" } },
    { recipients: review().recipients.slice(0, 4) }, { recipients: Array(5).fill("same@example.invalid") },
    { review: null }, { request: request("unknown", { canRetry: true }) },
    { request: request("sending", { canRetry: true }) }, { request: request("accepted", { canRetry: true }) }
  ];
  for (const overrides of invalid) {
    let posts = 0;
    const controller = createDataBoxDigestResendController({ apiJson: async (_path, options) => { if (options.method === "POST") posts++; return review(overrides); } });
    await controller.open(); await controller.submit();
    assert.equal(posts, 0); assert.equal(dataBoxDigestResendCanSend(controller.getState()), false);
    controller.dispose();
  }
});

test("review renders untrusted labels as text and exposes no implementation identifiers", async () => {
  const controller = createDataBoxDigestResendController({ apiJson: async () => review({
    source: { ...review().source, subject: '<img src=x onerror="alert(1)">' },
    sender: { ...review().sender, name: "<script>bad</script>" },
    review: { messageCount: 2, mailboxCount: 3, warnings: ["<iframe>not markup</iframe>"] },
    request: request("accepted"), ready: false
  }) });
  await controller.open();
  const html = dataBoxDigestResendMarkup(controller.getState());
  assert.doesNotMatch(html, /<img|<script|<iframe/);
  assert.ok(html.includes("&lt;img") && html.includes("&lt;script&gt;") && html.includes("&lt;iframe&gt;"));
  assert.ok(!html.includes(REQUEST_ID) && !html.includes(SOURCE_ID));
  controller.dispose();
});

test("the standalone dialog preserves another DS form and focus, and clears state when the user changes", async () => {
  const previousDocument = globalThis.document;
  let modal;
  const editor = { isConnected: true, value: "Rozepsaná odpověď", closest: () => null, focus() { fakeDocument.activeElement = this; } };
  const app = { inert: false, get innerHTML() { return "existing DS form"; }, set innerHTML(_value) { throw new Error("The existing DS page must never be replaced"); } };
  const fakeDocument = {
    activeElement: editor,
    querySelector(selector) { assert.equal(selector, "#app"); return app; },
    createElement() {
      const dialog = { closest: () => null, getAttribute: () => "dialog", focus() { fakeDocument.activeElement = this; } };
      modal = { isConnected: false, events: {}, innerHTML: "", setAttribute() {},
        addEventListener(name, callback) { this.events[name] = callback; },
        querySelector() { return dialog; }, querySelectorAll() { return []; },
        remove() { this.isConnected = false; } };
      return modal;
    },
    body: { append(element) { element.isConnected = true; } }
  };
  globalThis.document = fakeDocument;
  try {
    await openDataBoxDigestResend({ ownerId: "fixture-admin", apiJson: async () => review() });
    assert.equal(editor.value, "Rozepsaná odpověď"); assert.equal(app.inert, true);
    modal.events.click({ stopPropagation() {}, target: { closest: (selector) => selector === "[data-digest-resend-close]" } });
    assert.equal(editor.value, "Rozepsaná odpověď"); assert.equal(app.inert, false);
    assert.equal(fakeDocument.activeElement, editor); assert.equal(modal.isConnected, false);
    let anotherUserReads = 0;
    await openDataBoxDigestResend({ ownerId: "another-fixture-admin", apiJson: async (_path, options) => {
      assert.equal(options.method, "GET"); anotherUserReads++;
      return review({ recipients: Array.from({ length: 5 }, (_, i) => `other-${i}@example.invalid`) });
    } });
    assert.equal(anotherUserReads, 1, "A changed owner must use a new controller and its current authenticated API");
    assert.ok(modal.innerHTML.includes("other-0@example.invalid"));
    assert.ok(!modal.innerHTML.includes("recipient-1@example.invalid"));
    syncDataBoxDigestResend({ ownerId: null, active: false });
    assert.equal(modal.isConnected, false, "Logout closes the previous owner's review");
    assert.equal(app.inert, false); assert.equal(editor.value, "Rozepsaná odpověď");
  } finally {
    syncDataBoxDigestResend({ ownerId: null, active: false }); globalThis.document = previousDocument;
  }
});

test("the standalone API uses same-origin cookies and preserves server attempt results through the real controller", async () => {
  const calls = [];
  const apiJson = createDataBoxDigestResendPageApi({ fetcher: async (path, options) => {
    calls.push({ path, ...options });
    return new Response(JSON.stringify(options.method === "POST"
      ? { request: request("failed", { canRetry: true }), error: "Pokus skončil před odesláním." }
      : review()), { status: options.method === "POST" ? 503 : 200 });
  } });
  const controller = createDataBoxDigestResendController({ apiJson, createRequestId: () => REQUEST_ID });
  await controller.open();
  assert.equal(calls.length, 1);
  await controller.submit();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "POST");
  assert.deepEqual(JSON.parse(calls[1].body), { sourceRunId: SOURCE_ID, requestId: REQUEST_ID, confirmed: true });
  for (const call of calls) {
    assert.equal(call.credentials, "include"); assert.equal(call.mode, "same-origin");
    assert.equal(call.redirect, "error"); assert.equal(call.cache, "no-store");
    assert.equal(call.headers["Content-Type"], "application/json");
    assert.ok(call.signal instanceof AbortSignal);
  }
  assert.equal(controller.getState().request.requestId, REQUEST_ID);
  assert.equal(controller.getState().request.canRetry, true);
  assert.equal(controller.getState().uncertain, false, "A known server result must not become an unknown response");
  controller.dispose();
});

test("the standalone API blocks other targets and methods, reports access loss and does not retry transport errors", async () => {
  let calls = 0; const denied = [];
  const apiJson = createDataBoxDigestResendPageApi({ onAccessDenied: (status) => denied.push(status), fetcher: async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ error: "Nepřihlášeno." }), { status: 401 });
    throw new TypeError("Redirect or network failure");
  } });
  for (const [path, options] of [["https://other.invalid/api/me", {}], ["/api/me", { method: "POST", body: "{}" }],
    [ENDPOINT, { method: "DELETE" }], [`${ENDPOINT}?force=1`, {}]]) {
    await assert.rejects(apiJson(path, options), /Nepodporovaný/);
  }
  assert.equal(calls, 0);
  await assert.rejects(apiJson("/api/me"), (error) => error.status === 401 && error.payload.error === "Nepřihlášeno.");
  assert.deepEqual(denied, [401]);
  await assert.rejects(apiJson(`${ENDPOINT}?requestId=${REQUEST_ID}`), /Redirect or network/);
  assert.equal(calls, 2, "No automatic retry after a transport failure");
});

function pageFixture() {
  const element = () => ({ disabled: false, hidden: false, dataset: {}, textContent: "", events: {},
    addEventListener(name, callback) { this.events[name] = callback; },
    removeEventListener(name) { delete this.events[name]; } });
  const status = element(); const open = element(); const retry = element(); const view = element();
  const root = { ownerDocument: { defaultView: view }, querySelector(selector) {
    return { "[data-digest-page-status]": status, "[data-digest-page-open]": open, "[data-digest-page-retry]": retry }[selector];
  } };
  return { root, status, open, retry, view };
}

test("the standalone page reads only session on load, rechecks manage permission on click and opens review without sending", async () => {
  const page = pageFixture(); const calls = []; const owners = []; const opens = [];
  const now = 1800000000000;
  let user = { id: "fixture-admin", role: "admin", active: true };
  const mounted = mountDataBoxDigestResendPage(page.root, { now: () => now,
    fetcher: async (path, options) => {
      calls.push({ path, ...options });
      return Response.json(path === "/api/me" ? { user, sessionExpiresAt: now + 60000 } : review());
    },
    syncReview: (value) => owners.push(value),
    openReview: async ({ apiJson, ownerId }) => { opens.push(ownerId); await apiJson(ENDPOINT); }
  });
  await mounted.ready;
  assert.deepEqual(calls.map((call) => call.path), ["/api/me"]);
  assert.equal(opens.length, 0); assert.equal(page.open.disabled, false);
  user = { id: "fixture-reader", role: "readonly", active: true };
  await page.open.events.click();
  assert.equal(opens.length, 0); assert.equal(page.open.disabled, true);
  assert.match(page.status.textContent, /oprávnění ke správě/);
  user = { id: "different-fixture-admin", role: "admin", active: true };
  await page.retry.events.click();
  assert.equal(opens.length, 0, "Checking the login must not open or submit review");
  await page.open.events.click();
  assert.deepEqual(opens, ["different-fixture-admin"]);
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.equal(calls.at(-1).path, ENDPOINT);
  assert.ok(owners.some((owner) => owner.ownerId === null));
  mounted.dispose();
  assert.equal(owners.at(-1).ownerId, null);
});

test("the standalone page fails closed for missing, inactive or expired sessions and has its own public entry point", async () => {
  const now = 1800000000000;
  for (const payload of [
    {}, { user: { id: "inactive-admin", role: "admin", active: false }, sessionExpiresAt: now + 60000 },
    { user: { id: "expired-admin", role: "admin" }, sessionExpiresAt: now - 1 }
  ]) {
    const page = pageFixture(); let opened = false;
    const mounted = mountDataBoxDigestResendPage(page.root, { now: () => now,
      fetcher: async () => Response.json(payload), syncReview() {}, openReview() { opened = true; }
    });
    await mounted.ready;
    assert.equal(page.open.disabled, true); assert.equal(page.retry.hidden, false);
    assert.equal(opened, false); mounted.dispose();
  }
  const html = await readFile(new URL("../public/ds-prehled-odeslani/index.html", import.meta.url), "utf8");
  assert.match(html, /href="\/src\/styles\.css"/);
  assert.match(html, /from "\/src\/components\/DataBoxDigestResendPage\.js\?v=0\.1\.899"/);
  assert.match(html, /data-digest-page-open disabled/);
  assert.match(html, /href="\/datove-schranky-plus"/);
  assert.doesNotMatch(html, /src\/app\.js|localStorage|sessionStorage/);
});
