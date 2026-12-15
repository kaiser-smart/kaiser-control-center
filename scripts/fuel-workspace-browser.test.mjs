import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const browserEngine = process.env.BROWSER_ENGINE || "chromium";
if (!["chromium", "webkit"].includes(browserEngine)) throw new Error("Unsupported BROWSER_ENGINE");
const engine = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright")[browserEngine];
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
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
const scriptErrors = [], requests = [];
let fail = false, delayNextAnalytics = false, releaseAnalytics = null;
page.on("pageerror", error => scriptErrors.push(error.message));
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
  await page.waitForSelector(".app-shell");
  await page.locator('[data-fleet-tab="fuel"]').click();
  await page.waitForSelector(".fuel-table--transactions tbody tr");
  assert.equal(await page.locator(".fuel-table--transactions tbody tr").count(), 100);
  assert.match(await page.locator(".fuel-pagination").innerText(), /1–100 z 203/);
  assert.match(await page.locator("#fleet-fuel").innerText(), /Poslední úspěšný import/);
  await page.locator('[data-fuel-page="next"]').click();
  await page.waitForFunction(() => document.querySelector(".fuel-pagination")?.textContent.includes("101–200"));
  await page.locator('[data-fuel-page="previous"]').click();
  await page.waitForFunction(() => document.querySelector(".fuel-pagination")?.textContent.includes("1–100"));
  const before = requests.length;
  await page.locator('[data-fuel-refresh]').click();
  await page.waitForFunction(() => document.querySelector(".fuel-table--transactions tbody tr"));
  assert.ok(requests.length > before);
  await page.locator('[data-fuel-filter="search"]').fill("Žlutý test");
  await page.waitForFunction(() => document.querySelector(".fuel-pagination")?.textContent.includes("1–1 z 1"));
  assert.equal(requests.at(-1).search, "Žlutý test");
  assert.match(await page.locator('.fuel-pagination a').getAttribute("href"), /search=%C5%BDlut%C3%BD/);
  assert.match(await page.locator('.fuel-pagination a').getAttribute("href"), /snapshot=a{64}/);
  fail = true;
  await page.locator('[data-fuel-refresh]').click();
  await page.waitForSelector(".fuel-data-state--error");
  assert.match(await page.locator(".fuel-data-state--error").innerText(), /Syntetický výpadek/);
  assert.equal(await page.locator(".fuel-table--transactions tbody tr").count(), 1);
  fail = false;
  await page.locator('[data-fuel-refresh]').click();
  await page.waitForFunction(() => !document.querySelector(".fuel-data-state--error"));
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator(".fuel-analytics").evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
  // Resolve a previously started overview request while an assignment draft is
  // open. Global render must retain the actual mounted host and draft values.
  delayNextAnalytics = true;
  await page.locator('[data-fuel-refresh]').click();
  const pendingDeadline = Date.now() + 12000;
  while (!releaseAnalytics) { assert.ok(Date.now() < pendingDeadline); await new Promise(resolve => setTimeout(resolve, 10)); }
  await page.locator('[data-fuel-view="imports"]').click();
  await page.waitForSelector("[data-fuel-identities-root]");
  await page.locator('[data-fia-form] input[name="externalKey"]').fill("synthetic-draft-key");
  await page.locator('[data-fia-form] input[name="validFrom"]').fill("2026-01-01T00:00:00+01:00");
  await page.locator('[data-fia-form] input[name="evidenceId"]').fill("Syntetický rozepsaný podklad");
  await page.evaluate(() => { window.syntheticFuelDraftHost = document.querySelector("[data-fuel-identities-root]"); });
  const resolved = page.waitForResponse(response => response.url().includes("/api/fleet/orwii-fuel/analytics?"));
  releaseAnalytics(); releaseAnalytics = null;
  await resolved;
  await page.waitForFunction(() => document.querySelector("[data-fia-status]")?.textContent.includes("Načtena aktuální historie"));
  await page.clock.fastForward(61000);
  const draftRequestCount = requests.length;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.clock.fastForward(61000);
  assert.equal(requests.length, draftRequestCount, "Hidden fuel analytics must not poll while assigning identities");
  assert.equal(await page.evaluate(() => window.syntheticFuelDraftHost === document.querySelector("[data-fuel-identities-root]")), true);
  assert.equal(await page.locator('[data-fia-form] input[name="externalKey"]').inputValue(), "synthetic-draft-key");
  assert.equal(await page.locator('[data-fia-form] input[name="validFrom"]').inputValue(), "2026-01-01T00:00:00+01:00");
  assert.equal(await page.locator('[data-fia-form] input[name="evidenceId"]').inputValue(), "Syntetický rozepsaný podklad");
  await page.locator('[data-fuel-view="review"]').click();
  await page.waitForSelector("[data-fuel-identities-root]");
  await page.locator('[data-fuel-view="overview"]').click();
  await page.locator('[data-fuel-source="ccs"]').click();
  await page.waitForSelector("[data-ccs-root][data-mounted]");
  await page.waitForFunction(() => document.querySelector("[data-ccs-status]")?.textContent.includes("Import CCS"));
  assert.match(await page.locator("[data-ccs-status]").innerText(), /Poslední úspěšný import/);
  assert.deepEqual(scriptErrors, []);
  console.log(`PASS ${browserEngine} full app: pagination, snapshot export link, refresh, preserved stale data and assignment draft, mobile layout, assignment tabs and CCS source`);
} finally {
  await browser.close(); await new Promise(resolve => server.close(resolve));
}
