// Actual component and CSS, synthetic identities, isolated loopback API only.
// PLAYWRIGHT_MODULE_PATH and PLAYWRIGHT_EXECUTABLE_PATH may select an installed runtime.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const modulePath = process.env.PLAYWRIGHT_MODULE_PATH || (process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES ? path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES, 'playwright') : 'playwright');
const browserEngine = process.env.BROWSER_ENGINE || 'chromium';
if (!['chromium', 'webkit'].includes(browserEngine)) throw new Error('Unsupported BROWSER_ENGINE');
const engine = require(modulePath)[browserEngine];
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.FUEL_IDENTITIES_TEST_OUTPUT || `/tmp/fuel-identities-ui-proof-${browserEngine}`;
const clone = value => structuredClone(value);
const html = `<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Syntetický test přidělení</title><link rel="stylesheet" href="/src/fuel-identities.css">
<style>body{margin:0;padding:16px;background:#f7f8f6}main{max-width:1180px;margin:auto}</style><main></main>
<script type="module">
import {fuelIdentityAssignmentsMarkup,mountFuelIdentityAssignments} from '/src/components/FuelIdentityAssignments.js';
document.querySelector('main').innerHTML=fuelIdentityAssignmentsMarkup({view:new URL(location.href).searchParams.get('view')||'assignments'});
window.fixtureChanges=0;document.addEventListener('fuel-identities-changed',()=>window.fixtureChanges++);
window.fixtureMount=()=>mountFuelIdentityAssignments(document.querySelector('[data-fuel-identities-root]'));
window.fixtureController=window.fixtureMount();window.fixtureReady=window.fixtureController.ready;
</script></html>`;
const files = new Map([
  ['/src/components/FuelIdentityAssignments.js', ['src/components/FuelIdentityAssignments.js', 'text/javascript']],
  ['/src/fuel-identities.css', ['src/fuel-identities.css', 'text/css']]
]);
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/') { response.setHeader('Content-Type', 'text/html'); response.end(html); return; }
  const file = files.get(url.pathname);
  if (!file) { response.writeHead(404); response.end(); return; }
  response.setHeader('Content-Type', file[1]);
  response.end(await readFile(path.join(repo, file[0])));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

function fixture() {
  return {
    sources: [
      { source: 'orwii', accountId: 'fixture-orwii-account', configured: true },
      { source: 'ccs', accountId: 'fixture-ccs-account', configured: true }
    ],
    assignments: {
      orwii: { available: true, assignments: [], scopeVersion: 0, reason: null },
      ccs: { available: true, assignments: [], scopeVersion: 0, reason: null }
    },
    candidates: {
      vehicles: [{ id: 'vistos-fixture-tractor', source: 'vistos', plate: '1A1 0000', name: 'Syntetický stroj bez GPS <img src=x onerror="window.fixtureXss=1">', hasTcars: false, status: 'active' }],
      persons: [{ id: 'fixture-former-employee', name: 'Syntetický bývalý zaměstnanec', status: 'former', source: 'employees' }],
      vehiclesReady: true, personsReady: true, includesFormerEmployees: true
    }
  };
}
function proposalRows(data) {
  return [
    { key: 'vehicle:fixture-vehicle', source: 'orwii', accountId: data.sources[0].accountId, targetType: 'vehicle', system: 'orwii_vehicle_id', externalKey: 'fixture-vehicle', sourceName: 'Návrh <img src=x onerror="window.fixtureXss=1">', licensePlate: '1A1 0000', transactionCount: 7, observedFrom: '2021-01-02T03:04:05Z', observedTo: '2026-12-01T04:05:06Z', quantityByProduct: [{ product: 'Nafta', unit: 'l', quantity: 124.5, count: 7 }], reviewStatus: 'needs_evidence', reasons: ['source_labels_changed_over_time'], candidates: clone(data.candidates.vehicles), candidateCount: 1, suggestedTargetId: data.candidates.vehicles[0].id, canCreateAssignment: true },
    { key: 'person:fixture-person', source: 'orwii', accountId: data.sources[0].accountId, targetType: 'person', system: 'orwii_driver_id', externalKey: 'fixture-person', sourceName: 'Syntetická osoba', transactionCount: 4, observedFrom: null, observedTo: null, quantityByProduct: [], reviewStatus: 'conflict', reasons: [], candidates: clone(data.candidates.persons), suggestedTargetId: null, canCreateAssignment: true },
    { key: 'person:missing', source: 'orwii', accountId: data.sources[0].accountId, targetType: 'person', system: '', externalKey: '', sourceName: '', transactionCount: 2, reviewStatus: 'missing_identity', candidates: [], canCreateAssignment: false }
  ];
}
function decision(model, input) {
  const action = input.decisionAction || input.action;
  let before = null, after;
  if (action === 'create') {
    after = { source: input.source, accountId: input.accountId, system: input.system,
      externalKey: input.system.endsWith('_chip') ? input.externalKey.toLowerCase().replace(/[^a-z0-9]/g, '') : input.externalKey,
      targetType: input.targetType, targetId: input.targetId, validFrom: new Date(input.validFrom).toISOString(), validTo: input.validTo ? new Date(input.validTo).toISOString() : null,
      evidenceId: input.evidenceId, status: 'confirmed', version: 1 };
  } else {
    before = clone(Object.values(model.data.assignments).flatMap(item => item.assignments).find(row => row.id === input.id));
    assert.ok(before, 'Only synthetic assignments may be edited');
    assert.equal(input.expectedVersion, before.version, 'Close and revoke require the current version');
    after = { ...before, version: before.version + 1, ...(action === 'close' ? { validTo: new Date(input.validTo).toISOString() } : { status: 'revoked' }) };
  }
  return { action, before, after, assignment: after, scopeVersion: model.data.assignments[after.source].scopeVersion,
    affected: { count: 7, products: [{ product: 'Nafta', unit: 'l', count: 6, quantity: 124.5 }, { product: 'Neověřený produkt', unit: 'unverified', count: 1, quantity: null }], legacyAssignedCount: 2, conflictedCount: model.conflicts ? 1 : 0, sourceRowsWillBeWritten: 0 },
    previewToken: 'a'.repeat(64), sourceFingerprint: 'b'.repeat(64), canConfirm: model.canConfirm,
    overlaps: model.overlaps ? [{ id: 'fixture-overlap', targetId: 'vistos-fixture-tractor', validFrom: after.validFrom, validTo: null }] : [], conflicts: model.conflicts ? [{ id: 'fixture-conflicted-fuel', targetType: 'vehicle', candidateTargetIds: ['vistos-fixture-tractor', 'vistos-fixture-other'], reasons: ['conflicting_confirmed_identifiers'] }] : [], sourceRowsWillBeWritten: 0 };
}

let browser;
const contexts = [], checks = [], errors = [], forbiddenRequests = [];
async function waitFor(predicate, message = 'Expected synthetic request did not complete') {
  const deadline = Date.now() + 7000;
  while (!predicate()) { assert.ok(Date.now() < deadline, message); await new Promise(resolve => setTimeout(resolve, 10)); }
}
async function setup({ view = 'assignments', width = 1280, change } = {}) {
  const model = { data: fixture(), calls: [], canConfirm: true, overlaps: false, receipts: new Map(), writes: 0, failGet: null, failReadback: 0, dropSaveReply: false, slowPreview: false, releasePreview: null };
  model.proposals = proposalRows(model.data);
  change?.(model);
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
  contexts.push(context);
  await context.addInitScript(() => {
    Storage.prototype.setItem = () => { throw new Error('Identity management must not persist personal data in browser storage'); };
    indexedDB.open = () => { throw new Error('Identity management must not open browser databases'); };
  });
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { forbiddenRequests.push(request.url()); await route.abort(); return; }
    if (!url.pathname.startsWith('/api/')) { await route.continue(); return; }
    assert.equal(url.pathname, '/api/fleet/fuel-assignments', 'Only the synthetic identity API is allowed');
    const body = request.method() === 'POST' ? request.postDataJSON() : null;
    model.calls.push({ method: request.method(), query: url.search, body: clone(body) });
    if (request.method() === 'GET') {
      const error = model.failGet || (model.failReadback > 0 && model.writes ? { status: 503, code: 'fuel_identity_read_failed' } : null);
      if (model.failReadback > 0 && model.writes) model.failReadback--;
      if (error) return route.fulfill({ status: error.status, json: { code: error.code, error: 'PRIVATE RAW DATABASE VALUE must not appear' } });
      if (url.searchParams.get('view') === 'review') {
        const offset = Number(url.searchParams.get('offset')), limit = Number(url.searchParams.get('limit'));
        return route.fulfill({ json: { rows: clone(model.proposals.slice(offset, offset + limit)), pagination: { offset, limit, total: model.proposals.length, nextOffset: offset + limit < model.proposals.length ? offset + limit : null }, accountConfigured: model.data.sources[0].configured, evidenceAvailable: model.data.assignments.orwii.available, evidenceReason: model.data.assignments.orwii.reason, summary: { groups: model.proposals.length } } });
      }
      return route.fulfill({ json: clone(model.data) });
    }
    assert.equal(request.method(), 'POST');
    assert.equal(request.headers()['content-type'], 'application/json');
    if (body.action === 'preview') {
      assert.ok(['create', 'close', 'revoke'].includes(body.decisionAction));
      const result = decision(model, body);
      if (model.slowPreview) { model.slowPreview = false; await new Promise(resolve => { model.releasePreview = resolve; }); }
      return route.fulfill({ json: result });
    }
    assert.ok(['create', 'close', 'revoke'].includes(body.action));
    assert.match(body.requestId, /^fuel-ui:/);
    let receipt = model.receipts.get(body.requestId);
    if (receipt) {
      assert.deepEqual(body, receipt.input, 'An uncertain save must repeat the exact same request');
      return route.fulfill({ json: { ...receipt.result, replayed: true } });
    }
    const preview = decision(model, body), rows = model.data.assignments[preview.after.source];
    assert.equal(body.expectedScopeVersion, rows.scopeVersion);
    assert.equal(body.previewToken, 'a'.repeat(64));
    const after = { ...preview.after, id: preview.before?.id || `fixture-assignment-${model.writes + 1}` };
    if (preview.before) rows.assignments = rows.assignments.map(row => row.id === after.id ? after : row);
    else rows.assignments.push(after);
    rows.scopeVersion++;
    model.writes++;
    receipt = { input: clone(body), result: { saved: true, replayed: false, assignment: clone(after), scopeVersion: rows.scopeVersion, requestId: body.requestId } };
    model.receipts.set(body.requestId, receipt);
    if (model.dropSaveReply) { model.dropSaveReply = false; return route.abort('failed'); }
    return route.fulfill({ json: receipt.result });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${origin}/?view=${view}`);
  await page.waitForFunction(() => Boolean(window.fixtureController));
  await page.evaluate(() => window.fixtureReady);
  return { page, model, context };
}
const field = (page, name) => page.locator(`[data-fia-form] [name="${name}"]`);
const mutations = model => model.calls.filter(call => call.body && call.body.action !== 'preview');
const previews = model => model.calls.filter(call => call.body?.action === 'preview');
async function fillCreate(page, { key = 'fixture-vehicle', target = 'vistos-fixture-tractor', from = '2026-12-01T08:00:00+01:00' } = {}) {
  await field(page, 'externalKey').fill(key);
  await field(page, 'targetId').selectOption(target);
  await field(page, 'validFrom').fill(from);
  await field(page, 'evidenceId').fill('Syntetický předávací protokol 2026/001');
}
async function preview(page) {
  await page.locator('[data-fia-preview-button]').click();
  await page.locator('[data-fia-preview]').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('[data-fuel-identities-root]').getAttribute('aria-busy') === 'false');
}
async function confirm(page) {
  await page.locator('[data-fia-confirm]').click();
  await page.locator('[data-fia-success]').waitFor({ state: 'visible' });
  assert.match(await page.locator('[data-fia-success]').textContent(), /ověřené|novější změnu/);
}
async function probeSelectOverflow(page) {
  return page.evaluate(async () => {
    const select = document.querySelector('[data-fia-form] [name="targetId"]'), label = select.closest('label');
    const originalFocus = document.activeElement, originals = [label, select].map(node => node.getAttribute('style'));
    const box = node => {
      const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
      return { width: rect.width, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
        clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, display: style.display, columns: style.gridTemplateColumns,
        overflowX: style.overflowX, appearance: style.appearance };
    };
    const settled = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const results = [];
    for (const variant of ['unchanged', 'block-label', 'flex-label', 'appearance-none', 'padded-select-wrapper', 'paint-contained-label']) {
      let wrapper = null;
      try {
        if (variant === 'block-label') label.style.display = 'block';
        if (variant === 'flex-label') Object.assign(label.style, { display: 'flex', flexDirection: 'column', alignItems: 'stretch' });
        if (variant === 'appearance-none') { select.style.appearance = 'none'; select.style.webkitAppearance = 'none'; }
        if (variant === 'padded-select-wrapper') {
          wrapper = document.createElement('span');
          wrapper.style.cssText = 'display:block;overflow:hidden;padding:6px;margin:-6px';
          select.replaceWith(wrapper); wrapper.append(select);
        }
        if (variant === 'paint-contained-label') label.style.contain = 'paint';
        await settled();
        const beforeFocus = { documentWidth: document.documentElement.scrollWidth, label: box(label), select: box(select), wrapper: wrapper && box(wrapper) };
        select.focus({ preventScroll: true }); await settled();
        const style = getComputedStyle(select), rect = select.getBoundingClientRect();
        const outline = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        const clip = wrapper || (variant === 'paint-contained-label' ? label : null), clipRect = clip?.getBoundingClientRect();
        results.push({ variant, beforeFocus, documentWidth: document.documentElement.scrollWidth, label: box(label), select: box(select), wrapper: wrapper && box(wrapper),
          focus: { active: document.activeElement === select, visible: select.matches(':focus-visible'), outlineWidth: style.outlineWidth, outlineOffset: style.outlineOffset,
            outlineInsideClip: clipRect ? rect.left - outline >= clipRect.left && rect.right + outline <= clipRect.right && rect.top - outline >= clipRect.top && rect.bottom + outline <= clipRect.bottom : null } });
      } finally {
        if (wrapper) { wrapper.replaceWith(select); }
        [label, select].forEach((node, index) => originals[index] == null ? node.removeAttribute('style') : node.setAttribute('style', originals[index]));
        originalFocus?.focus({ preventScroll: true }); await settled();
      }
    }
    return results;
  });
}
async function assertFitsViewport(page, width, phase) {
  const geometry = await page.evaluate(() => {
    const viewport = innerWidth;
    return { viewport, scrollWidth: document.documentElement.scrollWidth,
      elements: [...document.querySelectorAll('body,main,.fuel-identities,.fuel-identities *')].flatMap(element => {
        const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        if (!rect.width || (rect.right <= viewport + 1 && element.scrollWidth <= element.clientWidth + 1)) return [];
        return [{ tag: element.tagName, className: element.className, name: element.getAttribute('name'),
          left: rect.left, right: rect.right, width: rect.width, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
          display: style.display, columns: style.gridTemplateColumns, minWidth: style.minWidth, maxWidth: style.maxWidth,
          overflowX: style.overflowX, overflowWrap: style.overflowWrap, whiteSpace: style.whiteSpace,
          text: element.textContent.trim().slice(0, 100) }];
      }).slice(0, 30) };
  });
  const fits = geometry.scrollWidth <= geometry.viewport + 1;
  if (!fits) {
    const name = `${phase.toLowerCase()}-${width}-overflow`;
    await writeFile(path.join(output, `${name}.json`), JSON.stringify(geometry, null, 2));
    await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true });
    const probes = await probeSelectOverflow(page);
    await writeFile(path.join(output, `${name}-probes.json`), JSON.stringify(probes, null, 2));
    console.error(`Identity overflow probes: ${JSON.stringify(probes)}`);
  }
  assert.equal(fits, true, `${phase} must fit ${width}px: ${JSON.stringify(geometry)}`);
}

try {
  await mkdir(output, { recursive: true });
  browser = await engine.launch({ headless: true, ...(browserEngine === 'chromium' && process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
  {
    const { page, model, context } = await setup();
    assert.equal(model.calls.length, 1);
    assert.equal(model.calls[0].method, 'GET');
    assert.equal(await page.locator('[name="accountId"]').count(), 0, 'Account is configuration, never an editable field');
    assert.equal(await page.locator('[data-fia-account]').textContent(), 'fixture-orwii-account');
    assert.equal(await page.evaluate(() => window.fixtureController === window.fixtureMount()), true);
    assert.equal(model.calls.length, 1, 'Mounting an already mounted root must not duplicate requests');
    await fillCreate(page, { from: '2026-12-01T08:00:00' });
    await page.locator('[data-fia-preview-button]').click();
    await page.locator('[data-fia-error]').waitFor({ state: 'visible' });
    assert.match(await page.locator('[data-fia-error]').textContent(), /pásm(?:o|em)/);
    assert.equal(previews(model).length, 0, 'An unzoned instant must not reach the API');
    await field(page, 'validFrom').fill('2026-02-30T08:00:00+01:00');
    await page.locator('[data-fia-preview-button]').click();
    await page.waitForFunction(() => !document.querySelector('[data-fia-error]').hidden);
    assert.equal(previews(model).length, 0, 'An invalid calendar date must not reach the API');
    await field(page, 'validFrom').fill('2026-12-01T08:00:00+01:00');
    await preview(page);
    assert.equal(mutations(model).length, 0, 'Preview must not confirm any binding');
    assert.equal(previews(model).at(-1).body.accountId, 'fixture-orwii-account');
    assert.equal(previews(model).at(-1).body.targetId, 'vistos-fixture-tractor', 'Vistos vehicles do not require TCars');
    assert.match(await page.locator('[data-fia-preview]').textContent(), /124,5 l/);
    assert.match(await page.locator('[data-fia-preview]').textContent(), /množství nebo jednotka nejsou ověřené/);
    await field(page, 'evidenceId').fill('Změněný syntetický předávací protokol');
    assert.equal(await page.locator('[data-fia-preview]').isVisible(), false, 'Editing evidence invalidates approval');
    model.slowPreview = true;
    await page.locator('[data-fia-preview-button]').click();
    await waitFor(() => model.releasePreview);
    await field(page, 'externalKey').fill('fixture-new-vehicle');
    model.releasePreview(); model.releasePreview = null;
    await page.waitForFunction(() => document.querySelector('[data-fuel-identities-root]').getAttribute('aria-busy') === 'false');
    assert.equal(await page.locator('[data-fia-preview]').isVisible(), false, 'A response for old fields must not revive approval');
    model.conflicts = true;
    await preview(page);
    assert.equal(await page.locator('[data-fia-confirm]').isDisabled(), true, 'Strong identity conflict fails closed even when a contradictory canConfirm is returned');
    assert.match(await page.locator('[data-fia-preview]').textContent(), /rozporem potvrzených identit/);
    model.conflicts = false;
    await preview(page);
    await page.locator('[data-fia-confirm]').evaluate(button => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })); button.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await page.locator('[data-fia-success]').waitFor({ state: 'visible' });
    assert.equal(mutations(model).length, 1, 'Double confirmation sends one command');
    assert.equal(model.writes, 1);
    assert.equal(await page.evaluate(() => window.fixtureChanges), 1);
    assert.equal(model.calls.at(-1).method, 'GET', 'Success requires readback');
    const created = model.data.assignments.orwii.assignments[0];
    assert.equal(created.externalKey, 'fixture-new-vehicle');
    assert.equal(await page.locator('.fuel-identities img,.fuel-identities svg').count(), 0, 'Source labels must remain text');
    assert.equal(await page.evaluate(() => window.fixtureXss), undefined);
    checks.push('Preview separation, strict timezone/date, invalidation including in-flight response, source account, Vistos without TCars, XSS, double click, saved readback');

    await page.locator(`[data-fia-edit="close"][data-fia-id="${created.id}"]`).click();
    assert.equal(await field(page, 'evidenceId').inputValue(), '');
    await field(page, 'validTo').fill('2026-12-10T08:00:00+01:00');
    await field(page, 'evidenceId').fill('Syntetický protokol o předání 2026/002');
    await preview(page);
    assert.equal(previews(model).at(-1).body.expectedVersion, 1);
    assert.equal(previews(model).at(-1).body.decisionAction, 'close');
    await confirm(page);
    assert.equal(model.data.assignments.orwii.assignments[0].version, 2);
    assert.equal(model.data.assignments.orwii.assignments[0].validTo, '2026-12-10T07:00:00.000Z');
    await page.locator(`[data-fia-edit="revoke"][data-fia-id="${created.id}"]`).click();
    await field(page, 'evidenceId').fill('Syntetický opravný protokol 2026/003');
    model.canConfirm = false; model.overlaps = true;
    await preview(page);
    assert.equal(await page.locator('[data-fia-confirm]').isDisabled(), true);
    assert.equal(mutations(model).length, 2);
    model.canConfirm = true; model.overlaps = false; model.conflicts = true;
    await preview(page);
    assert.equal(previews(model).at(-1).body.expectedVersion, 2);
    assert.equal(previews(model).at(-1).body.decisionAction, 'revoke');
    assert.equal(await page.locator('[data-fia-confirm]').isDisabled(), false, 'A permitted correction must remain possible when other conflicting bindings remain');
    await confirm(page);
    model.conflicts = false;
    assert.equal(model.data.assignments.orwii.assignments[0].status, 'revoked');
    assert.equal(await page.locator(`[data-fia-edit][data-fia-id="${created.id}"]`).count(), 0);
    checks.push('Close and revoke require preview, new evidence, expectedVersion and readback; blocked preview cannot be confirmed');

    await field(page, 'source').selectOption('ccs');
    assert.equal(await field(page, 'targetType').isDisabled(), true);
    await fillCreate(page, { key: '0000001234567890123' });
    await preview(page);
    assert.equal(previews(model).at(-1).body.externalKey, '0000001234567890123');
    assert.equal(previews(model).at(-1).body.accountId, 'fixture-ccs-account');
    assert.equal(previews(model).at(-1).body.system, 'ccs_card');
    assert.equal(previews(model).at(-1).body.targetType, 'vehicle');
    await field(page, 'source').selectOption('orwii');
    await field(page, 'targetType').selectOption('person');
    await fillCreate(page, { key: 'fixture-former-person', target: 'fixture-former-employee' });
    await preview(page);
    assert.equal(previews(model).at(-1).body.system, 'orwii_driver_id');
    assert.equal(previews(model).at(-1).body.targetType, 'person');
    await confirm(page);
    checks.push('CCS preserves 19 digits and leading zeros, binds only vehicle; ORWII accepts a former employee');
    await context.close();
  }
  {
    const { page, model, context } = await setup();
    await fillCreate(page); await preview(page);
    model.dropSaveReply = true;
    await page.locator('[data-fia-confirm]').click();
    await page.waitForFunction(() => !document.querySelector('[data-fia-recovery]').hidden && document.querySelector('[data-fuel-identities-root]').getAttribute('aria-busy') === 'false');
    assert.equal(model.writes, 1);
    assert.equal(await page.locator('[data-fia-success]').isVisible(), false);
    assert.equal(await field(page, 'externalKey').isDisabled(), true);
    const original = clone(mutations(model)[0].body);
    await page.locator('[data-fia-retry]').click();
    await page.locator('[data-fia-success]').waitFor({ state: 'visible' });
    assert.equal(mutations(model).length, 2);
    assert.deepEqual(mutations(model)[1].body, original);
    assert.equal(model.writes, 1, 'Lost response recovery must not create another binding');
    checks.push('Unknown save outcome retains the exact requestId and all inputs for explicit idempotent retry');
    await context.close();
  }
  {
    const { page, model, context } = await setup();
    await fillCreate(page); await preview(page); model.failReadback = 1;
    await page.locator('[data-fia-confirm]').click();
    await page.waitForFunction(() => !document.querySelector('[data-fia-recovery]').hidden && document.querySelector('[data-fuel-identities-root]').getAttribute('aria-busy') === 'false');
    assert.equal(await page.locator('[data-fia-success]').isVisible(), false, 'A save receipt alone cannot claim verified success');
    await page.locator('[data-fia-retry]').click();
    await page.locator('[data-fia-success]').waitFor({ state: 'visible' });
    assert.equal(mutations(model).length, 1, 'A saved receipt retries only the readback');
    checks.push('Failed readback stays explicit and can recover without repeating the mutation');
    await context.close();
  }
  {
    const { page, model, context } = await setup({ change(model) { model.failGet = { status: 403, code: 'permission_denied' }; } });
    assert.match(await page.locator('[data-fia-error]').textContent(), /oprávnění/);
    assert.equal(await page.locator('[data-fia-content]').isVisible(), false);
    assert.equal((await page.locator('body').textContent()).includes('PRIVATE RAW'), false);
    model.failGet = null;
    model.data.sources.forEach(source => { source.configured = false; source.accountId = ''; });
    await page.locator('[data-fia-refresh]').click();
    await page.waitForFunction(() => document.querySelector('[data-fuel-identities-root]').getAttribute('aria-busy') === 'false');
    assert.equal(await page.locator('[data-fia-preview-button]').isDisabled(), true);
    assert.match(await page.locator('[data-fia-form-block]').textContent(), /účet zdroje/);
    model.data.sources[0] = { source: 'orwii', accountId: 'fixture-orwii-account', configured: true };
    model.data.candidates.personsReady = false;
    await page.locator('[data-fia-refresh]').click();
    await page.waitForFunction(() => document.querySelector('[data-fuel-identities-root]').getAttribute('aria-busy') === 'false');
    await field(page, 'targetType').selectOption('person');
    assert.equal(await page.locator('[data-fia-preview-button]').isDisabled(), true);
    assert.match(await page.locator('[data-fia-form-block]').textContent(), /Evidence zaměstnanců/);
    assert.equal(mutations(model).length, 0);
    checks.push('Forbidden response, missing source account and unavailable employee directory display concrete blocked states without exposing raw errors');
    await context.close();
  }
  for (const width of [320, 390, 1280]) {
    const { page, model, context } = await setup({ view: 'review', width });
    assert.equal(model.calls.filter(call => call.query.includes('view=review')).length, 1);
    assert.equal(await page.locator('[data-fia-proposal]').count(), 3);
    assert.equal(await page.locator('[data-fia-proposal="person:missing"]').isDisabled(), true);
    assert.match(await page.locator('[data-fia-review-list]').textContent(), /124,5 l/);
    assert.match(await page.locator('[data-fia-review-list]').textContent(), /Název nebo SPZ se v historii měnily/);
    await field(page, 'validFrom').fill('2024-01-01T00:00:00+01:00');
    await field(page, 'validTo').fill('2025-01-01T00:00:00+01:00');
    await field(page, 'evidenceId').fill('Původní neplatný podklad');
    await page.locator('[data-fia-proposal="vehicle:fixture-vehicle"]').click();
    assert.equal(await field(page, 'externalKey').inputValue(), 'fixture-vehicle');
    assert.equal(await field(page, 'targetId').inputValue(), 'vistos-fixture-tractor');
    for (const name of ['validFrom', 'validTo', 'evidenceId']) assert.equal(await field(page, name).inputValue(), '', 'A proposal must not infer validity or evidence');
    assert.equal(previews(model).length, 0);
    assert.equal(mutations(model).length, 0);
    assert.equal(await page.locator('.fuel-identities img').count(), 0);
    await assertFitsViewport(page, width, 'Review');
    await page.screenshot({ path: path.join(output, `review-${width}.png`), fullPage: true });
    await field(page, 'validFrom').fill('2026-12-01T08:00:00+01:00');
    await field(page, 'evidenceId').fill('Synteticky doložené přidělení');
    await preview(page);
    await assertFitsViewport(page, width, 'Preview');
    await page.screenshot({ path: path.join(output, `preview-${width}.png`), fullPage: true });
    checks.push(`Review proposal prefill preserves explicit validity/evidence; responsive review and preview at ${width}px`);
    await context.close();
  }
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  assert.deepEqual(forbiddenRequests, [], 'No external requests or production traffic');
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ passed: checks.length, checks, errors, forbiddenRequests }, null, 2));
  console.log(JSON.stringify({ passed: checks.length, checks, output }, null, 2));
} catch (error) {
  console.error(String(error?.stack || error).slice(0, 7000));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(contexts.map(context => context.close()));
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
