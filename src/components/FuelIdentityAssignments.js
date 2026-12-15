const API = '/api/fleet/fuel-assignments';
const PAGE_SIZE = 25;
const mounted = new WeakMap();
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const number = value => new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 6 }).format(Number(value) || 0);
const SYSTEMS = [
  { id: 'orwii_vehicle_id', source: 'orwii', type: 'vehicle', label: 'ORWII · ID vozidla' },
  { id: 'orwii_fuel_chip', source: 'orwii', type: 'vehicle', label: 'ORWII · čip vozidla' },
  { id: 'orwii_driver_id', source: 'orwii', type: 'person', label: 'ORWII · ID osoby' },
  { id: 'orwii_driver_chip', source: 'orwii', type: 'person', label: 'ORWII · osobní čip' },
  { id: 'ccs_card', source: 'ccs', type: 'vehicle', label: 'CCS · karta' }
];
const REASONS = {
  fuel_identity_forbidden: 'K osobním vazbám a jejich potvrzování nemáte oprávnění.',
  fuel_identity_account_not_configured: 'Chybí potvrzený zákaznický účet zdroje. Správce jej musí nejdříve nastavit.',
  fuel_identity_schema_missing: 'Evidence historie vazeb ještě není připravená. Je potřeba dokončit její aktivaci.',
  fuel_identity_scope_mismatch: 'Nastavený účet zdroje se změnil. Obnovte seznam a připravte nový náhled.',
  fuel_identity_overlap: 'Ve stejném období už existuje přidělení tohoto identifikátoru. Upravte období nebo nejdříve ukončete původní vazbu.',
  fuel_identity_preview_changed: 'Podklady se od náhledu změnily. Připravte nový náhled.',
  fuel_identity_scope_changed: 'Vazby mezitím změnil jiný požadavek. Obnovte seznam a připravte nový náhled.',
  fuel_identity_target_not_found: 'Vybraný cíl již není doložený v evidenci vozidel nebo zaměstnanců. Obnovte seznam.',
  fuel_identity_scan_limit: 'Období obsahuje příliš mnoho záznamů pro bezpečný náhled. Zvolte kratší platnost.',
  fuel_identity_source_changed: 'Během načítání se změnily zdrojové výdeje. Obnovte seznam a připravte nový náhled.',
  fuel_identity_source_revision_missing: 'Kontrola změn zdrojových výdejů ještě není připravená. Správce musí dokončit její aktivaci.',
  fuel_identity_invalid_interval: 'Zadejte platné datum a čas s pásmem. Konec musí být později než začátek.',
  fuel_identity_invalid_input: 'Zkontrolujte identifikátor, cílový záznam a podklad rozhodnutí.',
  fuel_identity_confirmation_required: 'Potvrzení vyžaduje nový náhled dopadu.',
  fuel_identity_not_found: 'Vazbu již nelze dohledat. Obnovte seznam.',
  fuel_identity_request_conflict: 'Požadavek se neshoduje s původním rozhodnutím. Obnovte seznam a připravte nový náhled.',
  fuel_identity_read_failed: 'Podklady se nepodařilo spolehlivě načíst. Zkuste obnovit seznam.',
  vistos_master_unavailable: 'Hlavní evidence vozidel Vistos nyní není dostupná. Vazbu na vozidlo zatím nelze potvrdit.',
  vistos_vehicle_directory_count_missing: 'Vistos nepotvrdil celkový počet vozidel. Úplnost výběru zatím nelze ověřit; obnovte seznam.',
  vistos_vehicle_directory_changed: 'Evidence vozidel se během načítání změnila. Obnovte seznam a připravte nový náhled.',
  vistos_vehicle_directory_incomplete: 'Evidence vozidel se nenačetla celá. Obnovte seznam; neúplný výběr nelze použít k potvrzení.',
  vistos_vehicle_directory_limit: 'Evidence vozidel překračuje bezpečný limit výběru. Správce musí upravit načítání úplné evidence.',
  employee_directory_unavailable: 'Evidence zaměstnanců nyní není dostupná. Osobní vazbu zatím nelze potvrdit.'
};
const systemLabel = id => SYSTEMS.find(system => system.id === id)?.label || String(id || 'Neznámý systém');
const sourceLabel = source => source === 'orwii' ? 'ORWII' : source === 'ccs' ? 'CCS' : 'Neznámý zdroj';
const errorText = error => REASONS[error?.code] || (error?.status === 403 ? REASONS.fuel_identity_forbidden : error?.status === 401 ? 'Přihlášení již není platné. Přihlaste se znovu a obnovte seznam.' : error?.local ? error.message : REASONS.fuel_identity_read_failed);
const quantityText = product => product?.unit && product.unit !== 'unverified' && product.quantity != null && Number.isFinite(Number(product.quantity)) ? `${number(product.quantity)} ${product.unit}` : 'množství nebo jednotka nejsou ověřené';
const confirmable = result => result?.canConfirm === true && !result.overlaps?.length && (result.action !== 'create' || (!result.conflicts?.length && !(result.affected?.conflictedCount > 0)));

function displayTime(value) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', dateStyle: 'medium', timeStyle: 'short' }).format(date) : value ? 'Neověřený čas' : 'Bez konce';
}
function instantValid(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || +match[2] > 23 || +match[3] > 59 || +match[4] > 59) return false;
  const day = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== match[1]) return false;
  const zone = match[6];
  return (zone === 'Z' || (+zone.slice(1, 3) <= 14 && +zone.slice(4) <= 59 && (+zone.slice(1, 3) !== 14 || +zone.slice(4) === 0))) && Number.isFinite(Date.parse(value));
}
const localError = message => Object.assign(new Error(message), { local: true });

export function fuelIdentityAssignmentsMarkup({ view = 'assignments' } = {}) {
  const reviewing = view === 'review';
  return `<section class="fuel-identities" data-fuel-identities data-fuel-identities-root data-fia-view="${reviewing ? 'review' : 'assignments'}">
    <header class="fia-heading"><div><h2>${reviewing ? 'Tankování k přiřazení' : 'Čipy, karty a jejich přidělení'}</h2><p>${reviewing ? 'Návrhy z dosavadních výdejů. Platnost a podklad potvrzuje oprávněný pracovník.' : 'Potvrzené vazby na vozidla a osoby, včetně jejich historie.'}</p></div><button type="button" data-fia-refresh>Obnovit seznam</button></header>
    <p class="fia-status" data-fia-status role="status">Načítám zdroje a přidělení…</p>
    <div class="fia-notice fia-error" data-fia-error role="alert" hidden></div>
    <div class="fia-notice fia-success" data-fia-success role="status" hidden></div>
    <div class="fia-notice" data-fia-recovery hidden><p data-fia-recovery-copy></p><button type="button" data-fia-retry>Ověřit uložení</button></div>
    <div class="fia-sources" data-fia-sources></div>
    <div data-fia-content hidden>
      ${reviewing ? '<section class="fia-panel" data-fia-review><div class="fia-heading"><h3>Návrhy k prověření</h3><span data-fia-review-count></span></div><p class="fia-help">Shoda dnešní SPZ nebo jména je návrh. Období zjištěných výdejů neurčuje platnost přidělení.</p><div data-fia-review-list role="status">Načítám návrhy…</div><div class="fia-pagination"><button type="button" data-fia-review-prev disabled>Předchozí návrhy</button><span data-fia-review-page></span><button type="button" data-fia-review-next disabled>Další návrhy</button></div></section>' : ''}
      <form class="fia-panel" data-fia-form novalidate autocomplete="off">
        <div class="fia-heading"><h3 data-fia-form-title>Nové přidělení</h3><button type="button" data-fia-cancel hidden>Zrušit úpravu</button></div>
        <p class="fia-notice" data-fia-form-block hidden></p>
        <div class="fia-grid" data-fia-create-fields>
          <label>Zdroj<select name="source"><option value="orwii">ORWII</option><option value="ccs">CCS</option></select></label>
          <label>Přiřazení k<select name="targetType"><option value="vehicle">Vozidlu nebo stroji</option><option value="person">Osobě</option></select></label>
          <label>Zdrojový identifikátor<select name="system"></select></label>
          <label><span data-fia-key-label>Hodnota identifikátoru</span><input name="externalKey" type="text" maxlength="160" required spellcheck="false" placeholder="Přesné ID nebo číslo čipu"></label>
          <label>Najít cílový záznam<input name="targetSearch" type="search" maxlength="160" placeholder="SPZ, název, jméno nebo ID"></label>
          <label class="fia-target-field"><span data-fia-target-label>Vozidlo z evidence Vistos</span><select name="targetId" required><option value="">Vyberte záznam</option></select></label>
          <p class="fia-account fia-full">Účet zdroje: <output data-fia-account>—</output><small>Účet se přebírá z ověřeného nastavení zdroje.</small></p>
        </div>
        <div class="fia-edit-summary" data-fia-edit-summary hidden></div>
        <div class="fia-grid">
          <label data-fia-from-field>Platí od · datum, čas a pásmo<input name="validFrom" type="text" maxlength="35" required spellcheck="false" placeholder="2026-12-15T08:00:00+01:00"></label>
          <label data-fia-to-field><span data-fia-to-label>Platí do · nepovinné</span><input name="validTo" type="text" maxlength="35" spellcheck="false" placeholder="2026-12-16T08:00:00+01:00"></label>
          <p class="fia-help fia-full" data-fia-time-help>Čas uvádějte s pásmem: například <code>2026-12-15T08:00:00+01:00</code>. V české zimě +01:00, v létě +02:00. Začátek se započítává, konec už do platnosti nepatří.</p>
          <label class="fia-full">Podklad a důvod rozhodnutí<input name="evidenceId" type="text" required minlength="8" maxlength="2000" placeholder="Číslo nebo odkaz na předávací protokol a důvod přidělení"></label>
        </div>
        <div class="fia-actions"><button type="submit" class="fia-primary" data-fia-preview-button>Zobrazit dopad na historii</button><small>Náhled nic neukládá. Potvrzení následuje až po kontrole dopadu.</small></div>
      </form>
      <section class="fia-panel fia-preview" data-fia-preview tabindex="-1" hidden></section>
      <section class="fia-panel"><div class="fia-heading"><h3>Historie přidělení</h3><span data-fia-count></span></div>
        <div class="fia-list-filters"><label>Zdroj v seznamu<select data-fia-list-source><option value="all">ORWII i CCS</option><option value="orwii">ORWII</option><option value="ccs">CCS</option></select></label><label>Vyhledat vazbu<input type="search" data-fia-list-search maxlength="160" placeholder="Identifikátor, cíl nebo podklad"></label></div>
        <div data-fia-list></div><div class="fia-pagination"><button type="button" data-fia-prev>Předchozí</button><span data-fia-page></span><button type="button" data-fia-next>Další</button></div>
      </section>
    </div>
  </section>`;
}

export function mountFuelIdentityAssignments(root) {
  const host = root?.matches?.('[data-fuel-identities-root],[data-fuel-identities]') ? root : root?.querySelector?.('[data-fuel-identities-root],[data-fuel-identities]');
  if (!host) return null;
  if (mounted.has(host)) return mounted.get(host);
  const $ = selector => host.querySelector(selector), form = $('[data-fia-form]');
  const field = name => form.elements.namedItem(name);
  const state = { data: null, mode: 'create', selected: null, preview: null, revision: 0, busy: '', serial: 0, page: 0, pending: null, receipt: null, proposals: null, proposalOffset: 0, proposalBusy: false, proposalSerial: 0, destroyed: false };
  const alive = () => !state.destroyed && host.isConnected;
  const allAssignments = () => ['orwii', 'ccs'].flatMap(source => state.data?.assignments?.[source]?.assignments || []);
  const source = id => state.data?.sources?.find(item => item.source === id);
  const targets = type => type === 'person' ? state.data?.candidates?.persons || [] : state.data?.candidates?.vehicles || [];
  const targetLabel = row => {
    const candidate = targets(row.targetType).find(target => target.id === row.targetId);
    if (!candidate) return row.targetId;
    return [candidate.plate, candidate.name, candidate.id].filter((value, index, list) => value && list.indexOf(value) === index).join(' · ');
  };
  const notice = (selector, message) => { const element = $(selector); element.textContent = message || ''; element.hidden = !message; };
  const clearError = () => notice('[data-fia-error]', '');

  async function api(body, query = '') {
    let response;
    try { response = await fetch(API + query, { credentials: 'same-origin', cache: 'no-store', ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) }); }
    catch { throw localError('Spojení se serverem se přerušilo.'); }
    let data;
    try { data = await response.json(); } catch { throw localError('Server nevrátil ověřitelný výsledek.'); }
    if (!response.ok) throw Object.assign(new Error(data?.error || REASONS.fuel_identity_read_failed), { code: data?.code, status: response.status });
    return data;
  }
  function invalidatePreview() {
    state.revision++;
    state.preview = null;
    $('[data-fia-preview]').hidden = true;
    $('[data-fia-preview]').replaceChildren();
  }
  function blockReason() {
    if (!state.data) return 'Podklady ještě nejsou načtené.';
    const sourceId = state.mode === 'create' ? field('source').value : state.selected?.source;
    if (!source(sourceId)?.configured || !source(sourceId)?.accountId) return REASONS.fuel_identity_account_not_configured;
    const assignments = state.data.assignments[sourceId];
    if (!assignments?.available) return REASONS[assignments?.reason] || REASONS.fuel_identity_schema_missing;
    if (state.mode !== 'create') return '';
    const type = field('targetType').value;
    if (type === 'person' && !state.data.candidates.personsReady) return REASONS.employee_directory_unavailable;
    if (type === 'vehicle' && !state.data.candidates.vehiclesReady) return REASONS[state.data.candidates.vehicleDirectory?.reason] || REASONS.vistos_master_unavailable;
    return targets(type).length ? '' : type === 'person' ? 'Evidence nevrátila žádného zaměstnance k výběru.' : 'Evidence Vistos nevrátila žádné vozidlo k výběru.';
  }
  function controls() {
    const locked = Boolean(state.pending) || state.busy === 'save', blocked = Boolean(blockReason());
    for (const element of form.querySelectorAll('input,select,button')) element.disabled = locked || !state.data;
    if (!locked && state.data) {
      field('targetType').disabled = field('source').value === 'ccs';
      field('targetId').disabled = state.mode !== 'create' || blocked;
      $('[data-fia-preview-button]').disabled = Boolean(state.busy) || blocked;
    }
    $('[data-fia-refresh]').disabled = Boolean(state.busy);
    $('[data-fia-retry]').disabled = Boolean(state.busy);
    host.setAttribute('aria-busy', state.busy ? 'true' : 'false');
    for (const button of host.querySelectorAll('[data-fia-edit]')) button.disabled = Boolean(state.busy || state.pending);
    for (const button of host.querySelectorAll('[data-fia-proposal]')) button.disabled = Boolean(state.busy || state.pending) || button.dataset.fiaUnavailable === 'true';
    const confirm = $('[data-fia-confirm]');
    if (confirm) confirm.disabled = Boolean(state.busy || state.pending) || !confirmable(state.preview?.result);
    const recovery = $('[data-fia-recovery]');
    recovery.hidden = !state.pending;
    if (state.pending) {
      $('[data-fia-recovery-copy]').textContent = state.receipt ? 'Server uložení potvrdil. Čeká se na kontrolu aktuálního seznamu.' : 'Výsledek potvrzení není ověřený. Ověření použije stejný požadavek, aby nevzniklo další rozhodnutí.';
      $('[data-fia-retry]').textContent = state.receipt ? 'Ověřit uložené rozhodnutí' : 'Ověřit / zopakovat stejné potvrzení';
    }
  }
  function renderTargets() {
    const selected = field('targetId').value, term = field('targetSearch').value.trim().toLocaleLowerCase('cs-CZ');
    const list = targets(field('targetType').value);
    const visible = list.filter(target => target.id === selected || [target.name, target.plate, target.id, target.status].some(value => String(value || '').toLocaleLowerCase('cs-CZ').includes(term)));
    field('targetId').innerHTML = '<option value="">Vyberte záznam</option>' + visible.map(target => `<option value="${esc(target.id)}">${esc([target.plate, target.name, target.id, target.status].filter((value, index, values) => value && values.indexOf(value) === index).join(' · '))}</option>`).join('');
    field('targetId').value = visible.some(target => target.id === selected) ? selected : '';
    $('[data-fia-target-label]').textContent = field('targetType').value === 'person' ? 'Osoba z evidence zaměstnanců' : 'Vozidlo nebo stroj z Vistosu';
  }
  function renderForm() {
    const creating = state.mode === 'create', closing = state.mode === 'close';
    $('[data-fia-create-fields]').hidden = !creating;
    $('[data-fia-edit-summary]').hidden = creating;
    $('[data-fia-from-field]').hidden = !creating;
    $('[data-fia-to-field]').hidden = !creating && !closing;
    $('[data-fia-time-help]').hidden = state.mode === 'revoke';
    $('[data-fia-cancel]').hidden = creating;
    $('[data-fia-form-title]').textContent = creating ? 'Nové přidělení' : closing ? 'Ukončení platnosti přidělení' : 'Zneplatnění chybného přidělení';
    $('[data-fia-to-label]').textContent = closing ? 'Nový konec platnosti · datum, čas a pásmo' : 'Platí do · nepovinné';
    if (creating) {
      if (field('source').value === 'ccs') field('targetType').value = 'vehicle';
      const currentSystem = field('system').value;
      const available = SYSTEMS.filter(system => system.source === field('source').value && system.type === field('targetType').value);
      field('system').innerHTML = available.map(system => `<option value="${esc(system.id)}">${esc(system.label)}</option>`).join('');
      if (available.some(system => system.id === currentSystem)) field('system').value = currentSystem;
      const card = field('system').value === 'ccs_card';
      $('[data-fia-key-label]').textContent = card ? 'Celé číslo CCS karty · 19 číslic' : 'Přesné ID nebo číslo čipu';
      field('externalKey').maxLength = card ? 19 : 160;
      field('externalKey').inputMode = card ? 'numeric' : 'text';
      $('[data-fia-account]').textContent = source(field('source').value)?.accountId || 'Zatím není potvrzený';
      renderTargets();
    } else if (state.selected) {
      const row = state.selected;
      $('[data-fia-edit-summary]').innerHTML = `<p><strong>${esc(systemLabel(row.system))} · ${esc(row.externalKey)}</strong><br>${esc(targetLabel(row))}</p><p>Platnost: ${esc(displayTime(row.validFrom))} – ${esc(displayTime(row.validTo))} · Europe/Prague</p><p>${closing ? 'Zkrácení ponechá dřívější část platnosti zachovanou.' : 'Zneplatnění označí celou vazbu jako chybnou, včetně minulosti. Původní rozhodnutí zůstane v historii.'}</p>`;
    }
    notice('[data-fia-form-block]', blockReason());
    controls();
  }
  function renderSources() {
    $('[data-fia-sources]').innerHTML = ['orwii', 'ccs'].map(sourceId => {
      const item = source(sourceId), assignments = state.data?.assignments?.[sourceId];
      const ready = item?.configured && item.accountId && assignments?.available;
      const reason = !item?.configured || !item?.accountId ? 'fuel_identity_account_not_configured' : assignments?.reason;
      return `<article class="fia-source"><div class="fia-heading"><strong>${sourceLabel(sourceId)}</strong><span class="fia-badge ${ready ? 'fia-badge-ready' : ''}">${ready ? 'Evidence připravená' : 'Čeká na nastavení'}</span></div><p>${ready ? 'Účet: ' + esc(item.accountId) : esc(REASONS[reason] || REASONS.fuel_identity_read_failed)}</p><small>${sourceId === 'orwii' ? 'ID a čipy vozidel i osob.' : 'Karta se přiřazuje k vozidlu. Držitel karty sám nepotvrzuje řidiče.'}</small></article>`;
    }).join('');
  }
  function renderList() {
    const term = $('[data-fia-list-search]').value.trim().toLocaleLowerCase('cs-CZ'), sourceId = $('[data-fia-list-source]').value;
    const rows = allAssignments().filter(row => (sourceId === 'all' || row.source === sourceId) && [row.externalKey, row.targetId, row.evidenceId, targetLabel(row)].some(value => String(value || '').toLocaleLowerCase('cs-CZ').includes(term)));
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    state.page = Math.min(state.page, pages - 1);
    const shown = rows.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
    $('[data-fia-count]').textContent = `${number(rows.length)} vazeb`;
    $('[data-fia-page]').textContent = `Strana ${state.page + 1} z ${pages}`;
    $('[data-fia-prev]').disabled = state.page === 0;
    $('[data-fia-next]').disabled = state.page + 1 >= pages;
    $('[data-fia-list]').innerHTML = shown.length ? `<table class="fia-table"><thead><tr><th>Zdroj a identifikátor</th><th>Cíl</th><th>Platnost · Europe/Prague</th><th>Podklad</th><th>Stav a akce</th></tr></thead><tbody>${shown.map(row => {
      const status = row.status === 'revoked' ? 'Zneplatněná' : row.validTo && Date.parse(row.validTo) <= Date.now() ? 'Ukončená' : Date.parse(row.validFrom) > Date.now() ? 'Budoucí' : 'Potvrzená';
      return `<tr><td data-label="Zdroj a identifikátor"><strong>${esc(systemLabel(row.system))}</strong><span>${esc(row.externalKey)}</span></td><td data-label="Cíl">${esc(targetLabel(row))}<small>${row.targetType === 'person' ? 'Osoba' : 'Vozidlo / stroj'}</small></td><td data-label="Platnost"><time title="${esc(row.validFrom)}">${esc(displayTime(row.validFrom))}</time><span>do ${esc(displayTime(row.validTo))}</span></td><td data-label="Podklad">${esc(row.evidenceId)}</td><td data-label="Stav a akce"><span class="fia-badge">${status}</span>${row.status === 'confirmed' ? `<div class="fia-row-actions"><button type="button" data-fia-edit="close" data-fia-id="${esc(row.id)}">${row.validTo ? 'Zkrátit platnost' : 'Ukončit'}</button><button type="button" class="fia-subtle-danger" data-fia-edit="revoke" data-fia-id="${esc(row.id)}">Zneplatnit</button></div>` : ''}<small>Verze ${esc(row.version)}</small></td></tr>`;
    }).join('')}</tbody></table>` : `<p class="fia-empty">${term || sourceId !== 'all' ? 'Zadanému filtru neodpovídá žádná načtená vazba.' : 'Zatím nejsou uložená potvrzená přidělení. Stav přípravy každého zdroje je uvedený výše.'}</p>`;
    controls();
  }
  function renderProposals() {
    const data = state.proposals, rows = data?.rows || [];
    $('[data-fia-review-count]').textContent = `${number(data?.pagination?.total)} návrhů`;
    $('[data-fia-review-page]').textContent = rows.length ? `${state.proposalOffset + 1}–${state.proposalOffset + rows.length}` : 'Žádné načtené návrhy';
    $('[data-fia-review-prev]').disabled = state.proposalBusy || state.proposalOffset === 0;
    $('[data-fia-review-next]').disabled = state.proposalBusy || data?.pagination?.nextOffset == null;
    $('[data-fia-review-list]').innerHTML = rows.length ? `<div class="fia-proposals">${rows.map(row => {
      const candidates = Array.isArray(row.candidates) ? row.candidates : [];
      const quantities = Array.isArray(row.quantityByProduct) ? row.quantityByProduct : [];
      const blocked = !row.system ? 'Ve zdroji chybí ID nebo čip. Bez doloženého identifikátoru nelze vytvořit vazbu.' : !data.accountConfigured ? REASONS.fuel_identity_account_not_configured : !data.evidenceAvailable ? REASONS[data.evidenceReason] || REASONS.fuel_identity_schema_missing : '';
      return `<article class="fia-proposal"><div class="fia-heading"><strong>${esc(row.sourceName || row.licensePlate || row.externalKey || 'Chybějící identita')}</strong><span class="fia-badge">${row.targetType === 'person' ? 'Osoba' : 'Vozidlo / stroj'}</span></div>
        <p>${esc(systemLabel(row.system))} · ${esc(row.externalKey || 'Identifikátor chybí')}</p>
        <p><strong>${number(row.transactionCount)} výdejů</strong> · ${esc(row.observedFrom ? displayTime(row.observedFrom) : 'Čas neuvedený')} – ${esc(row.observedTo ? displayTime(row.observedTo) : 'Čas neuvedený')}</p>
        ${quantities.length ? `<p class="fia-help">${quantities.map(product => `${esc(product.product || 'Neuvedený produkt')}: ${esc(quantityText(product))}`).join(' · ')}</p>` : ''}
        ${candidates.length ? `<p class="fia-help">Kandidáti: ${candidates.map(candidate => esc([candidate.plate, candidate.name, candidate.id].filter((value, index, list) => value && list.indexOf(value) === index).join(' · '))).join('; ')}${row.candidateCount > candidates.length ? ` · dalších ${number(row.candidateCount - candidates.length)}` : ''}</p>` : '<p class="fia-help">Podle dostupných podkladů nebyl doložen jednoznačný kandidát.</p>'}
        ${row.reviewStatus === 'conflict' ? '<p class="fia-review-warning">Návrh obsahuje konflikt identity. Před potvrzením jej prověřte.</p>' : ''}
        ${row.reasons?.includes('source_labels_changed_over_time') ? '<p class="fia-review-warning">Název nebo SPZ se v historii měnily. Každé období ověřte samostatně.</p>' : ''}
        ${row.reasons?.includes('source_plate_suffix_requires_specific_evidence') ? '<p class="fia-review-warning">Zdroj používá variantu SPZ s příponou. Vyžaduje konkrétní doklad přidělení.</p>' : ''}
        ${blocked ? `<p class="fia-review-warning">${esc(blocked)}</p>` : ''}
        <button type="button" data-fia-proposal="${esc(row.key)}" data-fia-unavailable="${row.canCreateAssignment !== true}">Připravit přidělení</button></article>`;
    }).join('')}</div>` : '<p class="fia-empty">V načtených podkladech nejsou návrhy k přiřazení.</p>';
    controls();
  }
  async function loadProposals(offset = state.proposalOffset) {
    if (!$('[data-fia-review]') || !state.data) return;
    const serial = ++state.proposalSerial;
    state.proposalBusy = true;
    $('[data-fia-review-prev]').disabled = true; $('[data-fia-review-next]').disabled = true;
    try {
      const data = await api(undefined, `?view=review&limit=${PAGE_SIZE}&offset=${offset}`);
      if (!alive() || serial !== state.proposalSerial) return;
      if (!Array.isArray(data?.rows) || !Number.isSafeInteger(data.pagination?.total) || data.pagination.total < 0 || data.pagination.offset !== offset) throw localError('Návrhy nebyly načtené úplně.');
      state.proposals = data; state.proposalOffset = offset;
      renderProposals();
    } catch (error) {
      if (alive() && serial === state.proposalSerial) {
        state.proposals = null;
        $('[data-fia-review-list]').textContent = errorText(error);
        $('[data-fia-review-count]').textContent = 'Návrhy nejsou ověřené';
        $('[data-fia-review-page]').textContent = '';
      }
    } finally { if (serial === state.proposalSerial) { state.proposalBusy = false; if (alive() && state.proposals) renderProposals(); } }
  }
  function prefillProposal(key) {
    if (state.busy || state.pending) return;
    const row = state.proposals?.rows.find(item => item.key === key);
    if (!row || row.canCreateAssignment !== true || row.accountId !== source(row.source)?.accountId) throw localError('Účet nebo podklady návrhu se změnily. Obnovte seznam.');
    state.mode = 'create'; state.selected = null;
    form.reset(); invalidatePreview(); clearError(); notice('[data-fia-success]', '');
    field('source').value = row.source; field('targetType').value = row.targetType;
    renderForm(); field('system').value = row.system; field('externalKey').value = row.externalKey;
    field('targetId').value = targets(row.targetType).some(target => target.id === row.suggestedTargetId) ? row.suggestedTargetId : '';
    field('validFrom').value = ''; field('validTo').value = ''; field('evidenceId').value = '';
    renderForm();
    $('[data-fia-status]').textContent = 'Návrh je předvyplněný. Zkontrolujte cíl a doložte platnost od–do i podklad rozhodnutí.';
    field('validFrom').focus();
  }
  async function load({ invalidate = true } = {}) {
    if (invalidate && !state.pending) invalidatePreview();
    const serial = ++state.serial;
    $('[data-fia-status]').textContent = 'Načítám zdroje a přidělení…';
    try {
      const data = await api();
      if (!alive() || serial !== state.serial) return null;
      if (!Array.isArray(data?.sources) || !data.assignments || !data.candidates || !Array.isArray(data.candidates.vehicles) || !Array.isArray(data.candidates.persons)) throw localError('Server vrátil neúplné podklady pro přidělení.');
      const firstLoad = !state.data;
      state.data = data;
      if (firstLoad && !state.pending) field('source').value = data.sources.find(item => item.configured && data.assignments[item.source]?.available)?.source || 'orwii';
      $('[data-fia-content]').hidden = false;
      renderSources(); renderForm(); renderList();
      $('[data-fia-status]').textContent = 'Načtena aktuální historie. Zobrazené časy jsou v Europe/Prague.';
      await loadProposals();
      return data;
    } catch (error) {
      if (alive() && serial === state.serial) {
        state.data = null;
        $('[data-fia-content]').hidden = true;
        $('[data-fia-sources]').replaceChildren();
        $('[data-fia-list]').replaceChildren();
        $('[data-fia-edit-summary]').replaceChildren();
        field('targetId').innerHTML = '<option value="">Vyberte záznam</option>';
        state.proposals = null; state.proposalSerial++;
        $('[data-fia-review-list]')?.replaceChildren();
        invalidatePreview();
        $('[data-fia-status]').textContent = 'Aktuální evidenci se nepodařilo ověřit.';
        notice('[data-fia-error]', errorText(error));
        controls();
      }
      throw error;
    }
  }
  function decisionInput() {
    const reason = blockReason();
    if (reason) throw localError(reason);
    const evidenceId = field('evidenceId').value.trim();
    if (evidenceId.length < 8 || evidenceId.length > 2000 || /[\u0000-\u001f\u007f]/.test(evidenceId)) throw localError('Doplňte konkrétní podklad a důvod rozhodnutí, nejméně 8 znaků na jednom řádku.');
    const validTo = field('validTo').value.trim();
    if (state.mode !== 'create') {
      const selected = allAssignments().find(row => row.id === state.selected?.id);
      if (!selected || selected.version !== state.selected.version) throw localError(REASONS.fuel_identity_scope_changed);
      if (state.mode === 'close' && (!instantValid(validTo) || Date.parse(validTo) <= Date.parse(selected.validFrom) || (selected.validTo && Date.parse(validTo) >= Date.parse(selected.validTo)))) throw localError('Nový konec musí mít uvedené pásmo, být po začátku a dříve než dosavadní konec.');
      return { id: selected.id, expectedVersion: selected.version, evidenceId, ...(state.mode === 'close' ? { validTo } : {}) };
    }
    const sourceId = field('source').value, targetType = field('targetType').value, system = field('system').value, externalKey = field('externalKey').value.trim(), targetId = field('targetId').value, validFrom = field('validFrom').value.trim();
    if (!SYSTEMS.some(item => item.id === system && item.source === sourceId && item.type === targetType)) throw localError('Vyberte odpovídající zdrojový systém.');
    if (!externalKey || externalKey.length > 160 || /[\u0000-\u001f\u007f]/.test(externalKey) || (system === 'ccs_card' && !/^\d{19}$/.test(externalKey)) || (system.endsWith('_chip') && (!/^[a-z0-9\s:_-]+$/i.test(externalKey) || !/[a-z0-9]/i.test(externalKey)))) throw localError(system === 'ccs_card' ? 'Zadejte všech 19 číslic CCS karty včetně úvodních nul.' : 'Zadejte přesné ID nebo platné číslo čipu.');
    if (!targets(targetType).some(target => target.id === targetId)) throw localError('Vyberte konkrétní cíl z hlavní evidence.');
    if (!instantValid(validFrom) || (validTo && (!instantValid(validTo) || Date.parse(validTo) <= Date.parse(validFrom)))) throw localError(REASONS.fuel_identity_invalid_interval);
    return { source: sourceId, accountId: source(sourceId).accountId, system, externalKey, targetType, targetId, validFrom, validTo: validTo || null, evidenceId };
  }
  function renderPreview() {
    const result = state.preview.result, row = result.after || result.assignment, affected = result.affected;
    const label = state.mode === 'create' ? 'Potvrdit vytvoření vazby' : state.mode === 'close' ? 'Potvrdit ukončení platnosti' : 'Potvrdit zneplatnění vazby';
    const products = Array.isArray(affected.products) ? affected.products : [];
    $('[data-fia-preview]').innerHTML = `<h3>Náhled dopadu · dosud neuloženo</h3><dl class="fia-preview-details"><div><dt>Identifikátor</dt><dd>${esc(systemLabel(row.system))} · ${esc(row.externalKey)}</dd></div><div><dt>Cíl</dt><dd>${esc(targetLabel(row))}</dd></div><div><dt>Platnost po potvrzení</dt><dd>${state.mode === 'revoke' ? 'Celá vazba bude zneplatněná.' : esc(displayTime(row.validFrom)) + ' – ' + esc(displayTime(row.validTo)) + ' · Europe/Prague'}</dd></div><div><dt>Podklad rozhodnutí</dt><dd>${esc(state.preview.input.evidenceId)}</dd></div></dl>
      <div class="fia-impact"><strong>${number(affected.count)}</strong><span>historických výdejů v dotčeném rozsahu</span></div>
      ${products.length ? `<ul class="fia-products">${products.map(product => `<li><strong>${esc(product.product || 'Neuvedený produkt')}</strong><span>${number(product.count)} výdejů · ${esc(quantityText(product))}</span></li>`).join('')}</ul>` : '<p>V dotčeném rozsahu nejsou načtené historické výdeje.</p>'}
      <p class="fia-help">${number(affected.legacyAssignedCount)} výdejů má dřívější uložené přiřazení. Počet dotčených výdejů sám nepotvrzuje, že bude možné všechny jednoznačně přiřadit.</p>
      ${result.overlaps?.length ? `<div class="fia-notice fia-error"><strong>Překryv existující platnosti · nelze potvrdit</strong>${result.overlaps.map(overlap => `<p>${esc(overlap.targetId)} · ${esc(displayTime(overlap.validFrom))} – ${esc(displayTime(overlap.validTo))}</p>`).join('')}</div>` : ''}
      ${affected.conflictedCount > 0 || result.conflicts?.length ? `<div class="fia-notice ${result.action === 'create' ? 'fia-error' : ''}"><strong>${number(affected.conflictedCount || result.conflicts.length)} výdejů s rozporem potvrzených identit${result.action === 'create' ? ' · nelze potvrdit' : ' po této opravě'}</strong><p>${result.action === 'create' ? 'Jiný doložený identifikátor směřuje ve stejném výdeji na odlišný cíl. Nejprve prověřte původní přidělení a jejich platnost.' : 'Tuto opravu lze potvrdit podle náhledu. Zbývající rozpory vyžadují samostatnou kontrolu dalších vazeb.'}</p>${(result.conflicts || []).slice(0, 5).map(conflict => `<p>Výdej ${esc(conflict.id)} · ${conflict.targetType === 'person' ? 'osoba' : 'vozidlo'} · ${esc((conflict.candidateTargetIds || []).join(' / '))}</p>`).join('')}${result.conflicts?.length > 5 ? '<p>Zobrazeno prvních 5 ukázek konfliktu.</p>' : ''}</div>` : ''}
      <p>${esc(result.message || 'Potvrzení uloží časovou vazbu. Zdrojové výdeje a jejich množství se nemění.')}</p>
      <button type="button" class="${state.mode === 'revoke' ? 'fia-danger' : 'fia-primary'}" data-fia-confirm>${label}</button>`;
    $('[data-fia-preview]').hidden = false;
    controls();
    $('[data-fia-preview]').focus({ preventScroll: true });
  }
  async function preview() {
    if (state.busy || state.pending) return;
    clearError(); notice('[data-fia-success]', ''); invalidatePreview();
    const input = decisionInput(), revision = state.revision, action = state.mode;
    state.busy = 'preview'; controls();
    try {
      const result = await api({ ...input, action: 'preview', decisionAction: action });
      if (!alive() || revision !== state.revision) return;
      if (!/^[a-f0-9]{64}$/.test(result?.previewToken || '') || !Number.isSafeInteger(result.scopeVersion) || !result.affected || !Number.isSafeInteger(result.affected.count) || result.action !== action || !(result.after || result.assignment)) throw localError('Náhled neobsahuje ověřitelný výsledek.');
      state.preview = { result, input, action, revision };
      renderPreview();
    } finally { state.busy = ''; if (alive()) controls(); }
  }
  function resetForm() {
    const previousSource = state.selected?.source || field('source').value;
    state.mode = 'create'; state.selected = null;
    form.reset(); field('source').value = previousSource; invalidatePreview(); renderForm();
  }
  async function readback() {
    const data = await load({ invalidate: false });
    if (!data || !state.receipt) return false;
    const expected = state.receipt.assignment;
    const actual = allAssignments().find(row => row.id === expected?.id);
    if (!actual || actual.version < expected.version || (actual.version === expected.version && ['source', 'accountId', 'system', 'externalKey', 'targetType', 'targetId', 'validFrom', 'validTo', 'status'].some(key => (actual[key] ?? null) !== (expected[key] ?? null)))) throw localError('Uložené rozhodnutí zatím neodpovídá načtenému seznamu. Zopakujte kontrolu.');
    const changedAfter = actual.version > expected.version;
    state.pending = null; state.receipt = null;
    resetForm(); renderList(); clearError();
    notice('[data-fia-success]', changedAfter ? 'Uložení je potvrzené. Seznam už obsahuje i novější změnu této vazby.' : 'Rozhodnutí je uložené a ověřené v aktuálním seznamu.');
    host.dispatchEvent(new CustomEvent('fuel-identities-changed', { bubbles: true }));
    return true;
  }
  async function persist() {
    if (state.busy) return;
    clearError();
    if (!state.pending) {
      const approved = state.preview;
      if (!approved || !confirmable(approved.result) || approved.revision !== state.revision || JSON.stringify(approved.input) !== JSON.stringify(decisionInput())) throw localError('Údaje se změnily. Nejdříve připravte nový náhled.');
      state.pending = { ...approved.input, action: approved.action, previewToken: approved.result.previewToken, expectedScopeVersion: approved.result.scopeVersion, requestId: `fuel-ui:${crypto.randomUUID()}` };
    }
    state.busy = 'save'; controls();
    try {
      if (!state.receipt) {
        const receipt = await api(state.pending);
        if (!alive()) return;
        if (receipt?.saved !== true || !receipt.assignment?.id || !Number.isSafeInteger(receipt.assignment.version) || receipt.requestId !== state.pending.requestId) throw localError('Server nepotvrdil přesný výsledek rozhodnutí.');
        state.receipt = receipt;
      }
      await readback();
    } catch (error) {
      if (alive()) {
        if (!state.receipt && error.status >= 400 && error.status < 500) {
          state.pending = null; invalidatePreview();
          await load({ invalidate: false }).catch(() => null);
        } else if (!state.receipt) {
          // Read the current list after an uncertain reply; any explicit retry retains the same request ID.
          await load({ invalidate: false }).catch(() => null);
        }
        notice('[data-fia-error]', errorText(error));
      }
    } finally { state.busy = ''; if (alive()) controls(); }
  }
  function edit(row, mode) {
    if (state.busy || state.pending || row.status !== 'confirmed') return;
    invalidatePreview(); clearError(); notice('[data-fia-success]', '');
    state.mode = mode; state.selected = row;
    field('validTo').value = ''; field('evidenceId').value = '';
    renderForm(); field(mode === 'close' ? 'validTo' : 'evidenceId').focus();
  }
  const run = fn => event => { event?.preventDefault(); Promise.resolve().then(() => fn(event)).catch(error => { if (alive()) notice('[data-fia-error]', errorText(error)); }); };
  form.addEventListener('submit', run(preview));
  function fieldChanged(event) {
    if (state.pending) return;
    invalidatePreview(); notice('[data-fia-success]', '');
    if (event.target.name === 'source' || event.target.name === 'targetType') { field('targetId').value = ''; field('targetSearch').value = ''; renderForm(); }
    else if (event.target.name === 'system') renderForm();
    else if (event.target.name === 'targetSearch') renderTargets();
    controls();
  }
  form.addEventListener('input', fieldChanged);
  form.addEventListener('change', fieldChanged);
  $('[data-fia-cancel]').addEventListener('click', () => { if (!state.busy && !state.pending) { resetForm(); clearError(); } });
  $('[data-fia-refresh]').addEventListener('click', run(async () => { if (state.busy) return; clearError(); state.busy = 'load'; controls(); try { await load(); } finally { state.busy = ''; if (alive()) controls(); } }));
  $('[data-fia-retry]').addEventListener('click', run(persist));
  host.addEventListener('click', event => {
    const confirm = event.target.closest('[data-fia-confirm]');
    if (confirm && !confirm.disabled) return run(persist)(event);
    const proposal = event.target.closest('[data-fia-proposal]');
    if (proposal && !proposal.disabled) return run(() => prefillProposal(proposal.dataset.fiaProposal))(event);
    const button = event.target.closest('[data-fia-edit]');
    if (button && !button.disabled) { const row = allAssignments().find(item => item.id === button.dataset.fiaId); if (row) edit(row, button.dataset.fiaEdit); }
  });
  for (const selector of ['[data-fia-list-source]', '[data-fia-list-search]']) $(selector).addEventListener('input', () => { state.page = 0; renderList(); });
  $('[data-fia-prev]').addEventListener('click', () => { state.page = Math.max(0, state.page - 1); renderList(); });
  $('[data-fia-next]').addEventListener('click', () => { state.page++; renderList(); });
  $('[data-fia-review-prev]')?.addEventListener('click', run(() => loadProposals(Math.max(0, state.proposalOffset - PAGE_SIZE))));
  $('[data-fia-review-next]')?.addEventListener('click', run(() => state.proposals?.pagination.nextOffset != null ? loadProposals(state.proposals.pagination.nextOffset) : null));
  const controller = { refresh: () => load(), destroy: () => { state.destroyed = true; state.serial++; }, ready: null };
  mounted.set(host, controller);
  state.busy = 'load'; controls();
  controller.ready = load().catch(() => null).finally(() => { state.busy = ''; if (alive()) controls(); });
  return controller;
}
