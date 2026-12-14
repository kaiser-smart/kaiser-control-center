import { hasPermission } from "../permissions.js";
import { vistosModuleQuery, vistosModuleRoute } from "../data/vistosModuleRoutes.js";
import { SmartIcon } from "./icons/SmartIcon.js";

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
const labels = Object.freeze({ ready: "Dostupné", connected: "Připojeno", not_connected: "Nepřipojeno", complete: "Úplnost ověřena", partial: "Částečná data", sample: "Vzorek", unknown: "Neověřeno", blocked: "Vyžaduje řešení", not_imported: "Dosud nenačteno", not_configured: "Nenastaveno", active: "Aktivní", enabled: "Povoleno", running: "Probíhá", queued: "Čeká", empty: "Prázdný seznam", error: "Chyba", live: "Živý zdroj Vistosu", existing: "Evidence Smart", archive: "Archiv Vistos ve Smart", none: "Zdroj nepřipojen", managed_by_module: "Ve stávajícím modulu", on_demand: "Při otevření seznamu", paused: "Pozastaveno", unavailable: "Nedostupné" });
const label = (value) => labels[value] || "Neověřeno";
const badge = (value, text) => `<span class="vsm-badge" data-state="${Object.hasOwn(labels, value) ? value : "unknown"}">${escape(text || label(value))}</span>`;
const entityName = (item) => scalar(item?.label) || scalar(item?.entity);
const entityMessage = (item) => scalar(item?.message) || scalar(item?.error?.message);
const sourceCountObservedAt = (item) => item?.sourceCountObservedAt || item?.lastSourceCountAt || item?.sourceCountAt;
const knownCount = (value) => Number.isSafeInteger(value) && value >= 0;
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const SOURCE_MODES = Object.freeze(["archive", "live", "existing"]);
const ENTITY_ICONS = Object.freeze({ Company: "customers", DirectoryBranch: "home", Contact: "users",
  Contract: "attachment", ContractRow: "modules", ServiceList: "jobs", ServiceListItem: "service",
  InvoiceIssued: "invoice", Payment: "costs", Vehicle: "fleet", AnalysesIvo: "sampling", DirectoryWithBranch: "customers" });
// Set a fixed local source only after the reviewed SVG exists in public/icons/vistos/.
// Until then, every slot uses the application's existing approved icon family.
const ART_ICONS = Object.freeze({ vistos: { source: null, fallback: "customers" },
  areas: { source: null, fallback: "modules" }, connected: { source: null, fallback: "check" },
  archive: { source: null, fallback: "jobs" }, attention: { source: null, fallback: "warning" } });
const entityIcon = (entity) => SmartIcon(ENTITY_ICONS[entity] || (entity ? "modules" : "dashboard"));
const artIcon = (name, href, fallback = ART_ICONS[name].fallback) => ART_ICONS[name].source
  ? `<img class="vsm-art-icon" data-vsm-art="${name}" src="${escape(href(ART_ICONS[name].source))}" alt="" aria-hidden="true" width="40" height="40" decoding="async">`
  : `<span class="vsm-art-icon" data-vsm-art="${name}" aria-hidden="true">${SmartIcon(fallback)}</span>`;

export function vistosEntitySources(item) {
  if (Array.isArray(item?.sources)) {
    const seen = new Set();
    return item.sources.filter((source) => object(source) && SOURCE_MODES.includes(source.mode)
      && !seen.has(source.mode) && seen.add(source.mode)).map((source) => ({
      ...source, available: source.available === true,
      count: knownCount(source.count) ? source.count : null,
      countVerified: source.countVerified === true && knownCount(source.count),
      label: scalar(source.label) || label(source.mode),
    }));
  }
  // Compatibility with a catalog cached during rollout. Stored counts describe
  // only the archive; live availability never implies a local zero or a count.
  const sources = [
    { mode: "archive", label: label("archive"), available: item?.storageAvailable === true && knownCount(item?.storedCount),
      count: knownCount(item?.storedCount) ? item.storedCount : null, countVerified: knownCount(item?.storedCount) },
    { mode: "live", label: label("live"), available: item?.liveReadAvailable === true
      || item?.liveReadAvailable === undefined && item?.source === "live" && item?.readAvailable === true,
      count: null, countVerified: false },
  ];
  if (item?.existingReadAvailable !== undefined || item?.defaultMode === "existing") sources.push({
    mode: "existing", label: label("existing"), available: item?.existingReadAvailable === true,
    count: knownCount(item?.existingCount) ? item.existingCount : null, countVerified: knownCount(item?.existingCount),
  });
  return sources;
}

export function vistosEntityDefaultMode(item) {
  const sources = vistosEntitySources(item), available = (mode) => sources.some((source) => source.mode === mode && source.available);
  for (const mode of [item?.defaultMode, item?.source, "existing", "archive", "live"]) if (available(mode)) return mode;
  return null;
}

export function vistosEntityConnected(item) {
  return typeof item?.connected === "boolean" ? item.connected : vistosEntitySources(item).some((source) => source.available);
}

const sourceFor = (item, mode) => vistosEntitySources(item).find((source) => source.mode === mode) || null;
const selectedMode = (state,item) => state.query.mode || vistosEntityDefaultMode(item);
const selectedReadable = (state,item) => sourceFor(item, selectedMode(state,item))?.available === true;
const sourceLabel = (source) => scalar(source?.label) || label(source?.mode || "none");
const sourceHasCount = (source) => source?.countVerified === true && knownCount(source.count);
const sourceMetric = (source) => sourceHasCount(source) ? count(source.count)
  : source?.available ? source.mode === "live" ? "Živý zdroj" : "Počet po otevření" : "Nepřipojeno";
const sourceRefreshStatus = (item, source) => {
  if (source?.syncStatus) return source.syncStatus;
  if (source?.mode === "archive") return item?.archiveSyncStatus
    || (!["managed_by_module", "on_demand"].includes(item?.syncStatus) ? item?.syncStatus : "unknown");
  if (source?.mode === vistosEntityDefaultMode(item) && item?.syncStatus) return item.syncStatus;
  return source?.mode === "existing" ? "managed_by_module" : source?.mode === "live" ? "on_demand" : "unknown";
};
const connectionBadge = (item) => vistosEntityConnected(item) ? badge("connected")
  : badge(["blocked", "error"].includes(item?.status) ? item.status : "not_connected", ["blocked", "error"].includes(item?.status) ? undefined : "Čeká na napojení");
const needsAttention = (item) => [item.status, item.syncStatus,
  ...vistosEntitySources(item).filter((source) => source.available).map((source) => source.healthStatus)]
  .some((status) => status === "blocked" || status === "error");
const sourceStateMarkup = (source) => {
  const states = [];
  if (["partial", "sample"].includes(source?.completeness)) states.push(badge(source.completeness));
  if (["blocked", "error"].includes(source?.healthStatus)) states.push(badge(source.healthStatus, "Zdroj vyžaduje řešení"));
  if (source?.stale === true) states.push(badge("partial", "Údaje mohou být starší"));
  return states.length ? `<div class="vsm-source-status">${states.join("")}</div>` : "";
};

function sharedDirectoryLink(state, item) {
  if (!["Company", "DirectoryBranch"].includes(item?.entity)) return "";
  const directory = state.catalog?.entities.find((entity) => entity.entity === "DirectoryWithBranch");
  if (!vistosEntityConnected(directory) || !vistosEntityDefaultMode(directory)) return "";
  return `<p class="vsm-related-source">Dostupný je také společný stávající adresář.<br><a href="${escape(state.href(vistosModuleRoute({entity:"DirectoryWithBranch"})))}" data-link>Otevřít společný adresář firem a poboček</a></p>`;
}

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
    && (!query.mode || payload.source.mode === query.mode)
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
  return `<nav class="vsm-tabs" aria-label="Datové oblasti Vistosu">${tabs.map((item) => `<a href="${escape(state.href(vistosModuleRoute({ entity:item.entity })))}" data-link${current === item.entity ? ' aria-current="page"' : ""}>${entityIcon(item.entity)}<span>${escape(item.label)}</span></a>`).join("")}</nav>
    <label class="vsm-mobile-nav"><span>Datová oblast</span><select data-vsm-nav>${tabs.map((item) => `<option value="${escape(state.href(vistosModuleRoute({ entity:item.entity })))}"${current === item.entity ? " selected" : ""}>${escape(item.label)}</option>`).join("")}</select></label>`;
}

export function renderVistosDashboard(payload, href = (path) => path) {
  const entities = payload.entities || [];
  const connected = entities.filter(vistosEntityConnected).length;
  const archived = entities.filter((item) => knownCount(item.storedCount) && item.storedCount > 0).length;
  const issues = entities.filter(needsAttention).length;
  const waiting = entities.filter((item) => !vistosEntityConnected(item) && !needsAttention(item)).length;
  const unavailable = entities.filter((item) => !vistosEntityConnected(item) && needsAttention(item)).length;
  const selections = entities.map((item) => ({ item, source: sourceFor(item, vistosEntityDefaultMode(item)) }));
  const max = Math.max(1, ...selections.filter(({source}) => sourceHasCount(source)).map(({source}) => source.count));
  const width = (source) => Math.min(100, Math.max(source.count ? 1 : 0, 100 * source.count / max));
  const ring = entities.length ? Math.round(100 * connected / entities.length) : 0;
  const kpi = (name, title, value, help, fallback) => `<article data-vsm-kpi="${name}"><div class="vsm-kpi-heading"><span>${title}</span>${artIcon(name,href,fallback)}</div><strong>${count(value)}</strong><small>${help}</small></article>`;
  return `<div class="vsm-kpis" aria-label="Přehled datových oblastí">
    ${kpi("areas", "Datové oblasti", entities.length, "Všechny oblasti tohoto propojení")}
    ${kpi("connected", "Připojené oblasti", connected, "Mají dostupný způsob čtení")}
    ${kpi("archive", "Oblasti s archivními záznamy", archived, "Úplnost archivu se ověřuje samostatně")}
    ${kpi("attention", "Chyby a blokace", issues, `${count(waiting)} oblastí čeká na napojení`, issues ? "warning" : waiting ? "time" : "check")}
  </div>
  <div class="vsm-dashboard-grid"><section class="vsm-panel"><div class="vsm-panel-heading">${SmartIcon("reports")}<h2>Dostupné zdroje dat</h2></div><p class="vsm-note">Každá oblast otevře uvedený zdroj. Počet živého seznamu se ověří po jeho otevření.</p>
    <ul class="vsm-chart-legend" aria-label="Vysvětlení zdrojů"><li data-source-mode="archive">Archiv Vistos</li><li data-source-mode="existing">Evidence Smart</li><li data-source-mode="live">Živě z Vistosu</li></ul>
    <ul class="vsm-bars" aria-label="Zdroje a počty podle datových oblastí">${selections.map(({item,source}) => `<li><a href="${escape(href(vistosModuleRoute({entity:item.entity})))}" data-link class="vsm-bar-row" data-source-mode="${escape(source?.mode || "none")}"><span class="vsm-bar-icon">${entityIcon(item.entity)}</span><span class="vsm-bar-heading"><span>${escape(entityName(item))}</span><small>${escape(sourceLabel(source))}</small></span><strong>${escape(sourceMetric(source))}</strong>${sourceHasCount(source) ? `<span class="vsm-bar-track" aria-hidden="true"><i style="width:${width(source)}%"></i></span>` : ""}</a></li>`).join("")}</ul>
    <p class="vsm-note vsm-overlap-note">Počty různých zdrojů se nesčítají. Společný adresář může obsahovat stejné firmy a pobočky jako jejich samostatné záložky.</p>
  </section><section class="vsm-panel vsm-health"><div class="vsm-panel-heading">${SmartIcon("dashboard")}<h2>Pokrytí připojenými zdroji</h2></div><div class="vsm-ring" style="--vsm-progress:${ring}%" role="img" aria-label="${count(connected)} z ${count(entities.length)} datových oblastí má připojený zdroj"><span><strong>${count(connected)}<small> / ${count(entities.length)}</small></strong><span>připojených oblastí</span></span></div>
    <dl class="vsm-coverage"><div><dt>Připojeno</dt><dd>${count(connected)}</dd></div><div><dt>Čeká na napojení</dt><dd>${count(waiting)}</dd></div><div><dt>Blokované bez dostupného zdroje</dt><dd>${count(unavailable)}</dd></div></dl>
    <p class="vsm-note">Připojení znamená dostupný způsob čtení. Aktuální odpověď zdroje ověří otevření seznamu. Blokace může souviset i s oprávněním.</p><p class="vsm-note">Obnova přehledu probíhá každou minutu. Sama nespouští synchronizaci; živé seznamy se čtou při otevření záložky.</p>
  </section></div>
  <section class="vsm-areas"><div class="vsm-panel-heading">${SmartIcon("modules")}<h2>Stav jednotlivých oblastí</h2></div><p class="vsm-note">Zdroj, jeho aktualizace a rozsah archivu jsou uvedeny pro každou oblast zvlášť.</p><div class="vsm-entity-grid">${selections.map(({item,source}) => `<article class="vsm-entity-card" data-entity="${escape(item.entity)}"><header><h3><a href="${escape(href(vistosModuleRoute({entity:item.entity})))}" data-link>${entityIcon(item.entity)}<span>${escape(entityName(item))}</span></a></h3>${connectionBadge(item)}</header>
    <dl><div><dt>Zdroj seznamu</dt><dd>${escape(sourceLabel(source))}</dd></div><div><dt>Počet ve zvoleném zdroji</dt><dd>${escape(sourceMetric(source))}${sourceHasCount(source) && source?.countObservedAt ? `<small>Počet ověřen: ${escape(date(source.countObservedAt))}</small>` : ""}</dd></div><div><dt>Aktualizace zdroje</dt><dd>${badge(sourceRefreshStatus(item,source))}</dd></div><div><dt>Archiv Vistos</dt><dd>${count(item.storedCount)}</dd></div><div><dt>Úplnost archivu</dt><dd>${badge(item.completeness)}</dd></div>${knownCount(item.sourceCount) ? `<div><dt>${item.sourceCountVerified === true ? "Ověřený rozsah Vistosu" : "Poslední známý rozsah"}</dt><dd>${count(item.sourceCount)}${item.sourceCountVerified !== true ? " · neověřeno" : ""}${sourceCountObservedAt(item) ? `<small>${escape(date(sourceCountObservedAt(item)))}</small>` : ""}</dd></div>` : ""}</dl>
    ${sourceStateMarkup(source)}<p class="vsm-note">${escape(source?.scopeDescription || entityMessage(item) || "Podrobnosti a dostupná data najdete v záložce oblasti.")}</p></article>`).join("")}</div></section>`;
}

function entityState(state,item,mode) {
  const source = sourceFor(item,mode);
  const loadedSource = state.payload?.source?.mode === mode ? state.payload.source : null;
  const metric = loadedSource && !state.query.id ? count(state.payload.pagination.total) : sourceMetric(source);
  return `<div class="vsm-source-grid"><div><span>Zdroj zobrazení</span><strong>${escape(loadedSource?.label || sourceLabel(source))}</strong></div><div><span>Počet ve zvoleném zdroji</span><strong>${escape(metric)}</strong></div><div><span>Aktualizace zdroje</span>${badge(sourceRefreshStatus(item,source))}</div><div><span>Záznamy v archivu Vistos</span><strong>${count(item?.storedCount)}</strong><small>Úplnost archivu: ${escape(label(item?.completeness))}</small></div></div>`;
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
      return `<tbody class="vsm-record"><tr>${columns.map((column) => `<td data-label="${escape(column.label || column.key)}">${escape(vistosCellText(row.values[column.key]))}</td>`).join("")}<td>${row.quality?.status === "review" ? `<span class="vsm-row-quality">${badge("blocked", "Částky vyžadují kontrolu")}</span>` : ""}<button type="button" data-vsm-detail="${detailId}" data-vsm-key="${escape(key)}" aria-expanded="${expanded}" aria-controls="${detailId}">${SmartIcon("chevron-down")}<span>Detail záznamu ${escape(scalar(row.id))}</span></button></td></tr>
        <tr id="${detailId}" class="vsm-detail-row"${expanded ? "" : " hidden"}><td colspan="${columns.length+1}"><dl class="vsm-details">${payload.columns.map((column) => `<div><dt>${escape(column.label || column.key)}</dt><dd>${escape(vistosCellText(row.values[column.key]))}</dd></div>`).join("")}</dl></td></tr></tbody>`;
    }).join("")}</table></div>` : '<div class="vsm-empty"><h3>Na této stránce není shoda</h3><p>Změňte filtr nebo přejděte na jinou stránku.</p><button type="button" data-vsm-clear-filter>Vymazat filtr stránky</button></div>'}
    <nav class="vsm-pagination" aria-label="Stránkování záznamů"><button type="button" data-vsm-page="${paging.page-1}"${paging.hasPrevious ? "" : " disabled"}>${SmartIcon("chevron-left")}<span>Předchozí stránka</span></button><span>Strana ${count(paging.page)} z ${count(Math.max(1,Math.ceil(paging.total/paging.pageSize)))}</span><button type="button" data-vsm-page="${paging.page+1}"${paging.hasNext ? "" : " disabled"}><span>Další stránka</span>${SmartIcon("chevron-right")}</button></nav>`;
}

function bodyMarkup(state) {
  const item = state.catalog?.entities.find((entity) => entity.entity === state.query.entity);
  const note = state.error ? `<div class="vsm-alert" role="alert"><strong>${escape(humanError(state.error))}</strong>${state.payload ? '<p>Zobrazeny jsou dříve načtené údaje; jejich aktuálnost se nepodařilo ověřit.</p>' : ""}${state.query.entity ? `<a href="${escape(state.href(vistosModuleRoute({entity:state.query.entity})))}" data-link>Otevřít celý seznam</a>` : ""}</div>` : "";
  if (!state.query.valid) return '<div class="vsm-panel" role="alert"><h2>Neplatný filtr</h2><p>Otevřete oblast z nabídky nebo zadejte kladné celočíselné ID.</p></div>';
  if (!state.query.entity) return note + (state.payload ? renderVistosDashboard(state.payload,state.href) : state.status === "loading" ? '<div class="vsm-panel" role="status">Načítám dashboard…</div>' : "");
  if (!item) return note + (state.status === "loading" ? '<div class="vsm-panel" role="status">Načítám oblast…</div>' : '<div class="vsm-panel"><h2>Oblast není dostupná</h2><p>Vyberte některou z dostupných záložek.</p></div>');
  const mode = selectedMode(state,item);
  const canRead = selectedReadable(state,item);
  const sources = vistosEntitySources(item);
  if (mode && !sources.some((source) => source.mode === mode)) sources.push({mode,label:label(mode),available:false});
  const source = sourceFor(item,mode);
  const loadedSource = state.payload?.source?.mode === mode ? state.payload.source : null;
  const scopeDescription = loadedSource?.scopeDescription || source?.scopeDescription;
  const effectiveSource = {...source,...loadedSource};
  const sourceNote = mode === "live" ? "Seznam se čte ze živého zdroje při otevření této záložky."
    : mode === "existing" ? "Zobrazuje se již používaná evidence Smartu propojená s Vistosem. Nejde o nový import."
      : "Seznam používá archiv Vistosu uložený ve Smart.";
  return `<section class="vsm-panel"><header class="vsm-section-head"><div><div class="vsm-panel-heading">${entityIcon(item.entity)}<h2>${escape(entityName(item))}</h2></div><p>${escape(scopeDescription || entityMessage(item) || "Přehled dostupných záznamů této oblasti.")}</p>${sourceStateMarkup(effectiveSource)}</div>${connectionBadge(item)}</header>${entityState(state,item,mode)}
    ${mode === "archive" ? `<p class="vsm-note">Poslední potvrzená aktualizace archivu: ${escape(date(item.lastSyncAt))}. Obnova archivu: ${escape(label(sourceRefreshStatus(item,source)))}.</p>` : effectiveSource.sourceUpdatedAt ? `<p class="vsm-note">Datum podkladu zdroje: ${escape(date(effectiveSource.sourceUpdatedAt))}.</p>` : ""}
    <div class="vsm-source-select"><label for="vsm-data-mode">Zobrazení dat</label><select id="vsm-data-mode" data-vsm-mode${state.status === "loading" ? " disabled" : ""}>${!mode ? '<option value="" selected disabled>Zdroj není připojen</option>' : ""}${sources.map((entry) => `<option value="${escape(entry.mode)}"${mode === entry.mode ? " selected" : ""}${entry.available ? "" : " disabled"}>${escape(sourceLabel(entry))}</option>`).join("")}</select></div>
    ${!canRead ? `<div class="vsm-empty">${SmartIcon("info")}<h3>Čtení zatím není dostupné</h3><p>Stav zdroje a potřebné doplnění jsou uvedeny výše.${sources.some((entry) => entry.available) ? " Další připojený zdroj můžete vybrat v nabídce zobrazení." : ""}</p>${sharedDirectoryLink(state,item)}</div>` : `<p class="vsm-note">${sourceNote}</p><form class="vsm-filters" data-vsm-id-form><label><span>Přesné zdrojové ID</span><input name="sourceId" inputmode="numeric" autocomplete="off" pattern="[1-9][0-9]*" maxlength="16" value="${escape(state.query.id)}" aria-describedby="vsm-id-help"></label><button type="submit" data-vsm-id-submit${state.status === "loading" ? " disabled" : ""}>${SmartIcon("search")}<span>Načíst ID</span></button>${state.query.id ? `<a href="${escape(state.href(vistosModuleRoute({entity:item.entity,mode})))}" data-link>Celý seznam</a>` : ""}<label><span>Na stránce</span><select data-vsm-page-size${state.status === "loading" ? " disabled" : ""}>${[8,25,50].map((size) => `<option${size === state.query.pageSize ? " selected" : ""}>${size}</option>`).join("")}</select></label></form><p id="vsm-id-help" class="vsm-note">ID hledá jeden záznam. Textový filtr níže prohledává pouze aktuální stránku.</p>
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
const FOCUS_ATTRIBUTES = ["data-vsm-refresh", "data-vsm-nav", "data-vsm-mode", "data-vsm-page-size", "data-vsm-filter", "data-vsm-id-submit", "data-vsm-key", "data-vsm-page", "name", "href"];
const FOCUS_REGIONS = [".vsm-tabs", ".vsm-bars", ".vsm-entity-grid", ".vsm-header", ".vsm-source-select", ".vsm-filters", ".vsm-pagination", ".vsm-alert", ".vsm-empty"];
const focusRegion = (element) => FOCUS_REGIONS.find((selector) => element.closest(selector)) || "";
function renderFocus(root, pending) {
  const element = document.activeElement;
  if (!root.contains(element)) return element === document.body ? pending : null;
  const attribute = FOCUS_ATTRIBUTES.find((name) => element.hasAttribute(name));
  return attribute ? { attribute, value: element.getAttribute(attribute), tag: element.tagName, region: focusRegion(element),
    start: element.selectionStart, end: element.selectionEnd } : null;
}
function restoreRenderFocus(root, state) {
  const focus = state.renderFocus;
  if (!focus) return;
  const element = [...root.querySelectorAll(`[${focus.attribute}]`)].find((entry) => entry.tagName === focus.tag
    && entry.getAttribute(focus.attribute) === focus.value && focusRegion(entry) === focus.region && entry.getClientRects().length > 0);
  if (!element) { state.renderFocus = null; return; }
  if (element.disabled) return;
  element.focus({preventScroll:true});
  if (Number.isInteger(focus.start) && typeof element.setSelectionRange === "function") element.setSelectionRange(focus.start,focus.end);
  state.renderFocus = null;
}
function paint(state, onlyRows = false) {
  if (!active || active.state !== state || !active.root.isConnected) return;
  const root = active.root;
  root.setAttribute("aria-busy", String(state.status === "loading"));
  root.dataset.view = state.query.entity ? "entity" : "dashboard";
  if (onlyRows) { root.querySelector("[data-vsm-results]").innerHTML = rowsMarkup(state); return; }
  state.renderFocus = renderFocus(root,state.renderFocus);
  const previousTabs = root.querySelector(".vsm-tabs"), tabScroll = previousTabs?.scrollLeft || 0;
  const hadCurrentTab = !!previousTabs?.querySelector('[aria-current="page"]');
  root.innerHTML = `<header class="vsm-header"><div class="vsm-header-copy"><p class="vsm-eyebrow">SMART ODPADY / PŘEHLED DAT</p><h1>Vistos</h1><p>Datové oblasti, připojené zdroje a jejich aktualizace.</p></div><div class="vsm-header-art">${artIcon("vistos",state.href)}</div>
    <div class="vsm-header-footer"><div><span class="vsm-read-only">${SmartIcon("info")}Pouze pro čtení</span><p class="vsm-timestamp">${state.error && state.payload ? "Dříve načtený přehled" : "Přehled načten"}: ${escape(date(state.loadedAt))}${!state.query.entity ? " · Obnova přehledu každou minutu" : ""}</p></div><button type="button" data-vsm-refresh${state.status === "loading" ? " disabled" : ""}>${SmartIcon("refresh")}<span>${state.status === "loading" ? "Načítám…" : state.error ? "Zkusit znovu" : "Obnovit přehled"}</span></button></div></header>
    ${navigation(state)}${bodyMarkup(state)}`;
  const tabs = root.querySelector(".vsm-tabs"), currentTab = tabs?.querySelector('[aria-current="page"]');
  if (tabs) tabs.scrollLeft = tabScroll;
  if (!hadCurrentTab && currentTab && tabs.clientWidth) {
    const box = tabs.getBoundingClientRect(), selected = currentTab.getBoundingClientRect();
    if (selected.left < box.left || selected.right > box.right) tabs.scrollLeft += selected.left - box.left - 5;
  }
  restoreRenderFocus(root,state);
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
      const mode = selectedMode(state,item);
      if (state.payload && state.payload.source?.mode !== mode) state.payload = null;
      const params = new URLSearchParams({page:String(state.query.page),pageSize:String(state.query.pageSize)});
      if (state.query.id) params.set("id",state.query.id);
      params.set("mode",mode);
      const url = `/api/vistos/entities/${encodeURIComponent(state.query.entity)}?${params}`;
      const payload = await request(url);
      if (!current()) return;
      if (!validVistosPage(payload,{...state.query,mode})) throw Object.assign(new Error("Invalid data response"),{code:"vistos_invalid_response"});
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
  const go = (change) => {
    const item = state.catalog?.entities.find((entity) => entity.entity === state.query.entity);
    navigate(href(vistosModuleRoute({...state.query,mode:selectedMode(state,item) || "",...change})));
  };
  root.addEventListener("change", (event) => {
    if (event.target.matches("[data-vsm-nav]")) navigate(event.target.value);
    if (event.target.matches("[data-vsm-page-size]") && state.status !== "loading") go({page:1,pageSize:Number(event.target.value)});
    if (event.target.matches("[data-vsm-mode]") && state.status !== "loading") {
      const item = state.catalog?.entities.find((entity) => entity.entity === state.query.entity);
      const mode = event.target.value;
      const available = sourceFor(item,mode)?.available === true;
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
