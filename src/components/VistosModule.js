import { hasPermission } from "../permissions.js";
import { vistosModuleQuery, vistosModuleRoute } from "../data/vistosModuleRoutes.js";

const REFRESH_MS = 60000;
const scalar = (value) => typeof value === "string" || typeof value === "number" ? String(value) : "";
const escape = (value) => scalar(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString("cs-CZ") : "Neověřeno";
const date = (value) => {
  const raw = scalar(value);
  if (!raw) return "Dosud nedoloženo";
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw) || !Number.isFinite(Date.parse(raw))) return raw.replace("T", " ");
  return new Intl.DateTimeFormat("cs-CZ", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Prague" }).format(new Date(raw));
};
const labels = Object.freeze({ ready: "Dostupné", complete: "Úplnost ověřena", partial: "Částečná data", sample: "Vzorek", unknown: "Neověřeno", blocked: "Vyžaduje řešení", not_imported: "Dosud nenačteno", not_configured: "Nenastaveno", active: "Aktivní", enabled: "Povoleno", running: "Probíhá", queued: "Čeká", empty: "Prázdný seznam", error: "Chyba", live: "Online ze zdroje", archive: "Uloženo ve Smart", none: "Bez dat", paused: "Pozastaveno", unavailable: "Nedostupné" });
const label = (value) => labels[value] || "Neověřeno";
const badge = (value, text) => `<span class="vsm-badge" data-state="${Object.hasOwn(labels, value) ? value : "unknown"}">${escape(text || label(value))}</span>`;
const entityName = (item) => scalar(item?.label) || scalar(item?.entity);
const entityMessage = (item) => scalar(item?.message) || scalar(item?.error?.message);
const sourceCountObservedAt = (item) => item?.sourceCountObservedAt || item?.lastSourceCountAt || item?.sourceCountAt;
const knownCount = (value) => Number.isSafeInteger(value) && value >= 0;
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const archiveReadable = (item) => item?.storageAvailable === true && knownCount(item?.storedCount);
const liveReadable = (item) => item?.liveReadAvailable ?? item?.readAvailable === true;
const selectedMode = (state,item) => state.query.mode || (item?.storedCount > 0 ? "archive" : "live");
const selectedReadable = (state,item) => selectedMode(state,item) === "archive" ? archiveReadable(item) : liveReadable(item);

export function vistosCellText(value) {
  if (value === undefined) return "Nedostupné";
  if (value === null || value === "") return "Nevyplněno";
  if (typeof value === "boolean") return value ? "Ano" : "Ne";
  if (object(value) && value.state === "source_reference") {
    const caption = scalar(value.caption), id = scalar(value.id);
    return [caption, id ? `zdrojové ID ${id}` : "vazba neověřena"].filter(Boolean).join(" · ");
  }
  if (typeof value === "object") return JSON.stringify(value).slice(0,4000);
  return String(value);
}

export function filterVistosPage(rows, columns, query) {
  const normalize = (value) => scalar(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("cs");
  const words = normalize(query).trim().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    const text = normalize(columns.map(({ key }) => vistosCellText(row.values[key])).join(" "));
    return words.every((word) => text.includes(word));
  });
}

export function validVistosPage(payload, query) {
  const paging = payload?.pagination;
  return object(payload) && payload.entity === query.entity && payload.readOnly === true
    && ["ready","empty"].includes(payload.status)
    && Array.isArray(payload.columns) && payload.columns.every((column) => object(column) && typeof column.key === "string" && column.key.length > 0)
    && new Set(payload.columns.map(({key}) => key)).size === payload.columns.length
    && Array.isArray(payload.rows) && payload.rows.every((row) => object(row) && object(row.values) && /^[1-9]\d*$/.test(scalar(row.id)))
    && new Set(payload.rows.map((row) => scalar(row.id))).size === payload.rows.length
    && paging?.page === query.page && paging?.pageSize === query.pageSize
    && knownCount(paging.total) && payload.rows.length === Math.max(0,Math.min(query.pageSize,paging.total-(query.page-1)*query.pageSize))
    && typeof paging.hasNext === "boolean" && typeof paging.hasPrevious === "boolean"
    && paging.hasNext === (query.page * query.pageSize < paging.total) && paging.hasPrevious === (query.page > 1)
    && (payload.status === "empty") === (paging.total === 0)
    && payload.source?.countVerified === true && payload.source?.orderVerified === true && payload.source?.filterVerified === true
    && (!query.id || paging.total <= 1 && payload.rows.every((row) => scalar(row.id) === query.id));
}

function catalogValid(payload) {
  return payload?.readOnly === true && Array.isArray(payload?.entities) && payload.entities.every((item) => object(item)
    && /^[A-Za-z][A-Za-z0-9]{0,80}$/.test(item.entity) && typeof item.label === "string")
    && new Set(payload.entities.map((item) => item.entity)).size === payload.entities.length;
}

function humanError(error) {
  if (error?.status === 401) return "Přihlášení vypršelo. Přihlaste se znovu.";
  if (error?.status === 403) return "K těmto údajům nemáte oprávnění.";
  if (error?.status === 429) return "Zdroj dosáhl limitu požadavků. Zkuste načtení zopakovat později.";
  if (error?.status === 400) return "Odkaz obsahuje neplatný filtr. Otevřete celý seznam.";
  if (error?.status === 404) return "Tato datová oblast není dostupná.";
  if (["vistos_page_out_of_range","vistos_module_page_out_of_range","customer_page_out_of_range"].includes(error?.code)) return "Počet záznamů se změnil. Přejděte na první stránku.";
  if (error?.code === "vistos_source_identity_unverified") return "Zdroj nepotvrdil identitu záznamů. Seznam nyní nelze spolehlivě zobrazit.";
  return "Načtení se nepodařilo. Zkuste přehled obnovit.";
}

export function vistosModuleSection() {
  return '<section class="vistos-module" data-vistos-module aria-busy="true"><div class="vsm-panel" role="status">Načítám přehled Vistosu…</div></section>';
}

function navigation(state) {
  const current = state.query.entity;
  const tabs = [{ entity: "", label: "Dashboard" }, ...(state.catalog?.entities || [])];
  return `<nav class="vsm-tabs" aria-label="Datové oblasti Vistosu">${tabs.map((item) => `<a href="${escape(state.href(vistosModuleRoute({ entity:item.entity })))}" data-link${current === item.entity ? ' aria-current="page"' : ""}>${escape(item.label)}</a>`).join("")}</nav>
    <label class="vsm-mobile-nav"><span>Datová oblast</span><select data-vsm-nav>${tabs.map((item) => `<option value="${escape(state.href(vistosModuleRoute({ entity:item.entity })))}"${current === item.entity ? " selected" : ""}>${escape(item.label)}</option>`).join("")}</select></label>`;
}

export function renderVistosDashboard(payload, href = (path) => path) {
  const entities = payload.entities || [];
  const stored = entities.filter((item) => knownCount(item.storedCount));
  const sum = stored.reduce((total, item) => total + item.storedCount, 0);
  const withData = entities.filter((item) => knownCount(item.storedCount) && item.storedCount > 0).length;
  const issues = entities.filter((item) => [item.status,item.syncStatus].some((status) => status === "blocked" || status === "error")).length;
  const max = Math.max(1, ...stored.map((item) => item.storedCount));
  const width = (item) => knownCount(item.storedCount) ? Math.min(100, Math.max(item.storedCount ? 1 : 0, 100 * item.storedCount / max)) : 0;
  const ring = entities.length ? Math.round(100 * withData / entities.length) : 0;
  return `<div class="vsm-kpis">
    <article><span>Datové oblasti</span><strong>${count(entities.length)}</strong><small>Všechny oblasti tohoto propojení</small></article>
    <article><span>Uložené záznamy</span><strong>${stored.length ? count(sum) : "Neověřeno"}</strong><small>${stored.length === entities.length ? "Součet ověřených uložených počtů" : `Počet ověřen u ${count(stored.length)} z ${count(entities.length)} oblastí`}</small></article>
    <article><span>Oblasti s uloženými daty</span><strong>${count(withData)}</strong><small>Uložení nepotvrzuje úplnost historie</small></article>
    <article><span>Vyžaduje řešení</span><strong>${count(issues)}</strong><small>Chyby a zablokovaná propojení</small></article>
  </div>
  <div class="vsm-dashboard-grid"><section class="vsm-panel"><h2>Data uložená ve Smart</h2><p class="vsm-note">Počty záznamů podle oblastí. Neověřený počet není nula.</p>
    <div class="vsm-bars" role="list" aria-label="Počty uložených záznamů">${entities.map((item) => `<a role="listitem" href="${escape(href(vistosModuleRoute({entity:item.entity})))}" data-link class="vsm-bar-row"><span>${escape(entityName(item))}</span><strong>${count(item.storedCount)}</strong><span class="vsm-bar-track" aria-hidden="true"><i style="width:${width(item)}%"></i></span></a>`).join("")}</div>
  </section><section class="vsm-panel vsm-health"><h2>Pokrytí uloženými daty</h2><div class="vsm-ring" style="--vsm-progress:${ring}%" role="img" aria-label="${count(withData)} z ${count(entities.length)} datových oblastí má uložené záznamy"><span><strong>${count(withData)}<small> / ${count(entities.length)}</small></strong><span>oblastí s uloženými daty</span></span></div>
    <p>Každá oblast uvádí zvlášť stav zdroje, uložení a úplnost importu.</p><p class="vsm-note">Přehled se během zobrazení automaticky obnovuje každou minutu. Aktualizaci zdrojových dat zajišťuje server.</p>
  </section></div>
  <section class="vsm-panel"><h2>Stav jednotlivých oblastí</h2><div class="vsm-entity-grid">${entities.map((item) => `<article class="vsm-entity-card"><header><h3><a href="${escape(href(vistosModuleRoute({entity:item.entity})))}" data-link>${escape(entityName(item))}</a></h3>${badge(item.status)}</header>
    <dl><div><dt>Uloženo</dt><dd>${count(item.storedCount)}</dd></div><div><dt>${item.sourceCountVerified === true ? "Ve zdroji" : "Poslední známý rozsah"}</dt><dd>${count(item.sourceCount)}${knownCount(item.sourceCount) && item.sourceCountVerified !== true ? " · neověřeno" : ""}${sourceCountObservedAt(item) ? `<small>${escape(date(sourceCountObservedAt(item)))}</small>` : ""}</dd></div><div><dt>Úplnost</dt><dd>${badge(item.completeness)}</dd></div><div><dt>Synchronizace</dt><dd>${badge(item.syncStatus)}</dd></div><div><dt>Poslední aktualizace dat</dt><dd>${escape(date(item.lastSyncAt))}</dd></div></dl>
    <p class="vsm-note">${escape(entityMessage(item) || "Podrobnosti a dostupná data najdete v záložce oblasti.")}</p></article>`).join("")}</div></section>`;
}

function entityState(item,mode) {
  return `<div class="vsm-source-grid"><div><span>Zdroj zobrazení</span><strong>${escape(label(mode))}</strong></div><div><span>Uložené záznamy</span><strong>${count(item?.storedCount)}</strong></div><div><span>Úplnost importu</span>${badge(item?.completeness)}</div><div><span>Aktualizace přes API</span>${badge(item?.syncStatus)}</div></div>`;
}

function rowsMarkup(state) {
  const payload = state.payload;
  if (!payload) return "";
  const rows = filterVistosPage(payload.rows, payload.columns, state.filter);
  const columns = payload.columns.slice(0, 5);
  const paging = payload.pagination;
  const caption = state.query.id ? "Výsledek podle přesného zdrojového ID" : "Záznamy v dostupném seznamu";
  if (!payload.rows.length) return `<div class="vsm-empty"><h3>${state.query.id ? "Záznam nenalezen" : "Zatím nejsou dostupné záznamy"}</h3><p>${state.query.id ? "Zdroj pro toto ID nevrátil záznam." : "Prázdný výsledek sám nepotvrzuje dokončený import."}</p></div>`;
  return `<p class="vsm-count" role="status">${state.filter ? `Filtr aktuální stránky: ${count(rows.length)} z ${count(payload.rows.length)}.` : `Na stránce ${count(rows.length)} záznamů.`} Celkem v dostupném seznamu: ${count(paging.total)}.</p>
    ${rows.length ? `<div class="vsm-table-scroll"><table class="vsm-table"><caption class="vsm-sr-only">${caption}</caption><thead><tr>${columns.map((column) => `<th scope="col">${escape(column.label || column.key)}</th>`).join("")}<th scope="col">Podrobnosti</th></tr></thead>${rows.map((row,index) => {
      const key = scalar(row.id) || String(index), expanded = state.expanded.has(key);
      const detailId = `vsm-row-${index}`;
      return `<tbody class="vsm-record"><tr>${columns.map((column) => `<td data-label="${escape(column.label || column.key)}">${escape(vistosCellText(row.values[column.key]))}</td>`).join("")}<td><button type="button" data-vsm-detail="${detailId}" data-vsm-key="${escape(key)}" aria-expanded="${expanded}" aria-controls="${detailId}">Detail záznamu ${escape(scalar(row.id))}</button></td></tr>
        <tr id="${detailId}" class="vsm-detail-row"${expanded ? "" : " hidden"}><td colspan="${columns.length+1}"><dl class="vsm-details">${payload.columns.map((column) => `<div><dt>${escape(column.label || column.key)}</dt><dd>${escape(vistosCellText(row.values[column.key]))}</dd></div>`).join("")}</dl></td></tr></tbody>`;
    }).join("")}</table></div>` : '<div class="vsm-empty"><h3>Na této stránce není shoda</h3><p>Změňte filtr nebo přejděte na jinou stránku.</p><button type="button" data-vsm-clear-filter>Vymazat filtr stránky</button></div>'}
    <nav class="vsm-pagination" aria-label="Stránkování záznamů"><button type="button" data-vsm-page="${paging.page-1}"${paging.hasPrevious ? "" : " disabled"}>Předchozí stránka</button><span>Strana ${count(paging.page)} z ${count(Math.max(1,Math.ceil(paging.total/paging.pageSize)))}</span><button type="button" data-vsm-page="${paging.page+1}"${paging.hasNext ? "" : " disabled"}>Další stránka</button></nav>`;
}

function bodyMarkup(state) {
  const item = state.catalog?.entities.find((entity) => entity.entity === state.query.entity);
  const note = state.error ? `<div class="vsm-alert" role="alert"><strong>${escape(humanError(state.error))}</strong>${state.payload ? '<p>Zobrazeny jsou dříve načtené údaje; jejich aktuálnost se nepodařilo ověřit.</p>' : ""}${state.query.entity ? `<a href="${escape(state.href(vistosModuleRoute({entity:state.query.entity})))}" data-link>Otevřít celý seznam</a>` : ""}</div>` : "";
  if (!state.query.valid) return '<div class="vsm-panel" role="alert"><h2>Neplatný filtr</h2><p>Otevřete oblast z nabídky nebo zadejte kladné celočíselné ID.</p></div>';
  if (!state.query.entity) return note + (state.payload ? renderVistosDashboard(state.payload,state.href) : state.status === "loading" ? '<div class="vsm-panel" role="status">Načítám dashboard…</div>' : "");
  if (!item) return note + (state.status === "loading" ? '<div class="vsm-panel" role="status">Načítám oblast…</div>' : '<div class="vsm-panel"><h2>Oblast není dostupná</h2><p>Vyberte některou z dostupných záložek.</p></div>');
  const mode = selectedMode(state,item);
  const canRead = selectedReadable(state,item);
  return `<section class="vsm-panel"><header class="vsm-section-head"><div><h2>${escape(entityName(item))}</h2><p>${escape(entityMessage(item) || "Přehled dostupných záznamů této oblasti.")}</p></div>${badge(item.status)}</header>${entityState(item,mode)}
    <p class="vsm-note">Poslední potvrzená aktualizace uložených dat: ${escape(date(item.lastSyncAt))}.</p>
    <div class="vsm-source-select"><label for="vsm-data-mode">Zobrazení dat</label><select id="vsm-data-mode" data-vsm-mode${state.status === "loading" ? " disabled" : ""}><option value="archive"${mode === "archive" ? " selected" : ""}${archiveReadable(item) ? "" : " disabled"}>Uložená data ve Smart</option><option value="live"${mode === "live" ? " selected" : ""}${liveReadable(item) ? "" : " disabled"}>Živě z API Vistosu</option></select></div>
    ${!canRead ? '<div class="vsm-empty"><h3>Čtení zatím není dostupné</h3><p>Stav zdroje a potřebné doplnění jsou uvedeny výše. Pokud jsou dostupná uložená data, vyberte je v nabídce zobrazení.</p></div>' : `<p class="vsm-note">${mode === "live" ? "Živé čtení ověří jednu stránku zdroje. Neznamená dokončený import do Smart." : "Seznam používá uložená data. Čas aktualizace zdroje je uveden výše."}</p><form class="vsm-filters" data-vsm-id-form><label><span>Přesné zdrojové ID</span><input name="sourceId" inputmode="numeric" autocomplete="off" pattern="[1-9][0-9]*" maxlength="16" value="${escape(state.query.id)}" aria-describedby="vsm-id-help"></label><button type="submit"${state.status === "loading" ? " disabled" : ""}>Načíst ID</button>${state.query.id ? `<a href="${escape(state.href(vistosModuleRoute({entity:item.entity,mode})))}" data-link>Celý seznam</a>` : ""}<label><span>Na stránce</span><select data-vsm-page-size${state.status === "loading" ? " disabled" : ""}>${[8,25,50].map((size) => `<option${size === state.query.pageSize ? " selected" : ""}>${size}</option>`).join("")}</select></label></form><p id="vsm-id-help" class="vsm-note">ID hledá jeden záznam. Textový filtr níže prohledává pouze aktuální stránku.</p>
    <label class="vsm-page-filter"><span>Filtr aktuální stránky</span><input type="search" data-vsm-filter autocomplete="off" maxlength="160" value="${escape(state.filter)}" placeholder="Hledat v načtených údajích"></label>`}
    ${note}${state.status === "loading" ? '<p role="status">Obnovuji údaje…</p>' : ""}<div data-vsm-results>${rowsMarkup(state)}</div></section>`;
}

let session = { owner: "", state: null };
let active = null;
const ownerKey = (user) => user?.id ? JSON.stringify([user.id,user.role,user.rolePermissions,user.permissions,user.allowedModules,user.deniedModules,user.modules,user.status,user.active]) : "";
function dispose() {
  if (!active) return;
  active.events.abort(); clearTimeout(active.timer); active = null;
}
function cancel(state) { if (state) { state.revision++; state.request?.abort(); if (state.status === "loading") state.status = "idle"; } }
function paint(state, onlyRows = false) {
  if (!active || active.state !== state || !active.root.isConnected) return;
  const root = active.root;
  root.setAttribute("aria-busy", String(state.status === "loading"));
  if (onlyRows) { root.querySelector("[data-vsm-results]").innerHTML = rowsMarkup(state); return; }
  root.innerHTML = `<header class="vsm-header"><div><p class="vsm-eyebrow">SMART ODPADY · DATA Z VISTOSU</p><h1>Vistos</h1><p>Všechny datové oblasti a stav jejich aktualizace.</p></div><button type="button" data-vsm-refresh${state.status === "loading" ? " disabled" : ""}>${state.status === "loading" ? "Načítám…" : state.error ? "Zkusit znovu" : "Obnovit přehled"}</button></header>
    <p class="vsm-timestamp">${state.error && state.payload ? "Dříve načtený přehled" : "Přehled načten"}: ${escape(date(state.loadedAt))}${!state.query.entity ? " · Automatická obnova každou minutu" : ""}</p>
    ${navigation(state)}${bodyMarkup(state)}`;
}
function schedule(state) {
  if (!active || active.state !== state || state.query.entity) return;
  clearTimeout(active.timer);
  active.timer = setTimeout(() => {
    if (!active || active.state !== state || !active.root.isConnected) return;
    if (document.hidden) schedule(state); else void refresh(state);
  }, REFRESH_MS);
}
async function refresh(state) {
  if (state.status === "loading" || !state.query.valid || !active || active.state !== state) return;
  const owner = session.owner, revision = ++state.revision;
  const current = () => session.owner === owner && session.state === state && state.revision === revision;
  state.request = new AbortController(); state.status = "loading"; state.error = null; paint(state);
  const request = (url) => state.apiJson(url,{method:"GET",cache:"no-store",signal:state.request.signal});
  try {
    const catalog = await request(state.query.entity ? "/api/vistos/entities" : "/api/vistos/dashboard");
    if (!current()) return;
    if (!catalogValid(catalog)) throw Object.assign(new Error("Invalid catalog"),{code:"vistos_invalid_response"});
    state.catalog = catalog;
    const item = catalog.entities.find((entry) => entry.entity === state.query.entity);
    if (!state.query.entity) {
      state.payload = catalog;
    } else if (!item || !selectedReadable(state,item)) {
      state.payload = null;
    } else {
      const params = new URLSearchParams({page:String(state.query.page),pageSize:String(state.query.pageSize)});
      if (state.query.id) params.set("id",state.query.id);
      if (state.query.mode) params.set("mode",state.query.mode);
      const url = `/api/vistos/entities/${encodeURIComponent(state.query.entity)}?${params}`;
      const payload = await request(url);
      if (!current()) return;
      if (!validVistosPage(payload,state.query)) throw Object.assign(new Error("Invalid data response"),{code:"vistos_invalid_response"});
      state.payload = payload;
    }
    state.status = "ready"; state.loadedAt = new Date().toISOString(); state.loadedMs = Date.now();
  } catch (error) {
    if (!current()) return;
    state.status = "error"; state.error = {status:error?.status,code:error?.payload?.code || error?.code};
    if ([400,401,403,404].includes(error?.status) || state.error.code === "vistos_invalid_response") state.payload = null;
    if ([401,403].includes(error?.status)) state.catalog = null;
  }
  if (current()) { state.request = null; paint(state); schedule(state); }
}

export function mountVistosModule(app, { apiJson, user, href = (path) => path, navigate } = {}) {
  const root = app.querySelector("[data-vistos-module]");
  const owner = ownerKey(user);
  if (session.owner !== owner) { cancel(session.state); dispose(); session = {owner,state:null}; }
  if (!root || !owner) { cancel(session.state); dispose(); return; }
  if (!hasPermission(user,"vistos","view")) {
    cancel(session.state); dispose(); session.state = null;
    root.innerHTML = '<div class="vsm-panel" role="alert">K modulu Vistos nemáte oprávnění.</div>'; root.setAttribute("aria-busy","false"); return;
  }
  const query = vistosModuleQuery(window.location.search);
  if (!new URLSearchParams(window.location.search).has("pageSize") && window.matchMedia("(max-width: 720px)").matches) query.pageSize = 8;
  const key = JSON.stringify(query);
  if (session.state?.key !== key) {
    cancel(session.state); dispose();
    session.state = {key,query,catalog:null,payload:null,error:null,status:"idle",loadedAt:null,loadedMs:0,revision:0,filter:"",expanded:new Set()};
  }
  const state = session.state;
  state.apiJson = apiJson; state.href = href;
  if (active?.root === root && active.state === state) return;
  dispose();
  const events = new AbortController(); active = {root,state,events,timer:null};
  const go = (change) => navigate(href(vistosModuleRoute({...state.query,...change})));
  root.addEventListener("change", (event) => {
    if (event.target.matches("[data-vsm-nav]")) navigate(event.target.value);
    if (event.target.matches("[data-vsm-page-size]") && state.status !== "loading") go({page:1,pageSize:Number(event.target.value)});
    if (event.target.matches("[data-vsm-mode]") && state.status !== "loading") {
      const item = state.catalog?.entities.find((entity) => entity.entity === state.query.entity);
      const mode = event.target.value;
      const available = mode === "archive" ? archiveReadable(item) : mode === "live" && liveReadable(item);
      if (!available) { event.target.value = selectedMode(state,item); return; }
      go({page:1,mode});
    }
  },{signal:events.signal});
  root.addEventListener("submit", (event) => {
    if (!event.target.matches("[data-vsm-id-form]")) return;
    event.preventDefault();
    if (state.status !== "loading") go({page:1,id:new FormData(event.target).get("sourceId").trim()});
  },{signal:events.signal});
  root.addEventListener("input", (event) => {
    if (!event.target.matches("[data-vsm-filter]")) return;
    state.filter = event.target.value; if (state.payload) paint(state,true);
  },{signal:events.signal});
  root.addEventListener("click", (event) => {
    const button = event.target.closest("button"); if (!button || button.disabled) return;
    if (button.hasAttribute("data-vsm-refresh")) { void refresh(state); return; }
    if (button.hasAttribute("data-vsm-page") && state.status !== "loading") { go({page:Number(button.dataset.vsmPage)}); return; }
    if (button.hasAttribute("data-vsm-clear-filter")) { state.filter = ""; const input = root.querySelector("[data-vsm-filter]"); input.value="";input.focus();paint(state,true);return; }
    if (button.hasAttribute("data-vsm-detail")) {
      const detail = root.querySelector(`#${button.dataset.vsmDetail}`); if (!detail) return;
      detail.hidden = !detail.hidden; button.setAttribute("aria-expanded",String(!detail.hidden));
      if (detail.hidden) state.expanded.delete(button.dataset.vsmKey); else state.expanded.add(button.dataset.vsmKey);
    }
  },{signal:events.signal});
  paint(state);
  if (state.status === "idle" || state.status === "ready" && Date.now()-state.loadedMs >= REFRESH_MS) void refresh(state); else schedule(state);
}
