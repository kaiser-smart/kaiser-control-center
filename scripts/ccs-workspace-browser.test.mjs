import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const playwright = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const engine = process.env.CCS_TEST_BROWSER || 'chromium';
assert.ok(['chromium', 'webkit'].includes(engine));
const outputDir = resolve(process.env.CCS_TEST_OUTPUT || join(process.env.FUEL_IDENTITIES_TEST_OUTPUT || join(tmpdir(), 'fuel-ui-proof', engine), 'ccs'));
const files = new Map([
  ['/component.js', new URL('../src/components/CcsFuel.js', import.meta.url)],
  ['/component.css', new URL('../src/ccs-fuel.css', import.meta.url)]
]);
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (request.method !== 'GET') { response.writeHead(405); response.end(); return; }
  try {
    if (files.has(url.pathname)) {
      response.writeHead(200, { 'Content-Type': url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript' });
      response.end(await readFile(files.get(url.pathname))); return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/component.css"><style>body{margin:12px;font-family:Arial,sans-serif}*{box-sizing:border-box}</style><main></main><script type="module">import {ccsFuelMarkup,mountCcsFuel} from '/component.js';document.querySelector('main').innerHTML=ccsFuelMarkup();await mountCcsFuel(document.querySelector('[data-ccs-root]'),{canManage:${url.searchParams.get('restricted') !== '1'},canExport:true});document.documentElement.dataset.ready='true';</script>`);
  } catch { response.writeHead(500); response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await playwright[engine].launch({ headless: true, ...(engine === 'chromium' && process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
const page = await context.newPage(); page.setDefaultTimeout(12000);
const scriptErrors = [], posts = [];
let failReports = false, denyReads = false, denyCsv = false, restricted = false, reports = 0;
let correctionResponseGate = null;
page.on('pageerror', error => scriptErrors.push(error.message));
await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
const base = { account: 'D000001', day: '2026-11-25', localTime: '2026-11-25T10:42:00', utcTime: '2026-11-25T09:42:00Z', timezoneVerified: true,
  plate: '1AB2345', cardDisplay: '•••• 0001', product: 'Nafta', merchant: 'Synthetic station', currency: 'CZK', quantityMicros: 10000000,
  unit: 'l', unitVerified: true, vehicle_id: 'vistos-test-1', driver_id: null, vehicleIdentity: { status: 'matched', targetId: 'vistos-test-1' },
  personIdentity: { status: 'unmatched' }, personalDataVisible: true, source_row: 2, invoiceId: null,
  updated_at: '2026-12-15T10:00:00.000Z', source: { Produkt: 'Nafta', Jmeno: 'SyntheticPrivatePerson', Poznámka: 'SyntheticPrivateNote' } };
const original = { ...base, id: 'a'.repeat(64) + ':2', export_hash: 'a'.repeat(64), gross_minor: 36300, netMinor: 30000, vatMinor: 6300, state: 'accepted', reason: 'stage_new' };
const correction = { ...base, id: 'b'.repeat(64) + ':2', export_hash: 'b'.repeat(64), gross_minor: 48400, netMinor: 40000, vatMinor: 8400, state: 'review', reason: 'review_source_correction' };
const visible = row => restricted ? { ...row, driver_id: undefined, source: { Produkt: 'Nafta' }, personalDataVisible: false, personIdentity: { status: 'restricted' } } : row;
await page.route('**/api/ccs*', async route => {
  if (route.request().method() === 'GET' && (denyReads || (denyCsv && new URL(route.request().url()).searchParams.get('view') === 'csv'))) return route.fulfill({ status: 403, json: { error: 'Přístup byl odebrán.' } });
  if (route.request().method() === 'POST') {
    const body = route.request().postDataJSON(); posts.push(body);
    if (body.action === 'assign') {
      const row = body.id === original.id ? original : correction;
      if (Object.hasOwn(body, 'driverId')) { row.driver_id = body.driverId; row.personIdentity = { status: 'confirmed', targetId: body.driverId }; }
      row.updated_at = '2026-12-15T10:01:00.000Z';
      return route.fulfill({ json: row });
    }
    if (body.action === 'replace') { original.state = 'duplicate'; correction.state = 'accepted'; correction.reason = 'confirmed_source_correction'; return route.fulfill({ json: correction }); }
    return route.fulfill({ json: { requested: true, alreadyCompleted: false, status: 'queued' } });
  }
  const params = new URL(route.request().url()).searchParams, view = params.get('view');
  if (view === 'status') return route.fulfill({ json: { sourceConnected: true, sourceConfigured: true, lastSuccess: '2026-12-15T09:00:00Z', storageReady: true,
    scheduler: { frequency: 'monthly', healthy: true, verifiedRecent: true, nextRun: '2027-01-05T07:00:00Z', lastSeen: '2026-12-15T09:00:00Z' }, jobs: [],
    completedPeriods: [{ from_date: '2026-11-01', to_date: '2026-11-30', completed_at: '2026-12-15T09:00:00Z', job_id: 'synthetic-completed-month', file_hash: 'b'.repeat(64) }] } });
  if (view === 'options') return route.fulfill({ json: { vehicles: restricted ? [] : [{ id: 'vistos-test-1', plate: '1AB2345' }], drivers: restricted ? [] : [{ id: 'person-1', name: 'Synthetic employee' }] } });
  if (view === 'detail') return route.fulfill({ json: visible(params.get('id') === original.id ? original : correction) });
  if (view === 'correction') {
    if (correctionResponseGate) await correctionResponseGate;
    return route.fulfill({ json: { correction, candidates: [original], canReplace: true } });
  }
  if (view === 'csv') return route.fulfill({ contentType: 'text/csv', body: 'ID;Datum;Celkem\r\nsynthetic;2026-11-25;484' });
  reports++;
  if (failReports) return route.fulfill({ status: 503, json: { error: 'Syntetický výpadek evidence.' } });
  const accepted = [original, correction].filter(row => row.state === 'accepted');
  return route.fulfill({ json: { rows: [original, correction].map(visible), total: 2, nextOffset: null, pendingReview: correction.state === 'review' ? 1 : 0,
    totals: [{ currency: 'CZK', count: accepted.length, grossMinor: accepted.reduce((sum, row) => sum + row.gross_minor, 0), netMinor: accepted.reduce((sum, row) => sum + row.netMinor, 0), vatMinor: accepted.reduce((sum, row) => sum + row.vatMinor, 0) }],
    groups: { months: [], vehicles: [], drivers: restricted ? [] : [{ key: 'SyntheticPrivatePerson', currency: 'CZK', grossMinor: 36300 }] }, personalDataVisible: !restricted,
    consumption: { reason: 'Nákup není měřená spotřeba.' } } });
});
async function openedDetail(row) {
  const dialog = page.locator('[data-ccs-dialog][open]');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await dialog.locator('code').textContent(), row.export_hash, 'The visible detail must belong to the requested source row');
  return dialog;
}
async function openDetail(row) {
  await page.locator(`[data-ccs-detail="${row.id}"]`).click();
  return openedDetail(row);
}
try {
  await page.clock.install({ time: new Date('2026-12-15T12:00:00Z') });
  await page.goto(origin);
  await page.waitForSelector('html[data-ready=true]');
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `CCS layout overflow at ${width}px`);
  }
  await openDetail(original);
  await page.locator('[data-ccs-resolve] [name=driverId]').selectOption('person-1');
  await page.locator('[data-ccs-resolve] [name=evidence]').fill('Synthetic person-only confirmation');
  await page.locator('[data-ccs-resolve] button[type=submit]').click();
  await page.waitForFunction(() => !document.querySelector('[data-ccs-dialog]').open);
  assert.equal(posts[0].action, 'assign'); assert.equal(posts[0].driverId, 'person-1');
  assert.equal(Object.hasOwn(posts[0], 'vehicleId'), false, 'person-only UI must not promote the automatic vehicle');
  let releaseCorrection;
  correctionResponseGate = new Promise(resolve => { releaseCorrection = resolve; });
  const correctionRequested = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === '/api/ccs' && url.searchParams.get('view') === 'correction' && url.searchParams.get('id') === correction.id;
  });
  let closedWhileLoading;
  try {
    await page.locator(`[data-ccs-detail="${correction.id}"]`).click();
    await correctionRequested;
    closedWhileLoading = await page.locator('[data-ccs-dialog]').evaluate(dialog => !dialog.open);
  } finally { releaseCorrection(); correctionResponseGate = null; }
  assert.equal(closedWhileLoading, true, 'A pending correction preview must not reopen the previous assignment form');
  const correctionDialog = await openedDetail(correction);
  assert.equal(await correctionDialog.locator('[data-ccs-resolve] [name=action]').inputValue(), 'replace');
  assert.equal(await page.locator('[data-ccs-resolve] option[value=accept_new]').count(), 0);
  assert.match(await page.locator('[data-ccs-replacement-preview]').innerText(), /363/);
  assert.match(await page.locator('[data-ccs-replacement-preview]').innerText(), /484/);
  await page.locator('[data-ccs-resolve] [name=evidence]').fill('Synthetic corrected provider receipt');
  await page.locator('[data-ccs-resolve] button[type=submit]').click();
  await page.waitForFunction(() => !document.querySelector('[data-ccs-dialog]').open);
  const replacement = posts.find(body => body.action === 'replace');
  assert.equal(replacement.expectedUpdatedAt, correction.updated_at);
  assert.equal(replacement.expectedTargetUpdatedAt, original.updated_at); assert.ok(replacement.requestId);
  await page.locator('summary', { hasText: 'Prověřit změnu uzavřeného měsíce' }).click();
  const revision = page.locator('[data-ccs-revision]');
  await revision.locator('[name=evidence]').fill('Synthetic provider correction notice');
  const before = reports;
  const refreshed = page.waitForResponse(response => { const url = new URL(response.url()); return url.pathname === '/api/ccs' && !url.searchParams.get('view'); });
  await page.clock.runFor(31000); await refreshed;
  assert.ok(reports > before, 'open CCS page must refresh through read calls');
  assert.equal(await revision.locator('[name=evidence]').inputValue(), 'Synthetic provider correction notice');
  assert.equal(posts.filter(body => body.action === 'sync').length, 0, 'read refresh must not launch source import');
  await revision.locator('button[type=submit]').click();
  await page.waitForFunction(() => document.querySelector('[data-ccs-error]').textContent.includes('Kontrola je ve frontě'));
  const request = posts.find(body => body.action === 'revise_period');
  assert.equal(request.from, '2026-11-01'); assert.equal(request.to, '2026-11-30');
  assert.equal(request.expectedJobId, 'synthetic-completed-month'); assert.equal(request.expectedFileHash, 'b'.repeat(64)); assert.ok(request.requestId);
  failReports = true; await page.clock.runFor(31000);
  await page.waitForFunction(() => document.querySelector('[data-ccs-freshness]').textContent.includes('poslední načtené údaje'));
  assert.equal(await page.locator('[data-ccs-table] tbody tr').count(), 2);
  await openDetail(original);
  assert.ok((await page.locator('[data-ccs-dialog]').innerText()).includes('SyntheticPrivatePerson'));
  failReports = false; restricted = true; await page.clock.runFor(31000);
  await page.waitForFunction(() => !document.querySelector('[data-ccs-dialog]').open && !document.querySelector('[data-ccs-dialog]').hasChildNodes());
  assert.equal(await page.locator('[name=driver]').isVisible(), false);
  assert.ok(!(await page.locator('body').innerText()).includes('SyntheticPrivatePerson'));
  denyReads = true; await page.clock.runFor(31000);
  await page.waitForFunction(() => document.querySelector('[data-ccs-table]').textContent === '');
  assert.ok(!(await page.locator('body').innerText()).includes('SyntheticPrivatePerson'));
  failReports = false; denyReads = false; restricted = true;
  await page.goto(origin + '?restricted=1');
  await page.waitForSelector('html[data-ready=true]');
  assert.equal(await page.locator('[name=driver]').isVisible(), false);
  assert.equal(await page.locator('[data-ccs-revision]').count(), 0);
  assert.ok(!(await page.locator('[data-ccs-analytics]').innerText()).includes('řidičů'));
  await openDetail(original);
  assert.ok(!(await page.locator('[data-ccs-dialog]').innerText()).includes('SyntheticPrivate'));
  assert.equal(await page.locator('[data-ccs-resolve]').count(), 0);
  restricted = false;
  await page.goto(origin);
  await page.waitForSelector('html[data-ready=true]');
  await openDetail(original);
  assert.ok((await page.locator('[data-ccs-dialog]').innerText()).includes('SyntheticPrivatePerson'));
  await page.getByRole('button', { name: 'Zavřít detail' }).click();
  denyReads = true;
  await page.locator('[data-ccs-refresh]').click();
  await page.waitForFunction(() => document.querySelector('[data-ccs-table]').textContent === '');
  assert.ok(!(await page.locator('body').textContent()).includes('SyntheticPrivate'), 'A manual 403 must clear closed detail and personal groups without waiting for the timer');
  assert.equal(await page.locator('[data-ccs-refresh]').isDisabled(), true);
  denyReads = false;
  await page.goto(origin);
  await page.waitForSelector('html[data-ready=true]');
  denyCsv = true;
  await page.locator('[data-ccs-export]').click();
  await page.waitForFunction(() => document.querySelector('[data-ccs-table]').textContent === '');
  assert.ok(!(await page.locator('body').textContent()).includes('SyntheticPrivate'), 'CSV permission loss must also clear the prior projection');
  assert.deepEqual(scriptErrors, []);
  console.log(`PASS CCS ${engine}: 4 widths, separate person confirmation, delayed correction preview, correction comparison, revision baseline, safe read refresh, preserved draft, stale-data notice and timer/manual/export permission-loss clearing`);
} catch (error) {
  try {
    const geometry = await page.evaluate(() => {
      const describe = element => element.tagName.toLowerCase() + (element.id ? '#' + element.id : '') + [...element.classList].map(name => '.' + name).join('') + (element.getAttribute('name') ? `[name=${element.getAttribute('name')}]` : '');
      return {
        viewport: { width: innerWidth, height: innerHeight }, documentWidth: document.documentElement.scrollWidth,
        dialog: { open: document.querySelector('[data-ccs-dialog]')?.open, sourceHash: document.querySelector('[data-ccs-dialog] code')?.textContent, action: document.querySelector('[data-ccs-resolve] [name=action]')?.value },
        overflowing: [...document.querySelectorAll('body *')].filter(element => {
          const box = element.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && (box.right > innerWidth + 1 || box.left < -1 || element.scrollWidth > element.clientWidth + 1);
        }).slice(0, 80).map(element => {
          const box = element.getBoundingClientRect(), style = getComputedStyle(element);
          return { element: describe(element), parent: describe(element.parentElement), text: element.textContent.trim().slice(0, 120),
            left: box.left, right: box.right, width: box.width, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
            display: style.display, minWidth: style.minWidth, maxWidth: style.maxWidth, flexWrap: style.flexWrap, gridTemplateColumns: style.gridTemplateColumns, overflowX: style.overflowX };
        })
      };
    });
    console.error('CCS failure geometry:', JSON.stringify(geometry));
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(outputDir, 'failure.json'), JSON.stringify({ engine, error: error.stack || error.message, scriptErrors, ...geometry }, null, 2));
    await page.screenshot({ path: join(outputDir, 'failure.png'), fullPage: true, animations: 'disabled', timeout: 5000 });
    console.error(`CCS failure artifacts: ${outputDir}`);
  } catch (diagnosticError) { console.error('CCS failure diagnostics could not be completed:', diagnosticError.message); }
  throw error;
} finally {
  await context.close(); await browser.close(); await new Promise(resolve => server.close(resolve));
}
