import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { CCS_HEADERS } from '../functions/_lib/ccs-import.js';
import { CCS_EXPORT_MAX_ROWS } from '../functions/_lib/ccs-limits.js';
import {
  CCS_EXPORT_MAX_BYTES, acquireMyFleetcorExport, createMyFleetcorAcquirer,
  getMyFleetcorSourceConfiguration, installMyFleetcorBlobCapture,
  myFleetcorAuthBlock, myFleetcorMonthWindow, myFleetcorTableEvidence,
  myFleetcorTransactionsUrl, parseMyFleetcorMoney, verifyMyFleetcorMatrix
} from '../functions/_lib/ccs-myfleetcor.js';

// Every identity and financial row in this file is synthetic. No network or
// browser service is used; in particular this suite cannot prove CCS access.
const account = 'D000001', from = '2026-10-01', to = '2026-10-31';
const config = () => ({ CCS_ACCOUNT_ID: account, CCS_USERNAME: 'synthetic-user', CCS_PASSWORD: 'synthetic-password', BROWSER: {} });
const request = extra => ({ account, from, to, ...extra });
const sourceEvidence = (extra = {}) => ({ account, from, to, rowCount: 1, grossMinor: 36300, currency: 'CZK', ...extra });
const row = (extra = {}) => CCS_HEADERS.map(header => ({
  'Zákaznické číslo': account, 'Název společnosti': 'Syntetická společnost',
  'Fakturace Postavení': 'Nevyfakturované pouze', 'Číslo faktury': '',
  'Datum transakce': '25.10.2026', 'Čas transakce': '10:42:00',
  'Číslo karty': '7000000000000000001', 'Jmeno': 'Test řidič', 'SPZ': '1AB 2345',
  'Poznámka': '', 'Tachometr': '0', 'Produkt': 'Nafta', 'Místo': 'Test stanice',
  'Adresa obchodního místa': 'Test adresa', 'Město': 'Test město',
  'Množství': '10,00', 'Jednotková cena': '36,30', 'Sazba DPH': '0,210000',
  'Částka bez DPH': '300,00', 'DPH': '63,00', 'Celkem (včetně DPH)': '363,00',
  'Měna': 'Koruna česká', 'Typ transakce': 'Prodej-nákup', ...extra
})[header]);
const uiRows = (count, prefix = 'test') => Array.from({ length: count }, (_, i) => `25.10.2026 10:42 ${prefix} ${i}`);
const snapshot = (extra = {}) => ({
  href: 'https://ccs.myfleetcor.com/cs/ucx/transactions/', text: 'Transakce Strana 1 z 1',
  dateFilters: ['01.10.2026 - 31.10.2026'], amountHeadings: ['363,00 Kč'],
  inputs: [], tableVisible: true, dataRows: uiRows(1), busy: false, ...extra
});

test('configuration reports only readiness; missing secrets never invoke the browser library', async () => {
  assert.deepEqual(getMyFleetcorSourceConfiguration(config()), { configured: true, channel: 'myfleetcor_portal', reason: null });
  for (const key of ['BROWSER', 'CCS_USERNAME', 'CCS_PASSWORD', 'CCS_ACCOUNT_ID']) {
    const env = config(); delete env[key];
    assert.deepEqual(getMyFleetcorSourceConfiguration(env), { configured: false, channel: 'myfleetcor_portal', reason: 'ccs_source_not_configured' });
    await assert.rejects(acquireMyFleetcorExport(request(), env), { code: 'ccs_source_not_configured' });
  }
  assert.equal(getMyFleetcorSourceConfiguration({ ...config(), CCS_USERNAME: '  ' }).configured, false);
  assert.equal(getMyFleetcorSourceConfiguration({ ...config(), CCS_ACCOUNT_ID: 'not-an-account' }).configured, false);
  assert.ok(!JSON.stringify(getMyFleetcorSourceConfiguration(config())).includes('synthetic'));
});

test('calendar bookmarks encode a complete month twice and handle leap years', () => {
  const window = myFleetcorMonthWindow('2028-02-01', '2028-02-29');
  assert.deepEqual(window, { startDate: Date.UTC(2028, 1, 1), endDate: Date.UTC(2028, 2, 1) - 1, filterText: '01.02.2028 - 29.02.2028' });
  const url = new URL(myFleetcorTransactionsUrl('2028-02-01', '2028-02-29', 3));
  assert.equal(url.origin, 'https://ccs.myfleetcor.com');
  assert.equal(url.pathname, '/cs/ucx/transactions/');
  assert.equal(url.searchParams.get('page'), '3');
  assert.ok(url.href.includes('date=%257B%2522startDate%2522'));
  assert.deepEqual(JSON.parse(decodeURIComponent(url.searchParams.get('date'))), { startDate: window.startDate, endDate: window.endDate });
  for (const [start, end] of [['2026-02-01', '2026-02-29'], ['2026-10-02', to], [from, '2026-11-30'], [from, '2026-10-30'], ['2026-13-01', '2026-13-31']]) assert.throws(() => myFleetcorMonthWindow(start, end), { code: 'ccs_incomplete_export' });
  assert.throws(() => myFleetcorTransactionsUrl(from, to, CCS_EXPORT_MAX_ROWS / 25 + 1), { code: 'ccs_batch_requires_smaller_window' });
});

test('UI amounts retain exact cents and refuse a different currency or format', () => {
  assert.equal(parseMyFleetcorMoney('1\u00a0234\u202f567,89 Kč'), 123456789);
  assert.equal(parseMyFleetcorMoney('-363,00 CZK'), -36300);
  assert.equal(parseMyFleetcorMoney('0,00 Kč'), 0);
  for (const value of ['363.00 Kč', '363 Kč', '363,001 Kč', '363,00 EUR', 'NaN Kč']) assert.throws(() => parseMyFleetcorMoney(value), { code: 'ccs_incomplete_export' });
  assert.throws(() => parseMyFleetcorMoney('9007199254740992,00 Kč'));
});

test('active authentication challenges stop a run; the announced future MFA does not', () => {
  const notice = 'Brzy spustíme dvoufaktorové ověření Zkontrolujte si prosím, zda máte ve svém profilu uvedenou aktuální e-mailovou adresu.';
  assert.equal(myFleetcorAuthBlock({ text: notice }), null);
  assert.equal(myFleetcorAuthBlock({ captchaVisible: true }), 'ccs_captcha_required');
  for (const input of [{ autocomplete: 'one-time-code' }, { name: 'otp' }, { id: 'login-otp' }, { name: 'totp' }, { id: 'verification_code' }]) assert.equal(myFleetcorAuthBlock({ inputs: [input] }), 'ccs_mfa_required');
  assert.equal(myFleetcorAuthBlock({ text: 'Zadejte ověřovací kód' }), 'ccs_mfa_required');
  assert.equal(myFleetcorAuthBlock({ text: 'Enter verification code' }), 'ccs_mfa_required');
  assert.equal(myFleetcorAuthBlock({ text: 'Nesprávné uživatelské jméno nebo heslo' }), 'ccs_auth_failed');
  assert.equal(myFleetcorAuthBlock({ text: 'Invalid credentials' }), 'ccs_auth_failed');
});

test('page evidence counts first and last pages and rejects an early footer update', () => {
  const first = myFleetcorTableEvidence(snapshot({ text: 'Strana 1 z 3', dataRows: uiRows(25) }), { from, to });
  assert.equal(first.rowCount, null);
  assert.throws(() => myFleetcorTableEvidence(snapshot({ text: 'Strana 3 z 3', dataRows: uiRows(25) }), { from, to, page: 3, expectedPages: 3, previousFingerprint: first.fingerprint }), { code: 'ccs_incomplete_export' });
  const last = myFleetcorTableEvidence(snapshot({ text: 'Strana3z3', dataRows: uiRows(7, 'last') }), { from, to, page: 3, expectedPages: 3, previousFingerprint: first.fingerprint });
  assert.equal(last.rowCount, 57);
  assert.equal(last.grossMinor, 36300);
  assert.equal(myFleetcorTableEvidence(snapshot(), { from, to }).rowCount, 1);
  const pages = CCS_EXPORT_MAX_ROWS / 25;
  const max = myFleetcorTableEvidence(snapshot({ text: `Strana ${pages} z ${pages}`, dataRows: uiRows(25) }), { from, to, page: pages });
  assert.equal(max.rowCount, CCS_EXPORT_MAX_ROWS);
  assert.throws(() => myFleetcorTableEvidence(snapshot({ text: `Strana 1 z ${pages + 1}`, dataRows: uiRows(25) }), { from, to }), { code: 'ccs_batch_requires_smaller_window' });
});

test('loading, an unverified date filter, malformed rows and incomplete pages fail closed', () => {
  for (const change of [
    { busy: true }, { dateFilters: [] }, { dateFilters: ['01.09.2026 - 30.09.2026'] },
    { amountHeadings: ['363,00 Kč', '0,00 Kč'] }, { text: 'Transakce' },
    { text: 'Strana 1 z 2', dataRows: uiRows(24) },
    { dataRows: ['Unrecognized transaction date'] }, { dataRows: ['01.11.2026 10:00 outside month'] }
  ]) assert.throws(() => myFleetcorTableEvidence(snapshot(change), { from, to }), { code: 'ccs_incomplete_export' });
});

test('a zero month needs explicit empty UI plus an exact header-only export', () => {
  for (const change of [
    { dataRows: [], amountHeadings: ['0,00 Kč'] },
    { dataRows: [], text: 'Žádné transakce', amountHeadings: ['1,00 Kč'] },
    { dataRows: [], text: 'Žádné transakce Strana 1 z 2', amountHeadings: ['0,00 Kč'] }
  ]) assert.throws(() => myFleetcorTableEvidence(snapshot(change), { from, to }), { code: 'ccs_incomplete_export' });
  assert.equal(myFleetcorTableEvidence(snapshot({ dataRows: [], text: 'Žádné transakce', amountHeadings: ['0,00 Kč'] }), { from, to }).explicitEmpty, true);
  assert.deepEqual(verifyMyFleetcorMatrix([CCS_HEADERS], request({ evidence: sourceEvidence({ rowCount: 0, grossMinor: 0 }) })), { rowCount: 0, grossMinor: 0 });
  assert.throws(() => verifyMyFleetcorMatrix([CCS_HEADERS], request({ evidence: sourceEvidence({ rowCount: 0 }) })), { code: 'ccs_incomplete_export' });
  assert.throws(() => verifyMyFleetcorMatrix([[]], request({ evidence: sourceEvidence({ rowCount: 0, grossMinor: 0 }) })), { code: 'schema_changed' });
});

test('XLSX rows must reconcile account, date, exact amount, currency and row count', () => {
  const validate = (rows = [row()], evidence = sourceEvidence()) => verifyMyFleetcorMatrix([CCS_HEADERS, ...rows], request({ evidence }));
  assert.deepEqual(validate(), { rowCount: 1, grossMinor: 36300 });
  assert.throws(() => validate([row({ 'Zákaznické číslo': 'D000002' })]), { code: 'account_mismatch' });
  assert.throws(() => validate([row({ 'Datum transakce': '01.11.2026' })]), { code: 'ccs_incomplete_export' });
  assert.throws(() => validate([row({ 'Měna': 'Euro' })]), { code: 'ccs_incomplete_export' });
  assert.throws(() => validate([row({ 'DPH': '62,99' })]), { code: 'net_vat_gross_mismatch' });
  assert.throws(() => validate([row()], sourceEvidence({ grossMinor: 36301 })), { code: 'ccs_incomplete_export' });
  assert.throws(() => validate([row()], sourceEvidence({ rowCount: 2 })), { code: 'ccs_incomplete_export' });
  for (const field of ['account', 'from', 'to', 'currency']) assert.throws(() => validate([row()], sourceEvidence({ [field]: 'wrong' })), { code: 'ccs_incomplete_export' });
  assert.throws(() => validate([row()], sourceEvidence({ rowCount: CCS_EXPORT_MAX_ROWS + 1 })), { code: 'ccs_batch_requires_smaller_window' });
});

function blobBrowser(maxBytes = CCS_EXPORT_MAX_BYTES) {
  const listeners = new Set(), revoked = new Set(), calls = { create: 0, click: 0, dispatch: 0 };
  class Anchor {
    constructor(href = '', download = '') { this.href = href; this.download = download; }
    closest() { return this; }
    click() { calls.click++; for (const listener of listeners) listener({ target: this }); return 'site-click'; }
    dispatchEvent() { calls.dispatch++; return true; }
  }
  const objectUrls = {
    createObjectURL() { return `blob:synthetic/${++calls.create}`; },
    revokeObjectURL(href) { revoked.add(href); }
  };
  const originalCreate = objectUrls.createObjectURL, originalClick = Anchor.prototype.click;
  const window = {};
  const context = vm.createContext({ window, document: { addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn) }, URL: objectUrls, HTMLAnchorElement: Anchor, Blob, Uint8Array, btoa, Map, Set, Error, Number, Object, String });
  const evaluate = (fn, arg) => { context.argument = arg; return vm.runInContext(`(${fn.toString()})(argument)`, context); };
  const install = key => evaluate(installMyFleetcorBlobCapture, { key, maxBytes });
  const save = (bytes, filename = 'synthetic.xlsx') => {
    const href = objectUrls.createObjectURL(new Blob([bytes]));
    const anchor = new Anchor(href, filename); const returned = anchor.click();
    objectUrls.revokeObjectURL(href); return { href, anchor, returned };
  };
  return { window, context, calls, revoked, objectUrls, Anchor, originalCreate, originalClick, listeners, evaluate, install, save };
}

test('download capture retains original bytes and normal anchor behavior after URL revocation', async () => {
  const browser = blobBrowser(), key = '__smartCcsExport_test';
  browser.install(key);
  const bytes = new Uint8Array([0x50, 0x4b, 0, 0xff, 0x7f, 0x10]);
  const saved = browser.save(bytes);
  await tick();
  assert.equal(saved.returned, 'site-click');
  assert.equal(browser.calls.click, 1);
  assert.ok(browser.revoked.has(saved.href));
  assert.equal(browser.window[key].error, null);
  assert.deepEqual(new Uint8Array(Buffer.from(browser.window[key].result.base64, 'base64')), bytes);
  assert.equal(browser.window[key].result.size, bytes.length);
  browser.window[key].cleanup();
  assert.equal(browser.objectUrls.createObjectURL, browser.originalCreate);
  assert.equal(browser.Anchor.prototype.click, browser.originalClick);
  assert.equal(browser.listeners.size, 0);
  assert.equal(browser.window[key], undefined);
});

test('download capture ignores non-XLSX blobs and rejects oversized or ambiguous exports', async () => {
  const key = '__smartCcsExport_test';
  const ignored = blobBrowser(); ignored.install(key); ignored.save(new Uint8Array([1]), 'image.png');
  await tick(); assert.equal(ignored.window[key].result, null); assert.equal(ignored.window[key].error, null); ignored.window[key].cleanup();
  const large = blobBrowser(3); large.install(key); large.save(new Uint8Array([1, 2, 3, 4]));
  assert.equal(large.window[key].error, 'ccs_batch_requires_smaller_window'); large.window[key].cleanup();
  const multiple = blobBrowser(); multiple.install(key); multiple.save(new Uint8Array([1])); multiple.save(new Uint8Array([2]));
  await tick(); assert.equal(multiple.window[key].error, 'ccs_export_transport_unavailable'); multiple.window[key].cleanup();
});

test('a detached download anchor dispatched by FileSaver also keeps the original bytes', async () => {
  const browser = blobBrowser(), key = '__smartCcsExport_detached', bytes = new Uint8Array([0x50, 0x4b, 0xff]);
  const originalDispatch = browser.Anchor.prototype.dispatchEvent;
  browser.install(key);
  const anchor = new browser.Anchor(browser.objectUrls.createObjectURL(new Blob([bytes])), 'synthetic.xlsx');
  assert.equal(anchor.dispatchEvent({ type: 'click' }), true);
  await tick();
  assert.equal(browser.calls.dispatch, 1);
  assert.equal(browser.calls.click, 0);
  assert.deepEqual(new Uint8Array(Buffer.from(browser.window[key].result.base64, 'base64')), bytes);
  browser.window[key].cleanup();
  assert.equal(browser.Anchor.prototype.dispatchEvent, originalDispatch);
});

// A tiny stored ZIP generates a genuine, bounded XLSX from synthetic rows.
function xlsx(rows) {
  const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  const sheet = '<worksheet><sheetData>' + [CCS_HEADERS, ...rows].map((cells, i) => `<row r="${i + 1}">${cells.map((value, j) => `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="inlineStr"><is><t>${escape(value)}</t></is></c>`).join('')}</row>`).join('') + '</sheetData></worksheet>';
  const files = {
    'xl/workbook.xml': '<workbook><sheets><sheet name="Transactions" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': sheet
  };
  const parts = [], directory = []; let offset = 0;
  for (const [filename, value] of Object.entries(files)) {
    const content = Buffer.from(value), name = Buffer.from(filename); let crc = 0xffffffff;
    for (const byte of content) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } crc = ~crc >>> 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14); local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16); central.writeUInt32LE(content.length, 20); central.writeUInt32LE(content.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    parts.push(local, name, content); directory.push(central, name); offset += local.length + name.length + content.length;
  }
  const cd = Buffer.concat(directory), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(3, 8); end.writeUInt16LE(3, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, cd, end]));
}

function simulatedPortal({ count = 1, auth = null, challengeAt = null, wrongAccount = false, missingBlob = false, grossDifference = 0, empty = false } = {}) {
  const rows = Array.from({ length: count }, () => row()), bytes = xlsx(rows), transport = blobBrowser();
  const state = { stage: '', activeAuth: auth, page: 1, pageReads: 0, pages: Math.max(1, Math.ceil(count / 25)), submissions: 0, closed: 0, cookieClicks: 0, closeNotices: 0, waits: 0, navigation: [], contextOptions: null, filled: [], cookieVisible: true, noticeVisible: false };
  const element = key => ({
    isVisible: async () => key === 'Pouze nutné cookies' ? state.cookieVisible : key === 'Close' ? state.noticeVisible : true,
    count: async () => key === 'Close' && !state.noticeVisible ? 0 : 1,
    fill: async () => { state.filled.push(key); },
    click: async () => {
      if (key === 'button[aria-label="submit-button"]') { state.submissions++; state.stage = auth ? 'challenge' : 'home'; state.noticeVisible = !auth; }
      if (key === 'Pouze nutné cookies') { state.cookieVisible = false; state.cookieClicks++; }
      if (key === 'Close') { state.noticeVisible = false; state.closeNotices++; }
      if (key === 'Excel (.xlsx)' && !missingBlob) transport.save(bytes);
    },
    waitFor: async () => {
      if (key === challengeAt) { state.stage = 'challenge'; state.activeAuth = 'mfa'; throw new Error('simulated delayed challenge'); }
      if (key === 'Domovská stránka' && state.stage !== 'home') throw new Error('simulated timeout');
    }
  });
  const page = {
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {},
    getByRole: (_, { name }) => element(name), getByText: text => element(text), locator: selector => element(selector),
    goto: async url => {
      state.url = url;
      if (url.includes('/login/')) state.stage = 'login';
      else if (url.includes('/account-details/')) state.stage = 'account';
      else if (url.includes('/transactions/')) { state.stage = 'transactions'; state.page = Number(new URL(url).searchParams.get('page')); state.pageReads = 0; state.navigation.push(state.page); }
    },
    waitForTimeout: async () => { state.waits++; if (state.waits > 3) throw new Error('simulated table did not settle'); },
    evaluate: async (fn, arg) => {
      if (fn.name !== 'pageSnapshot') return transport.evaluate(fn, arg);
      const base = snapshot({ href: state.url });
      if (state.stage === 'login') return { ...base, inputs: [{ type: 'text', name: 'username' }, { type: 'password', name: 'password' }], text: 'Přihlášení' };
      if (state.stage === 'challenge') return { ...base, inputs: state.activeAuth === 'mfa' ? [{ name: 'otp' }] : [], captchaVisible: state.activeAuth === 'captcha', text: state.activeAuth === 'wrong' ? 'Nesprávné přihlašovací údaje' : 'Přihlášení' };
      if (state.stage === 'home') return { ...base, homeVisible: true, text: state.noticeVisible ? 'Domovská stránka Brzy spustíme dvoufaktorové ověření Zkontrolujte si prosím, zda máte ve svém profilu uvedenou aktuální e-mailovou adresu.' : 'Domovská stránka' };
      if (state.stage === 'account') return { ...base, text: `Číslo účtu ${wrongAccount ? 'D000002' : account}` };
      state.pageReads++;
      const visibleCount = state.page === state.pages ? count - (state.pages - 1) * 25 : 25;
      const oldRows = state.page > 1 && state.pageReads <= 2;
      return { ...base, text: empty ? 'Žádné transakce' : `Strana ${state.page} z ${state.pages}`, dataRows: uiRows(oldRows ? 25 : visibleCount, oldRows || state.page === 1 ? 'first' : 'last'), amountHeadings: [`${((36300 * count + grossDifference) / 100).toFixed(2).replace('.', ',')} Kč`] };
    },
    waitForFunction: async (fn, arg) => {
      if (challengeAt === 'download') { state.stage = 'challenge'; state.activeAuth = 'mfa'; throw new Error('simulated delayed challenge'); }
      await tick(); if (!transport.evaluate(fn, arg)) throw new Error('simulated download timeout');
    }
  };
  const browser = { newContext: async options => { state.contextOptions = options; return { newPage: async () => page }; }, close: async () => { state.closed++; } };
  return { launch: async () => browser, state, bytes, transport };
}

test('the full synthetic acquisition reconciles a paginated XLSX and closes the browser', async () => {
  const portal = simulatedPortal({ count: 57 });
  const result = await createMyFleetcorAcquirer(portal.launch)(request(), config());
  assert.deepEqual(result.bytes, portal.bytes);
  assert.equal(result.complete, true);
  assert.deepEqual(result.evidence, sourceEvidence({ rowCount: 57, grossMinor: 57 * 36300 }));
  assert.deepEqual(portal.state.navigation, [1, 3, 1]);
  assert.equal(portal.state.waits, 1);
  assert.equal(portal.state.submissions, 1);
  assert.equal(portal.state.closed, 1);
  assert.equal(portal.state.cookieClicks, 1);
  assert.equal(portal.state.closeNotices, 1);
  assert.equal(portal.transport.listeners.size, 0);
});

test('a synthetic explicit zero month can complete without fabricating a transaction', async () => {
  const portal = simulatedPortal({ count: 0, empty: true });
  const result = await createMyFleetcorAcquirer(portal.launch)(request(), config());
  assert.deepEqual(result.evidence, sourceEvidence({ rowCount: 0, grossMinor: 0 }));
  assert.equal(result.complete, true);
  assert.equal(portal.state.closed, 1);
});

test('authentication, wrong account, absent Blob and financial mismatch never return complete', async () => {
  for (const [options, code] of [
    [{ auth: 'mfa' }, 'ccs_mfa_required'], [{ auth: 'captcha' }, 'ccs_captcha_required'],
    [{ auth: 'wrong' }, 'ccs_auth_failed'], [{ wrongAccount: true }, 'account_mismatch'],
    [{ missingBlob: true }, 'ccs_export_transport_unavailable'], [{ grossDifference: 1 }, 'ccs_incomplete_export']
  ]) {
    const portal = simulatedPortal(options);
    await assert.rejects(createMyFleetcorAcquirer(portal.launch)(request(), config()), { code });
    assert.equal(portal.state.submissions, 1);
    assert.equal(portal.state.closed, 1);
    assert.equal(portal.transport.listeners.size, 0);
  }
});

test('MFA appearing during later page or download waits blocks rather than becoming a retryable timeout', async () => {
  for (const challengeAt of ['Číslo účtu', 'Transakce', 'Excel (.xlsx)', 'download']) {
    const portal = simulatedPortal({ challengeAt });
    await assert.rejects(createMyFleetcorAcquirer(portal.launch)(request(), config()), { code: 'ccs_mfa_required' });
    assert.equal(portal.state.submissions, 1);
    assert.equal(portal.state.closed, 1);
    assert.equal(portal.transport.listeners.size, 0);
  }
});

test('aborting before or during launch does not enter credentials and closes a late browser', async () => {
  let launches = 0;
  const before = new AbortController(); before.abort();
  await assert.rejects(createMyFleetcorAcquirer(async () => { launches++; })(request({ signal: before.signal }), config()), { code: 'ccs_source_timeout' });
  assert.equal(launches, 0);
  const during = new AbortController(); let resolveLaunch, closes = 0, contexts = 0;
  const pending = createMyFleetcorAcquirer(() => new Promise(resolve => { resolveLaunch = resolve; }))(request({ signal: during.signal }), config());
  during.abort(); await assert.rejects(pending, { code: 'ccs_source_timeout' });
  resolveLaunch({ close: async () => { closes++; }, newContext: async () => { contexts++; } });
  await tick(); assert.equal(closes, 1); assert.equal(contexts, 0);
});

test('abort awaits the in-flight browser close; raw launch errors are sanitized', async () => {
  let resolveClose, closeCalls = 0, enteredContext;
  const entered = new Promise(resolve => { enteredContext = resolve; });
  const controller = new AbortController();
  const pending = createMyFleetcorAcquirer(async () => ({
    newContext: async () => { enteredContext(); return new Promise(() => {}); },
    close: async () => { closeCalls++; return new Promise(resolve => { resolveClose = resolve; }); }
  }))(request({ signal: controller.signal }), config());
  await entered; controller.abort();
  let settled = false; const checked = pending.then(() => { settled = true; }, error => { settled = true; assert.equal(error.code, 'ccs_source_timeout'); });
  await tick(); assert.equal(closeCalls, 1); assert.equal(settled, false);
  resolveClose(); await checked; assert.equal(closeCalls, 1);
  await assert.rejects(createMyFleetcorAcquirer(async () => { throw Object.assign(new Error('synthetic private detail'), { code: 'ccs_source_unavailable' }); })(request(), config()), error => error.message === 'ccs_source_unavailable' && !error.stack.includes('synthetic private detail'));
});
