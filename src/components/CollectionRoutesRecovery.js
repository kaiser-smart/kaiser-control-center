import { collectionRoutesSnapshotHealth } from '../data/collectionRoutesSnapshotHealth.js';

// A small progressive enhancement for the existing route screens. Operational
// writes still use the app's original handlers and the server's transaction guard.
const root = new URL('../../', import.meta.url);
const routePath = new URL('trasy-svozu', root).pathname;
let routes = [], verifiedAt = '', fetchedAt = 0, loading = false;
let includeHistory = false, initialChoiceMade = false, queued = false, routeDateTouched = false;
const today = () => new Intl.DateTimeFormat('en-CA', {timeZone:'Europe/Prague',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const inModule = () => location.pathname.replace(/\/$/,'') === routePath;

function notice(host, key, text, warning = false) {
  if (!host) return;
  let node = host.querySelector(`[data-cr-notice="${key}"]`);
  if (!text) { node?.remove(); return; }
  if (!node) { node = document.createElement('p'); node.dataset.crNotice = key; host.prepend(node); }
  const className = warning ? 'module-feedback__error' : 'module-feedback__notice';
  if (node.className !== className) node.className = className;
  node.setAttribute('role', warning ? 'alert' : 'status');
  if (node.textContent !== text) node.textContent = text;
}

async function refresh() {
  if (loading || Date.now() - fetchedAt < 30000) return;
  loading = true;
  try {
    const [sourceResult, routeResult] = await Promise.allSettled([
      fetch(new URL('api/collection-routes/vistos/kommunal-snapshot?limit=1',root),{credentials:'same-origin',cache:'no-store'}).then(async r=>{if(!r.ok)throw new Error('source unavailable');return r.json();}),
      fetch(new URL('api/collection-routes/daily-routes?limit=100',root),{credentials:'same-origin',cache:'no-store'}).then(async r=>{if(!r.ok)throw new Error('routes unavailable');return r.json();})
    ]);
    if (sourceResult.status === 'fulfilled') {
      const batch = sourceResult.value.snapshot?.batch;
      verifiedAt = batch?.sourceVerifiedAt || batch?.createdAt || '';
    }
    if (routeResult.status === 'fulfilled') routes = (routeResult.value.routes || []).map(({id,routeDate})=>({id,routeDate}));
    fetchedAt = Date.now();
  } finally { loading = false; schedule(); }
}

function update() {
  queued = false;
  if (!inModule() || !document.querySelector('#collection-routes-source-routes, #collection-routes-sites, #collection-routes-internal, #collection-routes-settings, #module-rules-title')) return;
  void refresh();
  const health = collectionRoutesSnapshotHealth(verifiedAt);
  if (fetchedAt) {
    const text = health.canCreateDraft
      ? `Poslední ověření dat Vistosu: ${new Date(verifiedAt).toLocaleString('cs-CZ',{timeZone:'Europe/Prague'})}.`
      : health.message;
    notice(document.querySelector('#collection-routes-sites'), 'freshness', text, !health.canCreateDraft);
    document.querySelectorAll('[data-collection-daily-route-create]').forEach(button=>{
      if (!health.canCreateDraft && !button.dataset.crBlocked) {
        button.dataset.crBlocked = '1'; button.dataset.crWasDisabled = button.disabled ? '1' : '0'; button.disabled = true;
      } else if (health.canCreateDraft && button.dataset.crBlocked) {
        button.disabled = button.dataset.crWasDisabled === '1'; delete button.dataset.crBlocked;
      }
    });
    notice(document.querySelector('.collection-daily-routes__prepare'), 'freshness', health.canCreateDraft ? '' : health.message, true);
  }
  if (!routeDateTouched) {
    const now = new Date();
    const localDate = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0,10);
    if (localDate !== today()) document.querySelectorAll('input[name="routeDate"]').forEach(input=>{
      if (input.value === localDate) { input.value = today(); input.dispatchEvent(new Event('change',{bubbles:true})); }
    });
  }
  document.querySelectorAll('.collection-routes-stats article').forEach(article=>{
    const number = article.querySelector('strong');
    if (article.querySelector('span')?.textContent === 'Odhad hmotnosti' && /^-?\d+\.\d+ t$/.test(number?.textContent || ''))
      number.textContent = `${parseFloat(number.textContent).toLocaleString('cs-CZ',{maximumFractionDigits:3})} t`;
  });
  const list = document.querySelector('.collection-daily-route-list');
  if (list && routes.length) {
    const cards = [...list.querySelectorAll('[data-collection-daily-route-select]')];
    const byId = new Map(routes.map(route=>[route.id,route]));
    let toggle = list.parentElement.querySelector('[data-cr-history]');
    if (!toggle) {
      toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'text-action'; toggle.dataset.crHistory = '1'; list.before(toggle);
    }
    const label = includeHistory ? 'Skrýt historii' : 'Zobrazit historii';
    if (toggle.textContent !== label) toggle.textContent = label;
    cards.forEach(card=>{
      card.hidden = !includeHistory && (byId.get(card.dataset.collectionDailyRouteSelect)?.routeDate || '') < today();
      if (card.hidden) card.style.setProperty('display','none','important'); else card.style.removeProperty('display');
    });
    const selected = cards.find(card=>card.classList.contains('is-selected'));
    const historical = selected && (byId.get(selected.dataset.collectionDailyRouteSelect)?.routeDate || '') < today();
    notice(document.querySelector('.collection-daily-route-detail'),'historical',historical ? 'Historická trasa. Před další prací ověřte datum a stav u dispečera.' : '',true);
    notice(list.parentElement,'no-current',!includeHistory && cards.every(card=>card.hidden) ? 'Pro dnešek ani další dny není v tomto seznamu připravená trasa. Starší záznamy jsou v historii.' : '');
    if (!initialChoiceMade) {
      const current = cards.find(card=>byId.get(card.dataset.collectionDailyRouteSelect)?.routeDate === today()) || cards.find(card=>!card.hidden);
      initialChoiceMade = true;
      if (current && !current.classList.contains('is-selected')) current.click();
    }
  }
  document.querySelectorAll('.collection-routes-internal__links a').forEach(link=>{
    const hash = new URL(link.href,location.href).hash;
    const href = `${routePath}${hash}`;
    if (link.getAttribute('href') !== href) link.setAttribute('href',href);
  });
  const replacements = new Map([
    ['Další automatické načtení','Další kontrola uložených dat'],
    ['Bezpečný přehled pilotu. Zatím nevznikají žádné denní trasy ani optimalizace.','Přehled zdrojů. Denní návrhy a jejich průběh najdete v sekci Svozové trasy.'],
    ['Denní trasa nevzniká sama. Musí ji ověřit, uložit a potvrdit dispečer.','Cloud může připravit návrhy. Potvrzení trasy zůstává na dispečerovi.'],
    ['Fáze 1A pouze čte evidenci pravidel. Nevzniká žádný runner, cron ani queue pro Trasy svozu.','Runner obnovuje podklady a připravuje návrhy podle pravidel; jeho stav ukazuje historie běhů.']
  ]);
  const walker = document.createTreeWalker(document.querySelector('#app') || document.body,NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    for (const [before,after] of replacements) if (node.data.includes(before)) node.data = node.data.replace(before,after);
  }
}
function schedule() { if (!queued) { queued = true; requestAnimationFrame(update); } }

document.addEventListener('change',event=>{if(inModule() && event.isTrusted && event.target.matches('input[name="routeDate"]')) routeDateTouched = true;});
document.addEventListener('click',event=>{
  if (!inModule()) return;
  const history = event.target.closest('[data-cr-history]');
  if (history) { event.preventDefault(); includeHistory = !includeHistory; schedule(); return; }
  if (event.target.closest('[data-collection-daily-route-select]')) initialChoiceMade = true;
  const link = event.target.closest('.collection-routes-internal__links a');
  if (link && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    const target = document.getElementById(new URL(link.href,location.href).hash.slice(1));
    if (!target) return;
    event.preventDefault();
    for (let parent = target.parentElement; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true;
    target.scrollIntoView({block:'start',behavior:'smooth'});
  }
});
new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true});
window.addEventListener('popstate',schedule);
window.addEventListener('hashchange',schedule);
setInterval(()=>{if(inModule())schedule();},30000);
schedule();
