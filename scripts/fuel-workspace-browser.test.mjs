import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const browserEngine = process.env.BROWSER_ENGINE || "chromium";
if (!["chromium", "webkit"].includes(browserEngine)) throw new Error("Unsupported BROWSER_ENGINE");
const engine = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright")[browserEngine];
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const output = process.env.FUEL_IDENTITIES_TEST_OUTPUT || `/tmp/fuel-ui-proof-${browserEngine}`;
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };
const server = createServer(async (request, response) => {
  if (request.method !== "GET") { response.writeHead(405); response.end(); return; }
  try {
    const url = new URL(request.url, "http://127.0.0.1"), file = path.resolve(dist, `.${url.pathname}`);
    if (file !== dist && !file.startsWith(dist + path.sep)) throw new Error("path");
    const filename = path.extname(file) ? file : path.join(file, "index.html");
    const body = await readFile(filename);
    response.writeHead(200, { "Content-Type": mime[path.extname(filename)] || "application/octet-stream", "Cache-Control": "no-store" });
    response.end(body);
  } catch { if (!response.headersSent) response.writeHead(404); response.end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await engine.launch({ headless: true, ...(browserEngine === "chromium" && process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block" });
const page = await context.newPage(); page.setDefaultTimeout(12000);
await page.clock.install();
// Costs keeps its own hidden fuel summary mounted. Every fuel action/assertion
// belongs to this exact active panel, not the first matching page-wide control.
const fuelSelector = '#fleet-fuel:not([hidden])';
const fuel = page.locator(fuelSelector);
const waitForFuelText = (selector, text) => page.waitForFunction(({ scope, selector, text }) => document.querySelector(scope)?.querySelector(selector)?.textContent.includes(text), { scope: fuelSelector, selector, text });
const fuelLayoutGeometry = scope => {
  const analytics = document.querySelector(scope)?.querySelector('.fuel-analytics');
  if (!analytics) return null;
  const describe = element => {
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    return {
      element: `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${[...element.classList].map(name => `.${name}`).join('')}`,
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
      computed: { display: style.display, width: style.width, minWidth: style.minWidth, maxWidth: style.maxWidth, boxSizing: style.boxSizing,
        gridTemplateColumns: style.gridTemplateColumns, flexBasis: style.flexBasis, overflowX: style.overflowX, whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap }
    };
  };
  const bounds = analytics.getBoundingClientRect(), left = bounds.left + analytics.clientLeft, right = left + analytics.clientWidth;
  const overflow = [...analytics.querySelectorAll('*')].filter(element => {
    if (!element.getClientRects().length) return false;
    const scroller = element.closest('.fuel-table-wrap');
    const scrolls = scroller && ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowX);
    // Wide table contents belong to their own scrollport. Still record the
    // wrapper's bounds and its scroll dimensions below, without hiding overflow.
    if (scrolls && scroller !== element) return false;
    const rect = element.getBoundingClientRect();
    return rect.left < left - 1 || rect.right > right + 1 || (!scrolls && element.scrollWidth > element.clientWidth + 1);
  });
  return {
    root: describe(analytics),
    children: [...analytics.children].map(describe),
    overflowingCount: overflow.length, overflowing: overflow.slice(0, 30).map(describe),
    tableScrollports: [...analytics.querySelectorAll('.fuel-table-wrap')].map(describe)
  };
};
const scriptErrors = [], requests = [], requestFailures = [];
let phase = 'open fuel overview';
let mobileGeometry = null;
let fail = false, delayNextAnalytics = false, releaseAnalytics = null;
page.on("pageerror", error => scriptErrors.push(error.message));
page.on("requestfailed", request => requestFailures.push({ url: request.url(), method: request.method(), error: request.failure()?.errorText }));
await page.route("**/*", route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
await page.route("**/api/**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/me"
  ? { user: { id: "synthetic-fuel-browser-admin", name: "Syntetický správce", email: "synthetic@example.test", role: "admin", active: true, status: "active", accessScopeVersion: "synthetic-fuel-scope-v1" }, sessionExpiresAt: Date.now() + 3600000 }
  : { apiStatus: "ready", settings: {}, preferences: {}, items: [], messages: [], users: [], show: false, showIntro: false, modules: [], rules: [], notifications: [] } }));

const summary = { transactionCount: 203, liters: 406, totalCost: 12180, averageUnitPrice: 30, matchedCount: 0, unmatchedCount: 203, ambiguousCount: 0, matchCoverage: 0 };
await page.route("**/api/fleet/orwii-fuel/analytics?*", async route => {
  const params = new URL(route.request().url()).searchParams;
  requests.push(Object.fromEntries(params));
  if (delayNextAnalytics) {
    delayNextAnalytics = false;
    await new Promise(resolve => { releaseAnalytics = resolve; });
  }
  if (fail) return route.fulfill({ status: 503, json: { error: "Syntetický výpadek evidence" } });
  const offset = params.get("cursor") === "page-2" ? 100 : params.get("cursor") === "page-3" ? 200 : 0;
  const search = params.get("search") || "", filtered = Boolean(search), total = filtered ? 1 : 203;
  const currentSummary = filtered ? { ...summary, transactionCount: 1, liters: 2, totalCost: 60, unmatchedCount: 1 } : summary;
  const rows = Array.from({ length: filtered ? 1 : Math.min(100, total - offset) }, (_, index) => ({
    externalId: `synthetic-${offset + index}`, occurredAt: "2026-12-15T10:00:00Z", licensePlate: "TEST 001", vehicleName: search || "Syntetický vůz", fuelType: "Nafta", liters: 2, unitPrice: 30, totalPrice: 60,
    matchStatus: "unmatched", vehicleIdentity: { status: "unmatched" }, sourcePerson: { name: "Syntetická osoba" }, personIdentity: { status: "unmatched" }
  }));
  return route.fulfill({ json: { apiStatus: "ready", period: params.get("period"), summary: currentSummary, recentTransactions: rows, fuelTypes: ["Nafta", "AdBlue"], byDay: [], byVehicle: [], byFuelType: [],
    pagination: { offset, limit: 100, total, snapshot: "a".repeat(64), hasMore: !filtered && offset < 200, nextCursor: !filtered && offset < 200 ? offset === 0 ? "page-2" : "page-3" : null },
    freshness: { lastSuccessAt: "2026-12-15T10:17:00Z", lastTransactionAt: "2026-12-15T10:00:00Z", coveredFrom: "2026-12-12", coveredTo: "2026-12-15", stale: false }, dataQuality: { unknownDateCount: 0 }
  } });
});
await page.route("**/api/vehicles", route => route.fulfill({ json: { apiStatus: "ready", provider: "vistos", vehicles: [], assignments: [], updatedAt: "2026-12-15T10:00:00Z" } }));
await page.route("**/api/fleet/fuel-assignments*", route => route.fulfill({ json: new URL(route.request().url()).searchParams.get("view") === "review"
  ? { rows: [], pagination: { offset: 0, limit: 100, total: 0, nextOffset: null }, source: "orwii", proposalOnly: true, snapshot: {}, sources: [], configured: false }
  : { sources: [{ source: "orwii", accountId: "", configured: false }, { source: "ccs", accountId: "", configured: false }], assignments: { orwii: { available: false, assignments: [], reason: "fuel_identity_account_not_configured" }, ccs: { available: false, assignments: [], reason: "fuel_identity_account_not_configured" } }, candidates: { vehicles: [], persons: [], vehiclesReady: true, personsReady: true } }
}));
await page.route("**/api/ccs*", route => {
  const view = new URL(route.request().url()).searchParams.get("view");
  return route.fulfill({ json: view === "status" ? { sourceConnected: false, sourceConfigured: false, blocker: "ccs_source_not_configured", lastSuccess: null, scheduler: { frequency: "monthly", nextRun: null, lastSeen: null }, storageReady: true, jobs: [] }
    : view === "options" ? { vehicles: [], drivers: [] }
      : { rows: [], totals: [], total: 0, pendingReview: 0, nextOffset: null, groups: { months: [], vehicles: [], drivers: [] }, consumption: { reason: "Čeká na ověřený export." } } });
});

try {
  await page.goto(url + "/vozovy-park");
  await page.locator(".app-shell.fleet-page").waitFor({ state: "visible" });
  await page.locator('.fleet-tabs [data-fleet-tab="fuel"]').click();
  await fuel.waitFor({ state: "visible" });
  await fuel.locator(".fuel-table--transactions").waitFor({ state: "visible" });
  assert.equal(await fuel.locator(".fuel-table--transactions tbody tr").count(), 100);
  assert.match(await fuel.locator(".fuel-pagination").innerText(), /1–100 z 203/);
  assert.match(await fuel.innerText(), /Poslední úspěšný import/);
  phase = 'pagination';
  await fuel.locator('[data-fuel-page="next"]').click();
  await waitForFuelText(".fuel-pagination", "101–200");
  await fuel.locator('[data-fuel-page="previous"]').click();
  await waitForFuelText(".fuel-pagination", "1–100");
  phase = 'refresh, filter and export link';
  const before = requests.length;
  const refreshed = page.waitForResponse(response => response.url().includes("/api/fleet/orwii-fuel/analytics?"));
  await fuel.locator('[data-fuel-refresh]').click();
  await refreshed;
  await fuel.locator(".fuel-table--transactions").waitFor({ state: "visible" });
  assert.ok(requests.length > before);
  await fuel.locator('[data-fuel-filter="search"]').fill("Žlutý test");
  await waitForFuelText(".fuel-pagination", "1–1 z 1");
  assert.equal(requests.at(-1).search, "Žlutý test");
  assert.match(await fuel.locator('.fuel-pagination a').getAttribute("href"), /search=%C5%BDlut%C3%BD/);
  assert.match(await fuel.locator('.fuel-pagination a').getAttribute("href"), /snapshot=a{64}/);
  phase = 'failed refresh and recovery';
  fail = true;
  await fuel.locator('[data-fuel-refresh]').click();
  await fuel.locator(".fuel-data-state--error").waitFor({ state: "visible" });
  assert.match(await fuel.locator(".fuel-data-state--error").innerText(), /Syntetický výpadek/);
  assert.equal(await fuel.locator(".fuel-table--transactions tbody tr").count(), 1);
  fail = false;
  await fuel.locator('[data-fuel-refresh]').click();
  await fuel.locator(".fuel-data-state--error").waitFor({ state: "detached" });
  phase = 'mobile overview';
  await page.setViewportSize({ width: 390, height: 844 });
  mobileGeometry = await page.evaluate(fuelLayoutGeometry, fuelSelector);
  assert.ok(mobileGeometry, 'The active ORWII analytics must remain mounted at 390px');
  assert.equal(mobileGeometry.root.scrollWidth <= mobileGeometry.root.clientWidth + 1, true,
    `ORWII analytics overflow at 390px:\n${JSON.stringify(mobileGeometry, null, 2)}`);
  // Resolve a previously started overview request while an assignment draft is
  // open. Global render must retain the actual mounted host and draft values.
  phase = 'assignment draft during delayed overview response';
  delayNextAnalytics = true;
  await fuel.locator('[data-fuel-refresh]').click();
  const pendingDeadline = Date.now() + 12000;
  while (!releaseAnalytics) { assert.ok(Date.now() < pendingDeadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  await fuel.locator('[data-fuel-view="imports"]').click();
  await fuel.locator("[data-fuel-identities-root]").waitFor({ state: "visible" });
  await fuel.locator('[data-fia-form] input[name="externalKey"]').fill("synthetic-draft-key");
  await fuel.locator('[data-fia-form] input[name="validFrom"]').fill("2026-01-01T00:00:00+01:00");
  await fuel.locator('[data-fia-form] input[name="evidenceId"]').fill("Syntetický rozepsaný podklad");
  await page.evaluate(scope => { window.syntheticFuelDraftHost = document.querySelector(scope)?.querySelector("[data-fuel-identities-root]"); }, fuelSelector);
  const resolved = page.waitForResponse(response => response.url().includes("/api/fleet/orwii-fuel/analytics?"));
  releaseAnalytics(); releaseAnalytics = null;
  await resolved;
  await waitForFuelText("[data-fia-status]", "Načtena aktuální historie");
  phase = 'assignment draft during automatic session and refresh checks';
  await page.clock.fastForward(61000);
  const draftRequestCount = requests.length;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.clock.fastForward(61000);
  assert.equal(requests.length, draftRequestCount, "Hidden fuel analytics must not poll while assigning identities");
  assert.equal(await page.evaluate(scope => window.syntheticFuelDraftHost === document.querySelector(scope)?.querySelector("[data-fuel-identities-root]"), fuelSelector), true);
  assert.equal(await fuel.locator('[data-fia-form] input[name="externalKey"]').inputValue(), "synthetic-draft-key");
  assert.equal(await fuel.locator('[data-fia-form] input[name="validFrom"]').inputValue(), "2026-01-01T00:00:00+01:00");
  assert.equal(await fuel.locator('[data-fia-form] input[name="evidenceId"]').inputValue(), "Syntetický rozepsaný podklad");
  phase = 'review tab and CCS source';
  await fuel.locator('[data-fuel-view="review"]').click();
  await fuel.locator("[data-fuel-identities-root]").waitFor({ state: "visible" });
  await fuel.locator('[data-fuel-view="overview"]').click();
  await fuel.locator('[data-fuel-source="ccs"]').click();
  await fuel.locator("[data-ccs-root][data-mounted]").waitFor({ state: "visible" });
  await waitForFuelText("[data-ccs-status]", "Import CCS");
  assert.match(await fuel.locator("[data-ccs-status]").innerText(), /Poslední úspěšný import/);
  assert.deepEqual(scriptErrors, []);
  console.log(`PASS ${browserEngine} full app: pagination, snapshot export link, refresh, preserved stale data and assignment draft, mobile layout, assignment tabs and CCS source`);
} catch (error) {
  try {
    await mkdir(output, { recursive: true });
    const screenshot = path.join(output, "fuel-workspace-failure.png");
    const [image, state, geometry] = await Promise.allSettled([
      page.screenshot({ path: screenshot, fullPage: true, animations: "disabled", timeout: 5000 }),
      page.evaluate(scope => ({
        title: document.title,
        panels: [...document.querySelectorAll('[data-fleet-panel]')].map(element => ({ id: element.id, hidden: element.hidden, visible: Boolean(element.getClientRects().length) })),
        activeFuelCount: document.querySelectorAll(scope).length,
        controls: ['[data-fuel-refresh]', '.fuel-pagination', '.fuel-analytics', '.fuel-data-state--error', '[data-fuel-identities-root]', '[data-ccs-status]'].map(selector => ({
          selector, total: document.querySelectorAll(selector).length, activeFuel: document.querySelector(scope)?.querySelectorAll(selector).length || 0
        })),
        fuelText: document.querySelector(scope)?.textContent.slice(0, 12000) || null,
        sessionMessage: document.querySelector('[data-session-message]')?.textContent || null
      }), fuelSelector),
      page.evaluate(fuelLayoutGeometry, fuelSelector)
    ]);
    await writeFile(path.join(output, "fuel-workspace-failure.json"), JSON.stringify({
      test: "fuel-workspace", browserEngine, phase, url: page.url(), viewport: page.viewportSize(),
      error: { name: error.name, message: error.message, stack: error.stack }, scriptErrors, requestFailures, requests,
      screenshot: image.status === "fulfilled" ? screenshot : { error: String(image.reason) },
      state: state.status === "fulfilled" ? state.value : { error: String(state.reason) },
      geometry: geometry.status === "fulfilled" ? geometry.value : { error: String(geometry.reason) },
      mobileGeometry
    }, null, 2));
    console.error(`Failure evidence: ${output}/fuel-workspace-failure.{png,json}`);
  } catch (artifactError) { console.error(`Could not save failure evidence: ${artifactError.message}`); }
  throw error;
} finally {
  releaseAnalytics?.();
  await browser.close(); await new Promise(resolve => server.close(resolve));
}
