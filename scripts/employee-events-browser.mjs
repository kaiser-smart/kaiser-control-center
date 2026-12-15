// Component acceptance only: real modules/styles, synthetic API and loopback traffic.
// It deliberately does not match test:employee-events' *.test.mjs wildcard.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = process.env.KAI25_PROOF_OUTPUT ? path.resolve(process.env.KAI25_PROOF_OUTPUT) : null;
const browserEngine = process.env.BROWSER_ENGINE || "chromium";
const viewportWidths = [320, 375, 390, 430, 768, 1024, 1440];
const SERVER_NOW = "2026-03-29T22:30:00Z"; // Prague: March 30; Los Angeles: March 29.
const SERVER_DATE = "2026-03-30";
const SCOPE = "synthetic-kai25-scope";
const requests = [];
const blocked = [];
const errors = [];
const checks = [];
let holdVerification = false;
let releaseVerification = null;

function playwright() {
  const runtime = process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES;
  const candidates = [process.env.PLAYWRIGHT_MODULE_PATH, "playwright", "@playwright/test",
    ...(runtime ? [path.join(runtime, "playwright"), path.join(runtime, "@playwright/test"), path.join(runtime, "playwright-core")] : [])].filter(Boolean);
  for (const candidate of candidates) {
    try { const loaded = require(candidate); if (loaded[browserEngine]) return loaded; } catch { /* Try the next installed runtime. */ }
  }
  throw new Error("Playwright is not installed. Use an installed module via PLAYWRIGHT_MODULE_PATH or CODEX_PRIMARY_RUNTIME_NODE_MODULES; this script never downloads browsers.");
}

function event(id, displayName, extra = {}) {
  return { id: `synthetic:${id}:${SERVER_DATE}`, employeeId: `synthetic-${id}`, displayName, ...extra };
}

const namedays = [
  event("long-name", `Jaroslava Testovací ${"PřílišDlouhéPříjmení".repeat(6)}`),
  event("escaped", '<img src="https://invalid.example.test/private" onerror="window.__injected=true"> Testovací'),
  event("three", "Radana Syntetická"),
  event("four", "Čtvrtá Testovací"),
  event("five", "Pátá Testovací")
];

function source(items, lastPage, extra = {}) {
  const dataComplete = extra.dataComplete !== false;
  return {
    status: lastPage && dataComplete ? "ready" : "partial", scope: "company", count: items.length,
    dataComplete, complete: lastPage && dataComplete, hasMore: !lastPage,
    nextCursor: lastPage ? null : "synthetic+page/2=", items, ...extra
  };
}

function payload(lastPage) {
  return {
    date: SERVER_DATE, timeZone: "Europe/Prague", generatedAt: SERVER_NOW,
    nextRolloverAt: "2026-03-30T22:00:00Z", accessScopeVersion: SCOPE,
    refreshAfterSeconds: 300, hasMore: !lastPage, nextCursor: lastPage ? null : "synthetic+page/2=",
    categories: {
      namedays: source(lastPage ? [namedays[1], namedays[4]] : namedays.slice(0, 4), lastPage),
      vacations: source(lastPage ? [event("vacation-two", "Schválená Testovací", { halfDay: false })]
        : [event("vacation-one", "Dovolená Syntetická", { halfDay: null })], lastPage, { dataComplete: lastPage }),
      anniversaries: source(lastPage ? [event("anniversary-two", "Výročí Dvacetileté", { years: 20 })]
        : [event("anniversary-one", "Výročí Pětileté", { years: 5 })], lastPage)
    }
  };
}

const html = `<!doctype html><html lang="cs"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>KAI-25 — syntetický test komponenty</title><link rel="icon" href="data:,">
<link rel="stylesheet" href="/src/styles/employee-events.css">
<link rel="stylesheet" href="/src/styles.css">
<style>
  :root { --theme-font-main: system-ui, sans-serif; --theme-card-radius: 16px; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: #f6f7f3; font: 16px/1.5 system-ui, sans-serif; }
  .kai25-fixture { width: 100%; max-width: 1280px; min-width: 0; margin: 0 auto; }
  .kai25-fixture > p { color: #657164; font-size: 13px; }
</style></head><body><main class="kai25-fixture module-theme-scope">
<p>Komponentový test KAI-25 · pouze syntetické osoby a data</p><div id="events-root"></div>
</main><script type="module">
import { createEmployeeEvents } from '/src/components/EmployeeEvents.js';
const root = document.querySelector('#events-root');
const user = { id: 'synthetic-viewer', role: 'management', active: true, companyId: 'synthetic-company', accessScopeVersion: '${SCOPE}' };
let verified = true;
const request = async (url, options = {}) => {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error('Synthetic API failure'), { status: response.status });
  return result;
};
const widget = createEmployeeEvents({
  request, onChange: render, random: () => 0,
  canRefresh: () => verified,
  verifySession: async () => { verified = false; await request('/api/me', { cache: 'no-store' }); verified = true; }
});
function render() { widget.ensure(user); root.innerHTML = widget.markup(user); }
widget.bind(root);
window.kai25Fixture = { invalidate: () => widget.invalidate(user), clear: () => widget.clear(), render };
render();
</script></body></html>`;

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  requests.push({ path: url.pathname + url.search, method: request.method });
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'none'");
  if (request.method !== "GET") { response.writeHead(405); response.end(); return; }
  if (url.pathname === "/") { response.setHeader("Content-Type", "text/html; charset=utf-8"); response.end(html); return; }
  if (url.pathname === "/api/home/employee-events") {
    const cursor = url.searchParams.get("cursor");
    if (cursor && cursor !== "synthetic+page/2=") { response.writeHead(409); response.end('{"error":"Synthetic cursor expired"}'); return; }
    response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(payload(Boolean(cursor)))); return;
  }
  if (url.pathname === "/api/me") {
    if (holdVerification) await new Promise(resolve => { releaseVerification = resolve; });
    if (!response.destroyed) {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ user: { id: "synthetic-viewer", accessScopeVersion: SCOPE } }));
    }
    return;
  }
  const file = path.resolve(repo, "." + url.pathname);
  if (!file.startsWith(path.join(repo, "src") + path.sep) || !/\.(?:css|js)$/.test(file)) {
    response.writeHead(404); response.end(); return;
  }
  try {
    response.setHeader("Content-Type", file.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8");
    response.end(await readFile(file));
  } catch { response.writeHead(404); response.end(); }
});

async function check(name, callback) {
  await callback();
  checks.push({ name, status: "passed" });
  console.log(`PASS [${browserEngine}] ${name}`);
}

async function waitForNode(predicate, message) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

let browser;
let browserVersion = null;
let failure;
try {
  assert.ok(["chromium", "webkit"].includes(browserEngine), `Unsupported BROWSER_ENGINE: ${browserEngine}`);
  const engine = playwright()[browserEngine];
  if (output) await mkdir(output, { recursive: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const executablePath = process.env[browserEngine === "webkit" ? "PLAYWRIGHT_WEBKIT_EXECUTABLE" : "PLAYWRIGHT_CHROMIUM_EXECUTABLE"]
    || process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  browser = await engine.launch({ headless: true, timeout: 20_000,
    ...(executablePath ? { executablePath } : {}) });
  browserVersion = browser.version();

  for (const width of viewportWidths) {
    const context = await browser.newContext({ viewport: { width, height: 900 },
      timezoneId: "America/Los_Angeles", locale: "cs-CZ", serviceWorkers: "block", deviceScaleFactor: 1 });
    await context.addInitScript(() => {
      Storage.prototype.setItem = () => { throw new Error("Employee events must not persist personal data"); };
      indexedDB.open = () => { throw new Error("Employee events must not open browser storage"); };
      caches.open = () => { throw new Error("Employee events must not create persistent cache"); };
    });
    await context.route("**/*", route => {
      const requested = new URL(route.request().url());
      if (requested.origin !== origin || route.request().method() !== "GET") {
        blocked.push({ method: route.request().method(), url: route.request().url() });
        return route.abort();
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", error => errors.push(error.message));
    await page.clock.setFixedTime(new Date(SERVER_NOW));
    await page.goto(origin);
    await page.waitForFunction(() => document.querySelector('[data-employee-events]')?.getAttribute('aria-busy') === 'false'
      && document.querySelector('#employee-events-namedays-list li'));
    await page.evaluate(() => document.fonts.ready);

    await check(`${width}px: responsive grid, long names and 44px controls without horizontal overflow`, async () => {
      const layout = await page.evaluate(() => {
        const grid = document.querySelector('.employee-events__grid');
        const cards = [...document.querySelectorAll('.employee-events__card')];
        const buttons = [...document.querySelectorAll('.employee-events__button')];
        const longName = document.querySelector('.employee-events__name');
        return {
          viewport: innerWidth, scroll: document.documentElement.scrollWidth,
          columns: getComputedStyle(grid).gridTemplateColumns.split(/\s+/).length,
          cards: cards.map(card => ({ left: card.getBoundingClientRect().left, right: card.getBoundingClientRect().right,
            client: card.clientWidth, scroll: card.scrollWidth })),
          buttons: buttons.map(button => ({ width: button.getBoundingClientRect().width, height: button.getBoundingClientRect().height })),
          nameHeight: longName.getBoundingClientRect().height, lineHeight: Number.parseFloat(getComputedStyle(longName).lineHeight),
          nameOverflow: getComputedStyle(longName).overflowWrap
        };
      });
      assert.equal(layout.columns, width <= 680 ? 1 : width <= 1050 ? 2 : 3);
      assert.equal(layout.cards.length, 3);
      assert.ok(layout.scroll <= layout.viewport + 1, JSON.stringify(layout));
      for (const card of layout.cards) {
        assert.ok(card.left >= -1 && card.right <= width + 1, JSON.stringify(card));
        assert.ok(card.scroll <= card.client + 1, JSON.stringify(card));
      }
      for (const button of layout.buttons) assert.ok(button.height >= 44 && button.width >= 44, JSON.stringify(button));
      assert.equal(layout.nameOverflow, "anywhere");
      assert.ok(layout.nameHeight > layout.lineHeight, "The long synthetic name must wrap, not clip");
    });

    await check(`${width}px: server Prague date, escaped names and explicit unknown vacation duration`, async () => {
      const deviceDate = await page.evaluate(() => [new Date().getFullYear(), String(new Date().getMonth() + 1).padStart(2, '0'), String(new Date().getDate()).padStart(2, '0')].join('-'));
      assert.equal(deviceDate, "2026-03-29");
      assert.equal(await page.locator('.employee-events__date time').getAttribute('datetime'), SERVER_DATE);
      assert.match(await page.locator('.employee-events__date').innerText(), /30\. března 2026.*Praha/);
      assert.equal(await page.locator('.employee-events img').count(), 0);
      assert.equal(await page.evaluate(() => window.__injected), undefined);
      assert.match(await page.locator('.employee-events__card--vacations').innerText(), /část dne není upřesněna/);
      assert.equal(await page.locator('.employee-events__card--namedays .employee-events__notice').count(), 0,
        "Pagination alone must not show a missing-data warning");
    });

    if (output) await page.screenshot({ path: path.join(output, `kai25-${width}.png`), fullPage: true });

    await check(`${width}px: keyboard expansion and focus survive a same-day refresh`, async () => {
      const toggle = page.locator('#employee-events-namedays-toggle');
      assert.equal(await page.locator('#employee-events-namedays-list li').count(), 3);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(await toggle.innerText(), 'Zobrazit načtené (4)');
      await toggle.focus();
      await page.keyboard.press('Enter');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      assert.equal(await page.locator('#employee-events-namedays-list li').count(), 4);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'employee-events-namedays-toggle');
      await page.locator('#employee-events-refresh').focus();
      const loaded = page.waitForResponse(response => response.url() === `${origin}/api/home/employee-events`);
      await page.keyboard.press('Enter');
      await loaded;
      await page.waitForFunction(() => document.querySelector('#employee-events-refresh')?.getAttribute('aria-disabled') === 'false');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      assert.equal(await page.locator('#employee-events-namedays-list li').count(), 4);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'employee-events-refresh');
    });

    await check(`${width}px: real paging merges all categories and retains earlier quality gaps`, async () => {
      const loaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/home/employee-events'
        && new URL(response.url()).searchParams.get('cursor') === 'synthetic+page/2=');
      await page.locator('#employee-events-more').click();
      await loaded;
      await page.waitForFunction(() => document.querySelectorAll('#employee-events-namedays-list li').length === 5);
      assert.equal(await page.locator('#employee-events-more').count(), 0);
      assert.equal(await page.locator('#employee-events-vacations-list li').count(), 2);
      assert.equal(await page.locator('#employee-events-anniversaries-list li').count(), 2);
      assert.equal(await page.locator('.employee-events__card--namedays .employee-events__count').innerText(), '5');
      assert.equal(await page.locator('.employee-events__card--namedays .employee-events__notice').count(), 0);
      assert.equal(await page.locator('.employee-events__card--vacations .employee-events__notice').count(), 1);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'employee-events-refresh');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    });

    await check(`${width}px: offline clears DOM and online waits for session verification`, async () => {
      const before = requests.filter(request => request.path.startsWith('/api/home/employee-events')).length;
      holdVerification = true;
      await context.setOffline(true);
      await page.waitForFunction(() => document.querySelector('.employee-events__status')?.textContent.includes('offline'));
      assert.equal(await page.locator('.employee-events__name').count(), 0);
      assert.equal(await page.locator('.employee-events__date time').count(), 0);
      await context.setOffline(false);
      await waitForNode(() => Boolean(releaseVerification), 'The synthetic session verification must start');
      assert.equal(await page.locator('.employee-events__name').count(), 0);
      assert.equal(requests.filter(request => request.path.startsWith('/api/home/employee-events')).length, before);
      holdVerification = false;
      releaseVerification();
      releaseVerification = null;
      await page.locator('.employee-events__name').first().waitFor();
      assert.equal(requests.filter(request => request.path.startsWith('/api/home/employee-events')).length, before + 1);
      const storage = await page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }));
      assert.deepEqual(storage, { local: [], session: [] });
      await page.evaluate(() => window.kai25Fixture.clear());
      assert.equal(await page.locator('[data-employee-events]').count(), 0, 'Logout clears the component immediately');
    });
    await context.close();
  }

  assert.deepEqual(errors, [], "No browser runtime errors");
  assert.deepEqual(blocked, [], "No attempted external requests or writes");
  assert.ok(requests.every(request => request.method === "GET"));
  console.log(`PASS ${checks.length} ${browserEngine} component-browser checks; synthetic loopback fixture only.`);
} catch (error) {
  failure = error;
  process.exitCode = 1;
  console.error(error.stack || error.message);
} finally {
  releaseVerification?.();
  await browser?.close();
  if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  if (output) {
    await mkdir(output, { recursive: true });
    await writeFile(path.join(output, "kai25-browser-results.json"), JSON.stringify({
      scope: "component browser acceptance with synthetic API; not full application E2E",
      productionVerified: false, browserCompleted: !failure, browserEngine, browserVersion, viewports: viewportWidths,
      deviceTimeZone: "America/Los_Angeles", serverTimeZone: "Europe/Prague",
      checks, errors, blocked, failure: failure?.message || null
    }, null, 2));
  }
}
