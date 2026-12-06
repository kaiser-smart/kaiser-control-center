const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const money = (minor, currency) => currency && /^[A-Z]{3}$/.test(currency) ? new Intl.NumberFormat('cs-CZ', { style:'currency', currency }).format(minor / 100) : `${new Intl.NumberFormat('cs-CZ', { minimumFractionDigits:2 }).format(minor / 100)} (měna neověřena)`;
const date = v => v ? new Date(v).toLocaleString('cs-CZ', { timeZone:'Europe/Prague' }) : 'Dosud neproběhla';
const states = { accepted:'Zahrnuto do nákladů',review:'K prověření',duplicate:'Propojená duplicita',blocked:'Čeká na zásah správce',queued:'Ve frontě',running:'Probíhá',retry:'Čeká na opakování',succeeded:'Dokončeno' };
const sourceReasons = {
  ccs_account_not_configured:'Je potřeba nastavit účet CCS.',
  ccs_credentials_not_configured:'Chybí přístup pro automatické stažení výpisu.',
  ccs_browser_not_configured:'Cloudové stahování výpisů není připravené.',
  ccs_source_not_configured:'Připojení k CCS není dokončené.',
  ccs_automatic_channel_not_verified:'Automatické stahování zatím nebylo ověřené.',
  ccs_mfa_required:'CCS vyžaduje ověření přihlášení. Je potřeba zásah správce.',
  ccs_captcha_required:'CCS vyžaduje ruční ověření. Automatický běh je pozastavený.',
  ccs_authentication_failed:'CCS odmítlo přihlášení. Zkontrolujte přístup pro automatický import.',
  ccs_login_unavailable:'Přihlášení do CCS nyní není dostupné.',
  ccs_source_unavailable:'Portál CCS nyní není dostupný.',
  ccs_source_timeout:'Portál CCS neodpověděl včas. Běh se bezpečně zopakuje.',
  ccs_export_transport_unavailable:'Výpis se nepodařilo bezpečně převzít. Je potřeba kontrola připojení.',
  ccs_export_unavailable:'Výpis pro zvolený měsíc zatím není dostupný.',
  ccs_incomplete_export:'Úplnost výpisu není potvrzená. Data nebyla přijata.',
  ccs_export_evidence_invalid:'Kontrola účtu nebo období výpisu neprošla.',
  ccs_export_totals_mismatch:'Počet transakcí nebo částka nesouhlasí s portálem CCS.',
  ccs_batch_requires_smaller_window:'Výpis je příliš rozsáhlý pro jeden import. Je potřeba rozdělit období.',
  schema_changed:'Formát výpisu se změnil. Import čeká na kontrolu.',
  account_mismatch:'Účet ve výpisu neodpovídá připojenému účtu CCS.'
};
export function ccsFuelMarkup() {
  return `<section class="ccs" data-ccs-root><header class="ccs-header"><div><p>SMART ODPADY / VOZIDLA</p><h1>Tankování CCS</h1><p>Nákupy, náklady a kontrola přiřazení.</p></div><a href="/sledovani-vozidel" data-link>Poloha vozidel →</a></header><div data-ccs-status aria-live="polite">Načítám stav spojení…</div><form class="ccs-filters" data-ccs-filter><label>Od<input type="date" name="from"></label><label>Do<input type="date" name="to"></label><label>SPZ<input name="plate" placeholder="Např. 1AB2345" list="ccs-plates"></label><label>Řidič<select name="driver"><option value="">Všichni</option></select></label><label>Karta<input name="card" inputmode="numeric" placeholder="Poslední 4 číslice" minlength="4" maxlength="19" pattern="[0-9]{4,19}"></label><label>Produkt<input name="product" list="ccs-products" placeholder="Všechny produkty"></label><label>Stav<select name="state"><option value="">Všechny</option><option value="accepted">Zahrnuto do nákladů</option><option value="review">K prověření</option><option value="duplicate">Duplicity</option></select></label><button type="submit" class="primary-action">Zobrazit</button></form><datalist id="ccs-plates"></datalist><datalist id="ccs-products"></datalist><p data-ccs-error role="alert"></p><div data-ccs-summary></div><div class="ccs-toolbar"><h2>Transakce</h2><button type="button" data-ccs-export hidden>Export přehledu</button></div><p data-ccs-count></p><div class="ccs-table" data-ccs-table></div><div class="ccs-pager"><button type="button" data-ccs-prev disabled>Předchozí</button><button type="button" data-ccs-next disabled>Další</button></div><div data-ccs-analytics></div><dialog data-ccs-dialog class="ccs-dialog"></dialog></section>`;
}
export async function mountCcsFuel(root, { canManage = false, canExport = false } = {}) {
  if (!root || root.dataset.mounted) return; root.dataset.mounted = 'true';
  const $ = s => root.querySelector(s), error = $('[data-ccs-error]'); let offset = 0, next = null, report, current, options = { vehicles:[], drivers:[] }, revision = 0;
  const api = async (params = '', body) => {
    const response = await fetch('/api/ccs' + (params ? '?' + params : ''), { credentials:'same-origin', cache:'no-store', ...(body ? { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) } : {}) });
    const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Načtení se nezdařilo.'); return data;
  };
  const filter = () => { const p = new URLSearchParams(new FormData($('[data-ccs-filter]'))); for (const [key, value] of [...p]) if (!value) p.delete(key); p.set('offset', offset); return p; };
  const run = fn => async event => { event?.preventDefault(); error.textContent = ''; try { await fn(event); } catch (e) { if (root.isConnected) error.textContent = e.message; } };
  async function loadStatus() {
    const s = await api('view=status'); if (!root.isConnected) return;
    const blocker = s.blocker || s.lastError;
    const headline = s.sourceConnected ? 'Měsíční import CCS je připojený' : blocker ? 'Import CCS čeká na dokončení' : s.sourceConfigured ? 'Čeká na první ověřený import' : 'Připojení CCS není dokončené';
    const description = blocker ? (sourceReasons[blocker] || 'Poslední stažení výpisu se nezdařilo. Podrobnosti jsou v historii běhů.') : s.sourceConnected ? 'Přijaté výpisy mají ověřený účet, období, počet transakcí a částku. Dokončený měsíc se znovu neimportuje.' : 'Přístup je připravený. Úspěch potvrdí až kontrola a uložení skutečného výpisu.';
    const plan = s.scheduler.frequency === 'monthly' ? 'Každý 5. den měsíce v 08:00, český čas, za předchozí měsíc.' : 'Měsíční plán zatím není potvrzený.';
    $('[data-ccs-status]').innerHTML = `<section class="ccs-connection"><div><strong>${esc(headline)}</strong><p>${esc(description)}</p><p>${esc(plan)}</p></div>${canManage ? '<button type="button" data-ccs-sync>Načíst předchozí měsíc</button>' : ''}<dl><div><dt>Poslední úspěšný import</dt><dd>${esc(date(s.lastSuccess))}</dd></div><div><dt>Serverový plánovač</dt><dd>${s.scheduler.verifiedRecent ? 'Aktivní' : 'Běh serveru není doložený'}</dd></div><div><dt>Další měsíční spuštění</dt><dd>${s.scheduler.nextRun ? esc(date(s.scheduler.nextRun)) : 'Není doloženo'}</dd></div><div><dt>Poslední kontrola serveru</dt><dd>${esc(date(s.scheduler.lastSeen))}</dd></div></dl>${s.alert ? '<p role="alert">Automatický import potřebuje kontrolu správce. Přijatá data zůstávají zachovaná.</p>' : ''}<details><summary>Historie importů a chyby</summary>${s.jobs.length ? s.jobs.map(j => `<p>${esc(date(j.created_at))} · ${esc(states[j.status] || j.status)} · načteno ${j.loaded}, nových ${j.inserted}, k prověření ${j.review}${j.error_code ? ' · ' + esc(sourceReasons[j.error_code] || j.error_code) : ''}</p>`).join('') : '<p>Zatím není uložený žádný běh.</p>'}</details></section>`;
    const button = $('[data-ccs-sync]');
    if (s.storageReady === false) {
      if (button) button.remove();
      $('[data-ccs-status]').insertAdjacentHTML('beforeend', '<p class="ccs-empty">Modul čeká na aktivaci účtu a úložiště. Importované transakce ani běh plánovače zatím nejsou doložené.</p>');
    } else if (button) button.onclick = run(async () => { button.disabled = true; try { const result = await api('', { action:'sync' }); await loadStatus(); error.textContent = result.alreadyCompleted ? 'Předchozí měsíc už byl úspěšně importovaný.' : 'Požadavek je uložený. Server jej převezme při nejbližší kontrole, zpravidla do 15 minut.'; } finally { if (button.isConnected) button.disabled = false; } });
    return s;
  }
  async function loadReport() {
    const call = ++revision; const data = await api(filter().toString()); if (!root.isConnected || call !== revision) return; report = data; next = data.nextOffset;
    $('[data-ccs-summary]').innerHTML = `<div class="ccs-metrics">${data.totals.map(t => `<article><span>Náklady včetně DPH · ${esc(t.currency)}</span><strong>${esc(money(t.grossMinor,t.currency))}</strong><small>Bez DPH ${esc(money(t.netMinor,t.currency))}</small></article><article><span>Transakce v nákladech · ${esc(t.currency)}</span><strong>${t.count}</strong></article>`).join('') || '<article><span>Náklady</span><strong>Žádná přijatá data</strong></article>'}<article><span>Litry paliva / průměrná cena za litr</span><strong>Neověřeno</strong><small>Export neobsahuje doložené jednotky.</small></article><article><span>K prověření</span><strong>${data.pendingReview}</strong><small>Tyto řádky nejsou v nákladech.</small></article></div>`;
    $('[data-ccs-count]').textContent = `${data.total} řádků ve filtru · zobrazeno ${data.rows.length ? offset + 1 : 0}–${offset + data.rows.length}. Jméno a SPZ dle CCS samy nedokazují přiřazení.`;
    $('[data-ccs-table]').innerHTML = data.rows.length ? `<table><thead><tr><th>Datum / místní čas CCS</th><th>Vozidlo / karta</th><th>Produkt</th><th>Náklady vč. DPH</th><th>Stav</th><th>Detail</th></tr></thead><tbody>${data.rows.map(r => `<tr><td data-label="Datum / čas">${esc(r.localTime?.replace('T',' ') || r.day)}<small>Pásmo neověřeno</small></td><td data-label="Vozidlo / karta">${esc(r.plate || 'Bez SPZ')}<small>${esc(r.cardDisplay)} · ${r.vehicle_id ? 'Přiřazeno' : 'Nepřiřazeno'}</small></td><td data-label="Produkt">${esc(r.product)}<small>${esc(r.merchant)}</small></td><td data-label="Náklady vč. DPH">${esc(money(r.gross_minor,r.currency))}</td><td data-label="Stav">${esc(states[r.state])}</td><td><button type="button" data-ccs-detail="${esc(r.id)}">Otevřít</button></td></tr>`).join('')}</tbody></table>` : '<p class="ccs-empty">Pro zvolený filtr nejsou uložené transakce. Stav získávání dat je uvedený nahoře.</p>';
    $('[data-ccs-prev]').disabled = offset === 0; $('[data-ccs-next]').disabled = next === null;
    const group = (title, items, labels = []) => `<article><h3>${title}</h3>${items.length ? items.map(g => `<p>${esc(labels.find(l => l.id === g.key)?.name || labels.find(l => l.id === g.key)?.plate || g.key || 'Nepřiřazeno')} <strong>${esc(money(g.grossMinor,g.currency))}</strong></p>`).join('') : '<p>Zatím bez dat.</p>'}</article>`;
    $('[data-ccs-analytics]').innerHTML = `<h2>Provozní přehled</h2><p>${esc(data.consumption.reason)}</p><div class="ccs-groups">${group('Vývoj nákladů po měsících',data.groups.months)}${group('Náklady podle vozidel',data.groups.vehicles,options.vehicles)}${group('Náklady podle řidičů',data.groups.drivers,options.drivers)}</div>`;
    root.querySelectorAll('[data-ccs-detail]').forEach(b => b.onclick = run(() => detail(b.dataset.ccsDetail)));
  }
  async function detail(recordId) {
    current = await api('view=detail&id=' + encodeURIComponent(recordId)); const r = current, dialog = $('[data-ccs-dialog]');
    dialog.innerHTML = `<form method="dialog"><button class="ccs-close" aria-label="Zavřít detail">Zavřít ×</button></form><h2>Detail transakce</h2><p>${esc(r.localTime || r.day)} · ${esc(r.plate)} · ${esc(money(r.gross_minor,r.currency))}</p><p>Časové pásmo a jednotka množství: neověřeno.</p><dl>${Object.entries(r.source).map(([k,v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v || '—')}</dd></div>`).join('')}</dl><p>Zdrojový otisk: <code>${esc(r.export_hash)}</code>, řádek ${r.source_row}</p><p>Vazba vozidla: ${esc(r.vehicle_id || 'Nepřiřazeno')} · řidič: ${esc(r.driver_id || 'Nepřiřazeno')}</p>${canManage ? `<form data-ccs-resolve><h3>Ověření a přiřazení</h3><label>Úkon<select name="action"><option value="assign">Přiřadit k vozidlu / řidiči</option>${r.state === 'review' ? '<option value="accept_new">Potvrdit samostatnou transakci</option><option value="duplicate">Propojit jako duplicitu</option>' : ''}</select></label><label>Vozidlo<select name="vehicleId"><option value="">Vyberte existující vozidlo</option>${options.vehicles.map(v => `<option value="${esc(v.id)}" ${v.id === r.vehicle_id ? 'selected' : ''}>${esc(v.plate || v.id)}</option>`).join('')}</select></label><label>Řidič<select name="driverId"><option value="">Bez doloženého řidiče</option>${options.drivers.map(v => `<option value="${esc(v.id)}" ${v.id === r.driver_id ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></label><label>ID původní transakce (jen duplicita)<input name="targetId"></label><label>Podklad a důvod rozhodnutí<textarea name="evidence" minlength="8" maxlength="2000" required placeholder="Doklad, historické přiřazení a rozhodné období"></textarea></label><button type="submit" class="primary-action">Uložit ověřené rozhodnutí</button><p data-ccs-dialog-error role="alert"></p></form>` : ''}`;
    if (!dialog.open) dialog.showModal();
    const form = dialog.querySelector('[data-ccs-resolve]');
    if (form) form.onsubmit = async event => { event.preventDefault(); const button = form.querySelector('button[type=submit]'); button.disabled = true; try { await api('', { ...Object.fromEntries(new FormData(form)), id:r.id, expectedUpdatedAt:r.updated_at }); dialog.close(); await loadReport(); } catch (e) { form.querySelector('[data-ccs-dialog-error]').textContent = e.message; } finally { button.disabled = false; } };
  }
  $('[data-ccs-filter]').onsubmit = run(async () => { offset = 0; await loadReport(); });
  $('[data-ccs-prev]').onclick = run(async () => { offset = Math.max(0,offset - 100); await loadReport(); });
  $('[data-ccs-next]').onclick = run(async () => { if (next !== null) { offset = next; await loadReport(); } });
  const exportButton = $('[data-ccs-export]'); exportButton.hidden = !canExport;
  exportButton.onclick = run(async () => { const q = filter(); q.set('view','csv'); const response = await fetch('/api/ccs?' + q, { credentials:'same-origin',cache:'no-store' }); if (!response.ok) throw new Error('Export není dostupný.'); const url = URL.createObjectURL(await response.blob()), a = document.createElement('a'); a.href = url; a.download = 'tankovani-ccs.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(url),10000); });
  try {
    const status = await loadStatus();
    if (status?.storageReady === false) {
      root.querySelectorAll('[data-ccs-filter] input, [data-ccs-filter] select, [data-ccs-filter] button').forEach(el => { el.disabled = true; });
      exportButton.hidden = true;
      $('[data-ccs-table]').innerHTML = '<p class="ccs-empty">Evidence bude dostupná po aktivaci úložiště. Automatické stahování vyžaduje ověřené připojení CCS.</p>';
      return;
    }
  } catch (e) {
    error.textContent = e.message;
    $('[data-ccs-status]').textContent = 'Stav spojení nelze ověřit. Žádná úspěšná synchronizace není potvrzena.';
  }
  try { options = await api('view=options'); for (const d of options.drivers) { const option = new Option(d.name,d.id); $('[name=driver]').add(option); } } catch { /* Records and source status remain readable when master data are unavailable. */ }
  try { await loadReport(); } catch (e) { error.textContent = e.message; }
}
