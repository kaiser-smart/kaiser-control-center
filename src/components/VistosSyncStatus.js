const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const errors={
  vistos_target_capacity_exceeded:'Úložiště dosáhlo schváleného bezpečného limitu. Načítání je pozastavené.',
  d1_bulk_capacity_blocked:'Načítání je pozastavené kapacitní ochranou.',
  vistos_capacity_plan_unverified:'Pro načítání chybí ověřený kapacitní plán.',
  vistos_capacity_measurement_unavailable:'Aktuální kapacitu úložiště se nepodařilo ověřit.',
  vistos_request_budget_exhausted:'Byl dosažen minutový limit Vistosu. Další běh může navázat na uložený postup.',
  writer_deadline_exceeded:'Dávka překročila časový limit. Uložený postup zůstal zachovaný.',
  vistos_read_contract_unverified:'Datové podmínky načítání z Vistosu nejsou ověřené.',
  vistos_archive_source_frozen:'Načítání je pozastavené během přesunu úložiště.',
  vistos_archive_cutover_not_verified:'Přesun úložiště ještě není ověřený.'
};
const states={error:'Chyba',blocked:'Pozastaveno',running:'Probíhá',partial:'Částečně načteno',compared:'Průchod porovnán',queued:'Čeká na načtení'};
const entities={ServiceList:'Zakázky',ServiceListItem:'Položky zakázek',InvoiceIssued:'Faktury',Payment:'Úhrady'};
const time=value=>{const parsed=new Date(value);return value&&Number.isFinite(parsed.getTime())?new Intl.DateTimeFormat('cs-CZ',{timeZone:'Europe/Prague',dateStyle:'short',timeStyle:'short'}).format(parsed):'Neověřeno';};
const bytes=value=>Number.isSafeInteger(value)&&value>=0?new Intl.NumberFormat('cs-CZ').format(value)+' B':'Neověřeno';
const size=value=>Number.isSafeInteger(value)&&value>=0?new Intl.NumberFormat('cs-CZ',{minimumFractionDigits:2,maximumFractionDigits:2}).format(value/1000000000)+' GB':'Neověřeno';
export const vistosSyncErrorText=code=>errors[code]||'Načítání se nezdařilo. Konkrétní kód chyby je v diagnostice.';

export function renderVistosSyncLog(runs=[]) {
  if(!runs.length)return '<p>Dosud nebyl zaznamenán běh.</p>';
  return '<ul class="vj-sync-log">'+runs.map(run=>{
    const failed=run.status==='error'||run.status==='blocked'||Boolean(run.error_code);
    const label=run.mode==='capacity_preflight'?'Kontrola kapacity':entities[run.entity]||run.entity;
    return `<li><p><time>${escape(time(run.started_at))}</time> · ${escape(label)} · <span class="vj-badge" data-status="${escape(failed?'error':run.status)}">${escape(failed?'Chyba':states[run.status]||run.status||'Neověřeno')}</span> · ${escape(run.rows_seen??0)} řádků</p>
      ${failed?`<p class="vj-sync-reason">${escape(vistosSyncErrorText(run.error_code))}</p>`:''}
      ${run.error_code?`<details><summary>Zobrazit diagnostiku</summary><code>${escape(run.error_code)}</code></details>`:''}</li>`;
  }).join('')+'</ul>';
}

export function renderVistosCapacity(capacity) {
  if(!capacity)return '<section class="vj-panel"><h2>Kapacita načítání</h2><p>Aktuální kapacita není ověřená.</p></section>';
  const entries=[['core','Provozní data'],['archive',capacity.storageMode==='shared'?'Sdílený archiv':'Archiv Vistos'],['audit','Auditní záznamy']];
  const failed=entries.map(([key])=>capacity.domains?.[key]).filter(row=>!row?.allowed);
  const reason=failed.find(row=>row?.code)?.code;
  return `<section class="vj-panel" data-vistos-capacity><h2>Kapacita načítání</h2>
    <p${capacity.allowed?'':' role="alert" class="vj-sync-reason"'}>${escape(capacity.allowed?'Kapacita umožňuje pokračovat v načítání.':vistosSyncErrorText(reason))}</p>
    <dl class="vj-capacity-list">${entries.map(([key,label])=>{const row=capacity.domains?.[key];return `<div><dt>${label}</dt><dd>${escape(size(row?.sizeBytes))} z limitu ${escape(size(row?.maxSizeBytes))}${row?.allowed===false?' · Vyžaduje řešení':''}</dd></div>`;}).join('')}</dl>
    <p class="vj-meta">Poslední kontrola: ${escape(time(capacity.measuredAt))}</p>
    ${capacity.allowed?'':'<p>Kapacita se při dalším plánovaném běhu znovu ověří. Uložený postup načítání zůstává zachovaný.</p>'}
    <details><summary>Přesné údaje o kapacitě</summary>${entries.map(([key,label])=>{const row=capacity.domains?.[key];return `<p>${label}: ${escape(bytes(row?.sizeBytes))} / ${escape(bytes(row?.maxSizeBytes))}; rezerva dávky ${escape(bytes(row?.reserveBytes))}.${row?.code?` <code>${escape(row.code)}</code>`:''}</p>`;}).join('')}</details>
  </section>`;
}
