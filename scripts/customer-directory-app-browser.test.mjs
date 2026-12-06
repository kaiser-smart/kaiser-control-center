// Built application/router/CSS smoke. Synthetic auth and data, local HTTPS only.
// No production API, database, external provider or business mutation is reachable.
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { readFile, mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onRequestGet as me } from "../functions/api/me.js";
import { createSessionCookie, json, requireUserPermission } from "../functions/_lib/auth.js";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.resolve(process.env.CUSTOMER_DIRECTORY_DIST || path.join(repo, "dist"));
const output = path.resolve(process.env.CUSTOMER_DIRECTORY_TEST_OUTPUT || "/tmp/customer-directory-ui-proof");
const user = { id: "synthetic-customer-app-admin", name: "Syntetický správce", email: "customer-admin@example.test", role: "admin", active: true, status: "active" };
const deniedUser = { id: "synthetic-customer-app-denied", name: "Syntetický nepovolený účet", email: "customer-denied@example.test", role: "kancelar", active: true, status: "active", deniedModules: ["vistos"] };
const env = { AUTH_MODE: "mock", APP_ENV: "test", AUTH_USERS_JSON: JSON.stringify([user, deniedUser]) };
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2" };
const source = { provider: "vistos", entity: "DirectoryWithBranch", mode: "live", loadedAt: "2026-12-06T09:00:00Z", countVerified: true, orderVerified: true, filterVerified: true };
const apiCalls = [], mutations = [], serverErrors = [], scriptErrors = [], missingAssets = [], blockedOrigins = new Set(), results = [];
const temp = await mkdtemp(path.join(tmpdir(), "customer-app-smoke-"));
let server, browser, origin;

function directoryPayload(url) {
  const contacts = url.pathname.endsWith("/contacts");
  const page = Number(url.searchParams.get("page") || 1), pageSize = Number(url.searchParams.get("pageSize") || 25);
  const all = Array.from({ length: 16 }, (_, index) => {
    const id = String(index + 1);
    return contacts
      ? { id, displayName: `Syntetický kontakt ${id}`, firstName: "Syntetický", lastName: `kontakt ${id}`, email: "kontakt@example.test", phone: null, company: { id: "1", name: "Subjekt podle zdroje", state: "source_reference", targetTypeVerified: false }, status: { id: null, name: null, state: "missing" }, leftCompany: null }
      : { id, name: index === 0 ? 'Syntetická firma <img src=x onerror="alert(1)">' : `Syntetická firma ${id}`, shortName: null, ico: "12345678", vatId: null, address: { street: "Dlouhá syntetická adresa pro ověření skutečné kaskády stylů", city: "Žďár", postalCode: "12345" }, email: "firma@example.test", phone: null, parent: { id: null, name: null, state: "missing" } };
  });
  const filtered = url.searchParams.has("id") ? all.filter((row) => row.id === url.searchParams.get("id")) : all;
  const rows = filtered.slice((page - 1) * pageSize, page * pageSize);
  return { status: filtered.length ? "ready" : "empty", readOnly: true, rows, pagination: { page, pageSize, total: filtered.length, returned: rows.length, hasPrevious: page > 1, hasNext: page * pageSize < filtered.length }, source: { ...source, entity: contacts ? "Contact" : "DirectoryWithBranch" }, capabilities: { write: false, globalSearch: false } };
}

async function setSession(context, account) {
  const cookie = await createSessionCookie(env, account);
  await context.addCookies([{ name: "__Host-smart_odpady_session", value: cookie.split(";")[0].split("=")[1], domain: "127.0.0.1", path: "/", httpOnly: true, secure: true, sameSite: "Lax" }]);
}

async function contextFor(width, account) {
  const context = await browser.newContext({ viewport: { width, height: width <= 720 ? 844 : 1000 }, ignoreHTTPSErrors: true, serviceWorkers: "block" });
  await context.route("**/*", (route) => {
    const requestOrigin = new URL(route.request().url()).origin;
    if (requestOrigin === origin) return route.continue();
    blockedOrigins.add(requestOrigin);
    return route.abort();
  });
  await setSession(context, account);
  return context;
}

function collectErrors(page) {
  page.on("pageerror", (error) => scriptErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("smart_odpady_render_failed")) scriptErrors.push(message.text());
  });
  page.setDefaultTimeout(12000);
  page.setDefaultNavigationTimeout(20000);
}

async function section(page, width, view) {
  const routes = { companies: "/zakaznici/firmy", contacts: "/zakaznici/kontakty", settings: "/zakaznici?view=settings" };
  if (width <= 720) await page.locator("[data-customer-directory-nav]").selectOption(routes[view]);
  else await page.locator(`.customer-directory-tabs a[href="${routes[view]}"]`).click();
  await page.waitForURL(origin + routes[view]);
}

async function layout(page, width) {
  const metrics = await page.evaluate(() => {
    const shell = document.querySelector("main.customer-directory-page"), directory = document.querySelector(".customer-directory");
    return { viewport: innerWidth, documentWidth: document.documentElement.scrollWidth, shellWidth: shell.clientWidth, shellScrollWidth: shell.scrollWidth, directoryWidth: directory.clientWidth, directoryScrollWidth: directory.scrollWidth,
      firstPartyStyles: [...document.styleSheets].filter((sheet) => sheet.href && new URL(sheet.href).origin === location.origin).map((sheet) => new URL(sheet.href).pathname),
      visibleInputs: [...directory.querySelectorAll("input,select")].filter((element) => element.getBoundingClientRect().height > 0).map((element) => ({ font: Number.parseFloat(getComputedStyle(element).fontSize), height: element.getBoundingClientRect().height })) };
  });
  assert.ok(metrics.documentWidth <= width + 1, `Document overflows at ${width}: ${JSON.stringify(metrics)}`);
  assert.ok(metrics.shellScrollWidth <= metrics.shellWidth + 1, `App shell overflows at ${width}`);
  assert.ok(metrics.directoryScrollWidth <= metrics.directoryWidth + 1, `Directory overflows at ${width}`);
  for (const style of ["styles.css", "ui-system-pilot.css", "mobile-workspace.css", "icon-system.css", "vistos-workspace.css", "customer-directory.css"]) {
    assert.ok(metrics.firstPartyStyles.some((file) => file.endsWith("/" + style)), `Built CSS missing: ${style}`);
  }
  if (width <= 720) assert.ok(metrics.visibleInputs.every((input) => input.font >= 16 && input.height >= 44), "Mobile input/touch sizing");
  assert.ok(await page.locator("[data-customer-detail]").first().isVisible(), "Directory actions remain directly visible");
  return metrics;
}

try {
  // Fail for missing compiled entries instead of quietly testing a source fallback.
  for (const entry of ["index.html", "zakaznici/index.html", "zakaznici/firmy/index.html", "zakaznici/kontakty/index.html", "vistos/index.html"]) await readFile(path.join(dist, entry));
  await mkdir(output, { recursive: true });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(temp, "key.pem"), "-out", path.join(temp, "cert.pem"), "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  server = createServer({ key: await readFile(path.join(temp, "key.pem")), cert: await readFile(path.join(temp, "cert.pem")) }, async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      if (!["GET", "HEAD"].includes(request.method)) {
        mutations.push({ method: request.method, path: url.pathname });
        response.writeHead(405); response.end("Synthetic smoke forbids mutations"); return;
      }
      if (url.pathname.startsWith("/api/")) {
        apiCalls.push({ method: request.method, path: url.pathname, search: url.search });
        const apiRequest = new Request(url, { method: request.method, headers: request.headers });
        let result;
        if (url.pathname === "/api/me") result = await me({ request: apiRequest, env });
        else if (["/api/customers/companies", "/api/customers/contacts"].includes(url.pathname)) {
          const access = await requireUserPermission(env, apiRequest, "vistos", "view");
          result = access.response || json(directoryPayload(url));
        } else if (url.pathname.includes("/vistos/")) result = json({ error: "Unexpected integration read in customer smoke" }, 500);
        else result = json({ settings: {}, items: [], messages: [], users: [], show: false, apiStatus: "ready" });
        response.writeHead(result.status, Object.fromEntries(result.headers));
        response.end(Buffer.from(await result.arrayBuffer())); return;
      }
      let filename = path.resolve(dist, "." + url.pathname);
      if (filename !== dist && !filename.startsWith(dist + path.sep)) throw new Error("Invalid synthetic static path");
      if (!path.extname(filename)) filename = path.join(filename, "index.html");
      let content;
      try { content = await readFile(filename); }
      catch {
        if ([".js", ".css"].includes(path.extname(filename))) missingAssets.push(url.pathname);
        response.writeHead(404); response.end("Not found"); return;
      }
      response.writeHead(200, { "Content-Type": mime[path.extname(filename)] || "application/octet-stream", "Cache-Control": "no-store" });
      response.end(content);
    } catch (error) {
      serverErrors.push(error.message); response.writeHead(500); response.end("Synthetic test server error");
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  origin = `https://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
  for (const width of [320, 375, 1440]) {
    const context = await contextFor(width, user), page = await context.newPage(); collectErrors(page);
    await page.goto(origin + "/zakaznici/firmy");
    await page.locator(".customer-directory-table").waitFor();
    assert.equal(new URL(page.url()).pathname, "/zakaznici/firmy");
    assert.ok((await page.title()).includes("Seznam firem"));
    assert.equal(await page.locator(".customer-directory img").count(), 0);
    assert.ok((await page.locator(".customer-directory").textContent()).includes("<img src=x"));
    const companyMetrics = await layout(page, width);
    await page.screenshot({ path: path.join(output, `app-companies-${width}.png`) });
    await section(page, width, "contacts"); await page.locator(".customer-directory-table").waitFor();
    assert.ok((await page.title()).includes("Seznam kontaktů"));
    await layout(page, width);
    await page.screenshot({ path: path.join(output, `app-contacts-${width}.png`) });
    await section(page, width, "companies"); await page.locator(".customer-directory-table").waitFor();
    const beforeSettings = apiCalls.length;
    await section(page, width, "settings");
    await page.locator("[data-customer-diagnostic=leadhub]").waitFor({ state: "attached" });
    await page.locator("[data-customer-diagnostic=leadhub] > summary").click();
    await page.waitForLoadState("networkidle");
    assert.equal(apiCalls.slice(beforeSettings).filter((call) => call.path.includes("/vistos/") || call.path.startsWith("/api/customers/")).length, 0, "Opening settings/diagnostics must not fetch or trigger source work");
    await section(page, width, "companies"); await page.locator(".customer-directory-table").waitFor();
    assert.equal(await page.locator(".customer-directory .mobile-record-toggle,.customer-directory .mobile-pager").count(), 0, "The shared mobile layer must not add another detail/pager on remount");
    assert.equal(await page.locator(".customer-directory-table.mobile-records").count(), 0);
    await layout(page, width);
    const previousUrl = page.url();
    await page.goto(origin + "/vistos?page=2&pageSize=8#customer-smoke-anchor");
    await page.waitForURL(origin + "/zakaznici?page=2&pageSize=8#customer-smoke-anchor");
    await page.locator(".customer-directory-table").waitFor();
    assert.equal(await page.locator(".customer-directory-record").count(), 8);
    assert.ok(apiCalls.some((call) => call.path === "/api/customers/companies" && new URLSearchParams(call.search).get("page") === "2"));
    await page.goBack(); await page.waitForURL(previousUrl); await page.locator(".customer-directory-table").waitFor();
    results.push({ width, canonicalRoutes: true, realCss: true, legacyQueryAndHash: true, replacementHistory: true, settingsWithoutSourceReads: true, cachedReturnKeepsOwnMobileUi: true, companyMetrics });
    await context.close();

    const deniedContext = await contextFor(width, deniedUser), deniedPage = await deniedContext.newPage(); collectErrors(deniedPage);
    const beforeDenied = apiCalls.length;
    await deniedPage.goto(origin + "/zakaznici/kontakty");
    await deniedPage.waitForFunction(() => document.title.startsWith("Bez oprávnění"));
    assert.ok((await deniedPage.locator("#app").textContent()).includes("Nemáte oprávnění"));
    assert.equal(await deniedPage.locator("[data-customer-directory]").count(), 0);
    await deniedPage.waitForLoadState("networkidle");
    assert.equal(apiCalls.slice(beforeDenied).filter((call) => call.path.startsWith("/api/customers/")).length, 0, "Forbidden user must not request directory data");
    results.push({ width, deniedCurrentUser: true, noForbiddenDirectoryRead: true });
    await deniedContext.close();
  }
  assert.deepEqual(mutations, []); assert.deepEqual(scriptErrors, []); assert.deepEqual(serverErrors, []); assert.deepEqual(missingAssets, []);
  const report = { synthetic: true, productionVerified: false, browser: browser.version(), dist, externalTrafficBlocked: true, blockedOrigins: [...blockedOrigins], externalFontRenderingVerified: false, results };
  await writeFile(path.join(output, "app-results.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
