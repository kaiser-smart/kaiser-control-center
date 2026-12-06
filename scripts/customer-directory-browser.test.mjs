// Real component and CSS, synthetic identities/data, loopback-only browser traffic.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = process.env.CUSTOMER_DIRECTORY_TEST_OUTPUT || "/tmp/customer-directory-ui-proof";
const html = `<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/src/customer-directory.css"><style>:root{--ink:#202821;--muted:#657164;--line:#dfe5dc;--card:#fff;--surface:#fbfcf8;--kaiser-green:#75bd25;--kaiser-green-dark:#3f7416}*{box-sizing:border-box}body{margin:0;padding:16px;font:16px/1.5 sans-serif;background:#f6f7f3}main{max-width:1280px;margin:auto}nav.fixture-nav{display:flex;gap:16px;margin-bottom:16px}</style>
<main class="module-theme-scope customer-directory-page"><nav class="fixture-nav"><a href="/zakaznici/firmy" data-link>Firmy</a><a href="/zakaznici/kontakty" data-link>Kontakty</a></nav><div id="directory"></div></main>
<script type="module">
import {customerDirectorySection,mountCustomerDirectory} from '/src/components/CustomerDirectory.js';
const app=document.querySelector('#directory');let user={id:'synthetic-directory-user',role:'kancelar',active:true};
const apiJson=async(url,options)=>{const response=await fetch(url,options),payload=await response.json();if(!response.ok)throw Object.assign(new Error('Fixture error'),{status:response.status,payload});return payload;};
function render(){app.innerHTML=customerDirectorySection(location.pathname.endsWith('/kontakty')?'contacts':'companies');mount();}
function mount(){mountCustomerDirectory(app,{apiJson,user,navigate:go});}
function go(url){history.pushState({},'',url);render();}
window.fixtureGo=go;window.fixtureUser=(change)=>{user={...user,...change};mount();};window.fixtureRemount=render;
document.addEventListener('click',event=>{const link=event.target.closest('a[data-link]');if(link){event.preventDefault();go(link.getAttribute('href'));}});window.addEventListener('popstate',render);render();
</script></html>`;

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname.startsWith("/zakaznici")) { response.setHeader("Content-Type", "text/html"); response.end(html); return; }
  const file = path.resolve(repo, "." + url.pathname);
  if (!file.startsWith(repo + "/src/")) { response.writeHead(404); response.end(); return; }
  try { response.setHeader("Content-Type", file.endsWith(".css") ? "text/css" : "text/javascript"); response.end(await readFile(file)); }
  catch { response.writeHead(404); response.end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const source = { provider: "vistos", entity: "DirectoryWithBranch", mode: "live", loadedAt: "2026-12-06T09:00:00Z", countVerified: true, orderVerified: true, filterVerified: true };
const company = (id) => ({ id: String(id), name: id === 1 ? 'Syntetická firma <img src=x onerror="alert(1)">' : `Syntetická firma ${id}`, shortName: null, ico: "12345678", vatId: null, address: { street: "Dlouhá testovací adresa ".repeat(4), city: "Žďár", postalCode: "12345" }, email: "fixture@example.test", billingEmail: null, phone: null, parent: { state: "missing", id: null, name: null }, createdAt: "2026-01-02T03:04:05", modifiedAt: null });
const contacts = [
  { id: "101", displayName: "Syntetický kontakt", firstName: "Syntetický", lastName: "kontakt", email: "kontakt@example.test", phone: null, company: { id: "1", name: "Subjekt podle Vistosu", state: "source_reference", targetTypeVerified: false }, status: { id: null, name: "Aktivní", state: "missing" }, leftCompany: null },
  { id: "102", displayName: null, firstName: null, lastName: null, email: null, phone: null, company: { id: null, name: "NEDOLOŽENÁ FIRMA", state: "conflict" }, status: { state: "missing" }, leftCompany: null }
];
function payload(url, empty = false) {
  const isContact = url.pathname.endsWith("/contacts"), page = Number(url.searchParams.get("page")), pageSize = Number(url.searchParams.get("pageSize"));
  let all = isContact ? contacts : Array.from({ length: 60 }, (_, index) => company(index + 1));
  if (url.searchParams.has("id")) all = all.filter((row) => row.id === url.searchParams.get("id"));
  if (url.searchParams.has("companyId")) all = all.filter((row) => row.company?.id === url.searchParams.get("companyId"));
  if (empty) all = [];
  const rows = all.slice((page - 1) * pageSize, page * pageSize);
  return { status: all.length ? "ready" : "empty", readOnly: true, rows, pagination: { page, pageSize, total: all.length, returned: rows.length, hasPrevious: page > 1, hasNext: page * pageSize < all.length }, source: { ...source, entity: isContact ? "Contact" : "DirectoryWithBranch" }, capabilities: { write: false, globalSearch: false } };
}

let browser;
const errors = [], checks = [];
async function waitForFixture(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "The delayed synthetic request did not start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
try {
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
  for (const width of [320, 375, 430, 768, 1024, 1440]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
    await context.addInitScript(() => {
      Storage.prototype.setItem = () => { throw new Error("Directory must not persist browser data"); };
      indexedDB.open = () => { throw new Error("Directory must not open a browser database"); };
    });
    const calls = [], blocked = [];
    let failure = { status: 403, code: "permission_denied" }, empty = false, releaseSlow = null, slowNext = false;
    await context.route("**/*", async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) { blocked.push(url.origin); return route.abort(); }
      if (!url.pathname.startsWith("/api/")) return route.continue();
      assert.equal(request.method(), "GET", "Directory must never mutate on viewing or navigating");
      assert.ok(["/api/customers/companies", "/api/customers/contacts"].includes(url.pathname), "No background sync/audit requests");
      calls.push(url.pathname + url.search);
      const body = payload(url, empty), error = failure;
      if (slowNext) { slowNext = false; await new Promise((resolve) => { releaseSlow = resolve; }); }
      return route.fulfill({ status: error?.status || 200, json: error ? { status: "blocked", code: error.code, error: "raw internal text must not appear", rows: [] } : body });
    });
    const page = await context.newPage(); page.setDefaultTimeout(10000); page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin + "/zakaznici");
    await page.getByRole("alert").waitFor();
    assert.ok((await page.getByRole("alert").textContent()).includes("nemáte přístup"));
    assert.equal(await page.locator(".customer-directory-table,.customer-directory-source").count(), 0);
    assert.equal((await page.locator("body").textContent()).includes("raw internal"), false);
    failure = null; slowNext = true;
    await page.getByRole("button", { name: "Zkusit načtení znovu", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-customer-refresh]')?.disabled);
    await waitForFixture(() => releaseSlow);
    assert.equal(await page.locator("[data-customer-refresh]").getAttribute("data-ui-action-state"), "busy");
    const refreshCalls = calls.length;
    await page.locator("[data-customer-refresh]").evaluate((button) => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.equal(calls.length, refreshCalls);
    releaseSlow(); releaseSlow = null;
    await page.locator(".customer-directory-table").waitFor();
    assert.equal(Number(new URL(calls.at(-1), origin).searchParams.get("pageSize")), width <= 720 ? 8 : 25);
    assert.equal(await page.locator(".customer-directory img").count(), 0);
    assert.ok((await page.locator(".customer-directory").textContent()).includes("<img src=x"));
    assert.ok((await page.locator(".customer-directory-source").textContent()).includes("Vistos"));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    const beforeFilter = calls.length;
    await page.getByLabel("Filtr aktuální stránky", { exact: true }).fill("NEEXISTUJÍCÍ");
    await page.getByRole("heading", { name: "Na této stránce není shoda" }).waitFor();
    assert.equal(calls.length, beforeFilter, "A page filter must not claim to query the whole source");
    await page.getByRole("button", { name: "Vymazat filtr stránky" }).click();
    await page.getByRole("button", { name: /Podrobnosti firmy Syntetická firma/ }).first().click();
    assert.equal(await page.locator(".customer-directory-detail-row").first().getAttribute("hidden"), null);
    assert.ok((await page.locator(".customer-directory-detail-row").first().textContent()).includes("2026-01-02 03:04:05"), "Unzoned source times stay unzoned");
    const beforeRemount = calls.length;
    await page.evaluate(() => window.fixtureRemount());
    assert.equal(await page.locator(".customer-directory-detail-row").first().getAttribute("hidden"), null);
    assert.equal(calls.length, beforeRemount, "An unrelated app render must preserve the read view without another request");
    await page.screenshot({ path: path.join(output, `companies-${width}.png`) });
    await page.getByRole("link", { name: "Načíst ověřený detail firmy" }).first().click();
    await page.getByRole("heading", { name: "Detail firmy", exact: true }).waitFor();
    await page.locator(".customer-directory-table").waitFor();
    assert.equal(new URL(calls.at(-1), origin).searchParams.get("id"), "1");
    await page.getByRole("link", { name: "Kontakty tohoto subjektu" }).click();
    await page.locator(".customer-directory-table").waitFor();
    assert.equal(new URL(calls.at(-1), origin).searchParams.get("companyId"), "1");
    assert.equal(await page.locator(".customer-directory-record").count(), 1);
    await page.getByRole("link", { name: "Ověřit propojený subjekt" }).click();
    await page.locator(".customer-directory-table").waitFor();
    assert.equal(new URL(calls.at(-1), origin).searchParams.get("id"), "1");
    await page.getByRole("link", { name: "Kontakty", exact: true }).click();
    await page.locator(".customer-directory-table").waitFor();
    assert.equal((await page.locator(".customer-directory").textContent()).includes("NEDOLOŽENÁ FIRMA"), false);
    assert.equal((await page.locator(".customer-directory").textContent()).includes("Aktivní"), false);
    await page.getByRole("button", { name: /Podrobnosti kontaktu Syntetický/ }).click();
    assert.ok((await page.locator(".customer-directory-detail-row").first().textContent()).includes("Stav není uvedený"));
    await page.screenshot({ path: path.join(output, `contacts-${width}.png`) });
    await page.getByRole("link", { name: "Firmy", exact: true }).click();
    await page.locator(".customer-directory-table").waitFor();
    await page.getByLabel("Počet záznamů na stránce").selectOption("50");
    await page.waitForFunction(() => document.querySelectorAll('.customer-directory-record').length === 50);
    assert.equal(new URL(calls.at(-1), origin).searchParams.get("pageSize"), "50");
    await page.getByRole("button", { name: "Další stránka", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.customer-directory-pagination span')?.textContent === 'Strana 2 z 2');
    assert.equal(await page.locator(".customer-directory-record").count(), 10);
    failure = { status: 409, code: "customer_page_out_of_range" };
    await page.getByRole("button", { name: "Obnovit seznam", exact: true }).click();
    await page.getByRole("button", { name: "Otevřít první stránku" }).waitFor();
    assert.equal(await page.locator(".customer-directory-table").count(), 0);
    failure = null;
    await page.getByRole("button", { name: "Otevřít první stránku" }).click();
    await page.locator(".customer-directory-table").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("page"), "1");
    failure = { status: 429, code: "vistos_request_budget_exhausted" };
    await page.getByRole("button", { name: "Obnovit seznam", exact: true }).click();
    await page.getByRole("alert").waitFor();
    assert.ok((await page.getByRole("alert").textContent()).includes("limitu požadavků"));
    failure = null; empty = true;
    await page.getByRole("button", { name: "Zkusit načtení znovu", exact: true }).click();
    await page.getByRole("heading", { name: "Seznam firem je prázdný" }).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);
    empty = false; slowNext = true;
    await page.getByRole("button", { name: "Obnovit seznam", exact: true }).click();
    await waitForFixture(() => releaseSlow);
    await page.getByRole("link", { name: "Kontakty", exact: true }).click();
    await page.locator(".customer-directory-table").waitFor();
    releaseSlow(); releaseSlow = null; await page.waitForLoadState("networkidle");
    assert.equal(await page.locator("[data-customer-directory]").getAttribute("data-customer-directory"), "contacts");
    assert.equal((await page.locator(".customer-directory").textContent()).includes("Syntetická firma <img"), false);
    // Same DOM, changed deny-list: old rows must clear and cannot be reused.
    failure = { status: 403, code: "permission_denied" };
    const beforeIdentity = calls.length;
    await page.evaluate(() => window.fixtureUser({ deniedModules: ['vistos'] }));
    await page.getByRole("alert").waitFor();
    assert.equal(await page.locator(".customer-directory-table").count(), 0);
    assert.ok(calls.length > beforeIdentity);
    assert.deepEqual(blocked, []);
    checks.push({ width, errorAndEmptyDistinct: true, busyAndDoubleClickGuard: true, escaping: true, localFilter: true, exactDetailAndRelations: true, paging: true, pageOutOfRangeRecovery: true, rateLimit: true, staleResponseIgnored: true, identityReset: true, noExternalEffects: true });
    await context.close();
  }
  assert.deepEqual(errors, []);
  await writeFile(path.join(output, "results.json"), JSON.stringify({ synthetic: true, productionVerified: false, checks }, null, 2));
  console.log(JSON.stringify({ synthetic: true, productionVerified: false, checks }));
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
