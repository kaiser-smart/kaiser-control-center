import { CCS_HEADERS, decimalUnits, normalizeCcsMatrix } from './ccs-import.js';
import { readCcsXlsx } from './ccs-xlsx.js';
import { CCS_EXPORT_MAX_BYTES, CCS_EXPORT_MAX_ROWS } from './ccs-limits.js';
import { ccsSanitizedError } from './ccs-diagnostics.js';
export { CCS_EXPORT_MAX_BYTES } from './ccs-limits.js';

const ORIGIN = 'https://ccs.myfleetcor.com';
const MAX_ROWS = CCS_EXPORT_MAX_ROWS;
const PAGE_SIZE = 25;
const safeError = code => Object.assign(new Error(code), { code });
const normalizedText = value => String(value || '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
const SAFE_ERRORS = new Set(['ccs_source_not_configured', 'ccs_auth_required', 'ccs_auth_failed', 'ccs_mfa_required', 'ccs_captcha_required', 'ccs_source_unavailable', 'ccs_source_timeout', 'ccs_export_transport_unavailable', 'ccs_incomplete_export', 'ccs_batch_requires_smaller_window', 'account_mismatch', 'schema_changed', 'net_vat_gross_mismatch', 'numeric_card_precision_unsafe']);

// Configuration is not proof of a successful unattended source connection.
export function getMyFleetcorSourceConfiguration(env = {}) {
  const configured = /^D\d{6}$/.test(env.CCS_ACCOUNT_ID || '') && Boolean(env.BROWSER) &&
    typeof env.CCS_USERNAME === 'string' && Boolean(env.CCS_USERNAME.trim()) &&
    typeof env.CCS_PASSWORD === 'string' && Boolean(env.CCS_PASSWORD);
  return { configured, channel: 'myfleetcor_portal', reason: configured ? null : 'ccs_source_not_configured' };
}

export function myFleetcorMonthWindow(from, to) {
  if (!/^20\d\d-\d\d-01$/.test(from || '') || !/^20\d\d-\d\d-\d\d$/.test(to || '')) throw safeError('ccs_incomplete_export');
  const start = Date.parse(`${from}T00:00:00.000Z`), end = Date.parse(`${to}T23:59:59.999Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || new Date(start).toISOString().slice(0, 10) !== from ||
      new Date(end).toISOString().slice(0, 10) !== to ||
      new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)), 0)).toISOString().slice(0, 10) !== to) throw safeError('ccs_incomplete_export');
  const label = date => `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}`;
  return { startDate: start, endDate: end, filterText: `${label(from)} - ${label(to)}` };
}

export function myFleetcorTransactionsUrl(from, to, page = 1) {
  const { startDate, endDate } = myFleetcorMonthWindow(from, to);
  if (!Number.isInteger(page) || page < 1 || page > Math.ceil(MAX_ROWS / PAGE_SIZE)) throw safeError('ccs_batch_requires_smaller_window');
  const url = new URL('/cs/ucx/transactions/', ORIGIN);
  url.searchParams.set('sort', 'gfn_date'); url.searchParams.set('order', 'desc');
  url.searchParams.set('page', String(page));
  // This is the observed public bookmark format, not a private API endpoint.
  url.searchParams.set('date', encodeURIComponent(JSON.stringify({ startDate, endDate })));
  return url.href;
}

export function parseMyFleetcorMoney(text) {
  const match = /^(-?[\d\s\u00a0\u202f]+,\d{2})\s*(?:Kč|CZK)$/.exec(normalizedText(text));
  if (!match) throw safeError('ccs_incomplete_export');
  return decimalUnits(match[1]);
}

export function myFleetcorAuthBlock(snapshot = {}) {
  if (snapshot.captchaVisible) return 'ccs_captcha_required';
  const fields = snapshot.inputs || [];
  if (fields.some(input => input.autocomplete === 'one-time-code' || [input.name, input.id].some(value => /(?:^|[-_])(otp|totp|verification[-_]?code|one[-_]?time[-_]?code)(?:$|[-_])/i.test(value || '')))) return 'ccs_mfa_required';
  const text = normalizedText(snapshot.text);
  if (/(?:zadejte|vložte|enter)\s+(?:(?:ověřovací|bezpečnostní|jednorázový|verification|security|one.time)\s+){1,2}(?:kód|code)|(?:approve|potvrďte)\s+(?:the\s+)?(?:sign.in|přihlášení)\s+(?:on|v|ve)/i.test(text)) return 'ccs_mfa_required';
  if (/(?:nesprávné|neplatné|chybné)\s+(?:přihlašovací\s+údaje|uživatelské\s+jméno|heslo)|(?:incorrect|invalid)\s+(?:username|password|credentials)|přihlášení\s+(?:se\s+)?(?:nezdařilo|selhalo)|sign.in\s+failed/i.test(text)) return 'ccs_auth_failed';
  return null;
}

export function myFleetcorTableEvidence(snapshot, { from, to, page = 1, expectedPages = null, previousFingerprint = null } = {}) {
  const { filterText } = myFleetcorMonthWindow(from, to);
  if (snapshot.busy || !snapshot.dateFilters?.some(value => normalizedText(value) === filterText)) throw safeError('ccs_incomplete_export');
  const amounts = (snapshot.amountHeadings || []).filter(value => /(?:Kč|CZK)\s*$/.test(normalizedText(value)));
  if (amounts.length !== 1) throw safeError('ccs_incomplete_export');
  const grossMinor = parseMyFleetcorMoney(amounts[0]);
  const footers = [...normalizedText(snapshot.text).matchAll(/Strana\s*(\d+)\s*z\s*(\d+)/g)];
  if (footers.length > 1) throw safeError('ccs_incomplete_export');
  const explicitEmpty = /(?:žádné transakce|žádné záznamy|nebyly nalezeny.*transakce|no transactions found|no records found)/i.test(snapshot.text || '');
  const dataRows = snapshot.dataRows || [];
  if (!dataRows.length && explicitEmpty && grossMinor === 0 && page === 1 && (!footers.length || Number(footers[0][1]) === 1 && Number(footers[0][2]) <= 1)) return { page: 1, pages: 0, visibleRows: 0, rowCount: 0, grossMinor: 0, fingerprint: '', explicitEmpty: true };
  if (footers.length !== 1 || Number(footers[0][1]) !== page || !dataRows.length || dataRows.length > PAGE_SIZE) throw safeError('ccs_incomplete_export');
  const pages = Number(footers[0][2]);
  if (!Number.isInteger(pages) || pages < page || pages > Math.ceil(MAX_ROWS / PAGE_SIZE)) throw safeError(pages > Math.ceil(MAX_ROWS / PAGE_SIZE) ? 'ccs_batch_requires_smaller_window' : 'ccs_incomplete_export');
  if (expectedPages !== null && pages !== expectedPages || page < pages && dataRows.length !== PAGE_SIZE) throw safeError('ccs_incomplete_export');
  for (const row of dataRows) {
    const match = /(?:^|\s)(\d{1,2})\.\s*(\d{1,2})\.\s*(20\d{2}),?\s+\d{1,2}:\d{2}(?:\s|$)/.exec(normalizedText(row));
    if (!match) throw safeError('ccs_incomplete_export');
    const date = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
    if (date < from || date > to) throw safeError('ccs_incomplete_export');
  }
  const fingerprint = dataRows.map(normalizedText).join('\n');
  if (page > 1 && fingerprint === previousFingerprint) throw safeError('ccs_incomplete_export');
  return { page, pages, visibleRows: dataRows.length, rowCount: page === pages ? (pages - 1) * PAGE_SIZE + dataRows.length : null, grossMinor, fingerprint, explicitEmpty: false };
}

export function verifyMyFleetcorMatrix(matrix, { account, from, to, evidence }) {
  myFleetcorMonthWindow(from, to);
  if (!/^D\d{6}$/.test(account || '') || evidence?.account !== account || evidence?.from !== from || evidence?.to !== to || evidence?.currency !== 'CZK' || !Number.isSafeInteger(evidence?.rowCount) || evidence.rowCount < 0 || !Number.isSafeInteger(evidence?.grossMinor)) throw safeError('ccs_incomplete_export');
  if (!Array.isArray(matrix) || !Array.isArray(matrix[0]) || matrix[0].length !== CCS_HEADERS.length || matrix[0].some((value, i) => value !== CCS_HEADERS[i])) throw safeError('schema_changed');
  const count = matrix.length - 1;
  if (count > MAX_ROWS || evidence.rowCount > MAX_ROWS) throw safeError('ccs_batch_requires_smaller_window');
  if (count !== evidence.rowCount) throw safeError('ccs_incomplete_export');
  if (count === 0) { if (evidence.grossMinor !== 0) throw safeError('ccs_incomplete_export'); return { rowCount: 0, grossMinor: 0 }; }
  const rows = normalizeCcsMatrix(matrix, { expectedAccount: account, sourceFormat: 'xlsx' });
  let sum = 0;
  for (const row of rows) {
    if (row.currency !== 'CZK' || row.time.date < from || row.time.date > to) throw safeError('ccs_incomplete_export');
    sum += row.grossMinor;
    if (!Number.isSafeInteger(sum)) throw safeError('ccs_incomplete_export');
  }
  if (sum !== evidence.grossMinor) throw safeError('ccs_incomplete_export');
  return { rowCount: rows.length, grossMinor: sum };
}

// Executed only by the dedicated application Worker in its own browser. It
// observes the original .xlsx Blob and preserves the site's download behavior.
// It neither reads cookies nor calls an undocumented source API.
export function installMyFleetcorBlobCapture({ key, maxBytes }) {
  if (!/^__smartCcsExport_[a-z0-9]+$/i.test(key) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4194304 || window[key]) throw new Error('ccs_export_transport_unavailable');
  const originalCreate = URL.createObjectURL, originalClick = HTMLAnchorElement.prototype.click, originalDispatch = HTMLAnchorElement.prototype.dispatchEvent;
  const blobs = new Map(), selected = new Set();
  const state = { result: null, error: null, pending: false, cleanup: null };
  const capture = anchor => {
    if (!(anchor instanceof HTMLAnchorElement) || !/\.xlsx$/i.test(anchor.download || '')) return;
    const href = anchor.href;
    if (!blobs.has(href) || selected.has(href)) return;
    selected.add(href);
    if (selected.size > 1) { state.error = 'ccs_export_transport_unavailable'; return; }
    const blob = blobs.get(href);
    if (!blob || blob.size < 1 || blob.size > maxBytes) { state.error = 'ccs_batch_requires_smaller_window'; return; }
    state.pending = true;
    blob.arrayBuffer().then(buffer => {
      const bytes = new Uint8Array(buffer);
      if (bytes.length !== blob.size || bytes.length > maxBytes) { state.error = 'ccs_export_transport_unavailable'; return; }
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      state.result = { base64: btoa(binary), size: bytes.length };
    }).catch(() => { state.error = 'ccs_export_transport_unavailable'; }).finally(() => { state.pending = false; });
  };
  const create = function (object) {
    const href = originalCreate.call(this, object);
    if (object instanceof Blob) {
      if (blobs.size >= 8) state.error = 'ccs_export_transport_unavailable';
      else blobs.set(href, object.size <= maxBytes ? object : null);
    }
    return href;
  };
  const click = function (...args) { capture(this); return originalClick.apply(this, args); };
  // FileSaver-style code may dispatch a click on a detached anchor, which does
  // not bubble to document and does not call the anchor.click() method.
  const dispatch = function (event) { if (event?.type === 'click') capture(this); return originalDispatch.call(this, event); };
  const listener = event => capture(event.target?.closest?.('a[download]'));
  state.cleanup = () => {
    if (URL.createObjectURL === create) URL.createObjectURL = originalCreate;
    if (HTMLAnchorElement.prototype.click === click) HTMLAnchorElement.prototype.click = originalClick;
    if (HTMLAnchorElement.prototype.dispatchEvent === dispatch) HTMLAnchorElement.prototype.dispatchEvent = originalDispatch;
    document.removeEventListener('click', listener, true); blobs.clear(); delete window[key];
  };
  Object.defineProperty(window, key, { value: state, configurable: true });
  try {
    URL.createObjectURL = create; HTMLAnchorElement.prototype.click = click; HTMLAnchorElement.prototype.dispatchEvent = dispatch;
    document.addEventListener('click', listener, true);
    if (URL.createObjectURL !== create || HTMLAnchorElement.prototype.click !== click || HTMLAnchorElement.prototype.dispatchEvent !== dispatch) throw new Error('ccs_export_transport_unavailable');
  } catch {
    state.cleanup(); throw new Error('ccs_export_transport_unavailable');
  }
}

function pageSnapshot() {
  const visible = element => Boolean(element && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden' && getComputedStyle(element).display !== 'none');
  const inputs = [...document.querySelectorAll('input')].filter(visible);
  const tables = [...document.querySelectorAll('table,[role="table"]')].filter(visible).filter(element => element.getAttribute('aria-label') === 'Transakcetable' || element.textContent?.includes('Transakcetable'));
  const table = tables.length === 1 ? tables[0] : null;
  const allRows = table ? [...table.querySelectorAll('tr,[role="row"]')].filter(visible) : [];
  // Count every data row. Dropping rows whose dates cannot be parsed would
  // turn a changed table schema into a deceptively smaller complete export.
  const dataRows = allRows.filter(element => element.querySelector('td,[role="cell"]')).map(element => element.innerText || element.textContent || '')
    .filter(text => !/^\s*(?:žádné transakce|žádné záznamy|nebyly nalezeny žádné transakce|no transactions found|no records found)[.!]?\s*$/i.test(text));
  const text = (document.body?.innerText || '').slice(0, 200000);
  return {
    href: location.href, text,
    inputs: inputs.map(element => ({ type: element.type, name: element.name, id: element.id, autocomplete: element.autocomplete })),
    dateFilters: inputs.filter(element => element.type !== 'password').map(element => element.value).filter(value => /^\d{2}\.\d{2}\.\d{4}\s*-\s*\d{2}\.\d{2}\.\d{4}$/.test(value)),
    amountHeadings: [...document.querySelectorAll('h1,[role="heading"][aria-level="1"]')].filter(visible).map(element => element.innerText || element.textContent || ''),
    homeVisible: [...document.querySelectorAll('h2,[role="heading"][aria-level="2"]')].filter(visible).some(element => element.textContent?.trim() === 'Domovská stránka'),
    tableVisible: Boolean(table), dataRows,
    busy: [...document.querySelectorAll('[aria-busy="true"],[role="progressbar"]')].some(visible) || /Načítání\s+prosím\s+čekejte/i.test(text),
    captchaVisible: [...document.querySelectorAll('iframe')].some(element => visible(element) && !/size=invisible/.test(element.src) && /(?:recaptcha.*(?:bframe|anchor)|hcaptcha|challenges\.cloudflare\.com)/i.test(element.src) && element.getBoundingClientRect().width > 100 && element.getBoundingClientRect().height > 50)
  };
}

async function checkSourcePage(page) {
  const snapshot = await page.evaluate(pageSnapshot);
  if (new URL(snapshot.href).origin !== ORIGIN) throw safeError('ccs_auth_required');
  const block = myFleetcorAuthBlock(snapshot);
  if (block) throw safeError(block);
  return snapshot;
}

async function waitForSourceElement(page, element, timeout = 30000) {
  try { await element.waitFor({ state: 'visible', timeout }); }
  catch {
    // A challenge may appear after the first DOM snapshot during navigation.
    const snapshot = await checkSourcePage(page);
    if (snapshot.inputs.some(input => input.type === 'password')) throw safeError('ccs_auth_required');
    throw safeError('ccs_source_unavailable');
  }
}

async function dismissKnownNotices(page) {
  const snapshot = await checkSourcePage(page);
  const necessary = page.getByRole('button', { name: 'Pouze nutné cookies', exact: true });
  if (await necessary.isVisible()) await necessary.click();
  if (normalizedText(snapshot.text).includes('Brzy spustíme dvoufaktorové ověření') && normalizedText(snapshot.text).includes('Zkontrolujte si prosím, zda máte ve svém profilu uvedenou aktuální e-mailovou adresu.')) {
    const close = page.getByRole('button', { name: 'Close', exact: true });
    if (await close.count() === 1 && await close.isVisible()) await close.click();
  }
}

async function readTransactionPage(page, request, pageNumber, previous = null) {
  await page.goto(myFleetcorTransactionsUrl(request.from, request.to, pageNumber), { waitUntil: 'domcontentloaded' });
  await dismissKnownNotices(page);
  await waitForSourceElement(page, page.getByRole('heading', { name: 'Transakce', exact: true }));
  // Poll the rendered table as well as the footer: the portal can update the
  // footer before replacing the preceding page's rows.
  const deadline = Date.now() + 30000;
  let lastSnapshot;
  while (Date.now() < deadline) {
    lastSnapshot = await checkSourcePage(page);
    if (lastSnapshot.inputs.some(input => input.type === 'password')) throw safeError('ccs_auth_required');
    if (lastSnapshot.tableVisible) {
      try { return myFleetcorTableEvidence(lastSnapshot, { ...request, page: pageNumber, expectedPages: previous?.pages ?? null, previousFingerprint: previous?.fingerprint ?? null }); }
      catch (error) { if (error.code === 'ccs_batch_requires_smaller_window') throw error; }
    }
    await page.waitForTimeout(200);
  }
  throw safeError('ccs_incomplete_export');
}

async function readExportBlob(page) {
  let key;
  try {
    await page.locator('#transactions-download-button').click();
    const excel = page.getByText('Excel (.xlsx)', { exact: true });
    await waitForSourceElement(page, excel, 15000);
    key = `__smartCcsExport_${crypto.randomUUID().replace(/-/g, '')}`;
    await page.evaluate(installMyFleetcorBlobCapture, { key, maxBytes: CCS_EXPORT_MAX_BYTES });
    await excel.click();
    await page.waitForFunction(value => Boolean(window[value]?.result || window[value]?.error), key, { timeout: 30000 });
    const captured = await page.evaluate(value => ({ result: window[value]?.result || null, error: window[value]?.error || null }), key);
    if (captured.error) throw safeError(captured.error);
    if (!captured.result || !Number.isSafeInteger(captured.result.size) || captured.result.size < 1 || captured.result.size > CCS_EXPORT_MAX_BYTES || typeof captured.result.base64 !== 'string' || captured.result.base64.length > Math.ceil(CCS_EXPORT_MAX_BYTES / 3) * 4) throw safeError('ccs_export_transport_unavailable');
    const binary = atob(captured.result.base64);
    if (binary.length !== captured.result.size) throw safeError('ccs_export_transport_unavailable');
    return Uint8Array.from(binary, character => character.charCodeAt(0));
  } catch (error) {
    if (!SAFE_ERRORS.has(error?.code)) await checkSourcePage(page);
    throw safeError(SAFE_ERRORS.has(error?.code) ? error.code : 'ccs_export_transport_unavailable');
  } finally { if (key) await page.evaluate(value => window[value]?.cleanup?.(), key).catch(() => {}); }
}

// A factory keeps pure tests independent of launching a real browser. The
// production entry point below loads the pinned Cloudflare library lazily.
export function createMyFleetcorAcquirer(launch) {
  return async function acquire(request, env) {
    const { from, to, account, signal } = request;
    myFleetcorMonthWindow(from, to);
    if (!getMyFleetcorSourceConfiguration(env).configured) throw safeError('ccs_source_not_configured');
    if (account !== env.CCS_ACCOUNT_ID) throw safeError('account_mismatch');
    if (signal?.aborted) throw safeError('ccs_source_timeout');
    let browser, closePromise, rejectAbort, phase = 'source_launch';
    const close = () => browser ? closePromise ||= Promise.resolve().then(() => browser.close()).catch(() => {}) : Promise.resolve();
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const onAbort = () => { rejectAbort(safeError('ccs_source_timeout')); void close(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const operation = async () => {
        browser = await launch(env.BROWSER, { keep_alive: 180000 });
        if (signal?.aborted) { await close(); throw safeError('ccs_source_timeout'); }
        // UTC applies only to the observed calendar bookmark representation;
        // transaction timestamps and units remain unverified source evidence.
        const context = await browser.newContext({ locale: 'cs-CZ', timezoneId: 'UTC', acceptDownloads: false });
        const page = await context.newPage();
        page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(30000);
        phase = 'source_login';
        await page.goto(`${ORIGIN}/cs/ucx/login/`, { waitUntil: 'domcontentloaded' });
        await dismissKnownNotices(page);
        await checkSourcePage(page);
        await page.locator('input[name="username"]').fill(env.CCS_USERNAME);
        await page.locator('input[name="password"]').fill(env.CCS_PASSWORD);
        await page.locator('button[aria-label="submit-button"]').click();
        // Exactly one login submission. Any challenge stops this source run.
        try { await page.getByRole('heading', { name: 'Domovská stránka', exact: true }).waitFor({ state: 'visible', timeout: 30000 }); }
        catch { const failed = await checkSourcePage(page); if (!failed.homeVisible) throw safeError('ccs_auth_required'); }
        await checkSourcePage(page); await dismissKnownNotices(page);
        phase = 'source_account';
        await page.goto(`${ORIGIN}/cs/ucx/my-account/account-details/`, { waitUntil: 'domcontentloaded' });
        await waitForSourceElement(page, page.getByText('Číslo účtu', { exact: true }));
        const accountSnapshot = await checkSourcePage(page);
        const accounts = [...new Set(accountSnapshot.text.match(/\bD\d{6}\b/g) || [])];
        if (accounts.length !== 1 || accounts[0] !== account) throw safeError('account_mismatch');
        phase = 'source_period';
        const first = await readTransactionPage(page, request, 1);
        const last = first.pages > 1 ? await readTransactionPage(page, request, first.pages, first) : first;
        if (last.grossMinor !== first.grossMinor || last.rowCount === null) throw safeError('ccs_incomplete_export');
        // Export from page 1 and require unchanged visible totals/page count.
        const ready = first.pages > 1 ? await readTransactionPage(page, request, 1) : first;
        if (ready.grossMinor !== first.grossMinor || ready.pages !== first.pages || ready.visibleRows !== first.visibleRows || ready.fingerprint !== first.fingerprint) throw safeError('ccs_incomplete_export');
        phase = 'source_export';
        const bytes = await readExportBlob(page);
        const evidence = { account, from, to, rowCount: last.rowCount, grossMinor: first.grossMinor, currency: 'CZK' };
        phase = 'source_validate';
        verifyMyFleetcorMatrix(await readCcsXlsx(bytes), { account, from, to, evidence });
        await checkSourcePage(page);
        return { bytes, format: 'xlsx', from, to, complete: true, evidence };
      };
      return await Promise.race([operation(), aborted]);
    } catch (error) {
      if (signal?.aborted) throw ccsSanitizedError(safeError('ccs_source_timeout'), phase);
      throw ccsSanitizedError(safeError(SAFE_ERRORS.has(error?.code) ? error.code : 'ccs_source_unavailable'), phase);
    } finally { signal?.removeEventListener('abort', onAbort); await close(); }
  };
}

export async function acquireMyFleetcorExport(request, env) {
  if (!getMyFleetcorSourceConfiguration(env).configured) throw safeError('ccs_source_not_configured');
  try {
    const { launch } = await import('@cloudflare/playwright');
    return await createMyFleetcorAcquirer(launch)(request, env);
  } catch (error) {
    throw ccsSanitizedError(SAFE_ERRORS.has(error?.code) ? error : safeError('ccs_source_unavailable'), 'source_launch');
  }
}
