import { uiActionContractAttributes, uiActionContractView } from "../data/uiActionContract.js";
import { CUSTOMER_COMPANIES_ROUTE, CUSTOMER_CONTACTS_ROUTE } from "../data/customerDirectoryRoutes.js";

const VIEWS = {
  companies: { title: "Seznam firem", endpoint: "/api/customers/companies", noun: "firem", singular: "firmy" },
  contacts: { title: "Seznam kontaktů", endpoint: "/api/customers/contacts", noun: "kontaktů", singular: "kontaktu" }
};
const PAGE_SIZES = [8, 25, 50];
const scalar = (value) => typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
const escape = (value) => scalar(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const text = (value, fallback = "Neuvedeno") => escape(scalar(value) || fallback);
const normalize = (value) => scalar(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("cs");
const integer = (value, fallback) => /^\d+$/.test(String(value || "")) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
const sourceId = (value) => /^[1-9]\d*$/.test(scalar(value)) && Number.isSafeInteger(Number(value)) ? scalar(value) : "";

function recordUrl(state, view, query = {}) {
  const route = view === "contacts" ? CUSTOMER_CONTACTS_ROUTE : CUSTOMER_COMPANIES_ROUTE;
  const search = new URLSearchParams(query).toString();
  return escape(state.href(route) + (search ? `?${search}` : ""));
}

function dateText(value) {
  const raw = scalar(value);
  if (!raw) return "Neuvedeno";
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw) && Number.isFinite(Date.parse(raw))) {
    return new Intl.DateTimeFormat("cs-CZ", { timeZone: "Europe/Prague", dateStyle: "medium", timeStyle: "short" }).format(new Date(raw));
  }
  return raw.replace("T", " ");
}

function sourceReference(reference) {
  return reference?.state === "source_reference" && scalar(reference?.id) && scalar(reference?.name)
    ? scalar(reference.name)
    : "";
}

function addressText(address) {
  return [scalar(address?.street), [scalar(address?.postalCode), scalar(address?.city)].filter(Boolean).join(" ")].filter(Boolean).join(", ");
}

export function filterCustomerDirectoryRows(rows, query, view) {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    const values = view === "contacts"
      ? [row.displayName, row.firstName, row.lastName, row.email, row.billingEmail, row.phone, sourceReference(row.company)]
      : [row.name, row.shortName, row.ico, row.vatId, row.email, row.billingEmail, row.phone, addressText(row.address)];
    const haystack = normalize(values.map(scalar).join(" "));
    return words.every((word) => haystack.includes(word));
  });
}

function detailField(label, value, fallback) {
  return `<div><dt>${escape(label)}</dt><dd>${text(value, fallback)}</dd></div>`;
}

function recordDetails(row, view) {
  const reference = view === "contacts" ? row.company : row.parent;
  const referenceName = sourceReference(reference);
  const referenceHelp = referenceName
    ? "Název propojeného subjektu je převzat z Vistosu. Typ subjektu a jeho samostatná karta nejsou ověřené."
    : "Ve zdroji není doložený jednoznačný název propojeného subjektu.";
  return `<dl class="customer-directory-details">
    ${view === "companies" ? detailField("Zkrácený název", row.shortName) + detailField("DIČ", row.vatId) : detailField("Jméno", row.firstName) + detailField("Příjmení", row.lastName)}
    ${detailField("E-mail", row.email)}${detailField("Fakturační e-mail", row.billingEmail)}${detailField("Telefon", row.phone)}
    ${view === "companies" ? detailField("Adresa", addressText(row.address)) : ""}
    ${detailField("Vazba ve Vistosu", referenceName, "Název subjektu není ověřený")}
    ${view === "contacts" ? detailField("Stav podle Vistosu", sourceReference(row.status), "Stav není uvedený") + detailField("Odchod ze subjektu podle Vistosu", row.leftCompany === true ? "Ano" : row.leftCompany === false ? "Ne" : "Neuvedeno") : ""}
    ${detailField("Vytvořeno ve zdroji", dateText(row.createdAt))}${detailField("Změněno ve zdroji", dateText(row.modifiedAt))}
  </dl><p class="customer-directory-note">${escape(referenceHelp)}</p>`;
}

function recordsTable(rows, state) {
  const view = state.view;
  const contacts = view === "contacts";
  return `<table class="customer-directory-table"><caption class="customer-directory-sr-only">${VIEWS[view].title}</caption>
    <thead><tr><th scope="col">${contacts ? "Kontakt" : "Firma"}</th><th scope="col">${contacts ? "Vazba ve Vistosu" : "IČO / adresa"}</th><th scope="col">E-mail / telefon</th><th scope="col"><span class="customer-directory-sr-only">Podrobnosti</span></th></tr></thead>
    ${rows.map((row, index) => {
      const name = contacts ? scalar(row.displayName) || [scalar(row.firstName), scalar(row.lastName)].filter(Boolean).join(" ") : scalar(row.name);
      const detailId = `customer-directory-detail-${index}`;
      const id = sourceId(row.id);
      const recordKey = id || String(index);
      const expanded = state.expanded.has(recordKey);
      const referenceId = row.company?.state === "source_reference" ? sourceId(row.company.id) : "";
      const relationLink = contacts
        ? referenceId ? `<a href="${recordUrl(state, "companies", { id: referenceId })}" data-link>Ověřit propojený subjekt</a>` : ""
        : id ? `<a href="${recordUrl(state, "contacts", { companyId: id })}" data-link>Kontakty tohoto subjektu</a>` : "";
      const exactLink = id && !state.hasId ? `<a href="${recordUrl(state, view, { id })}" data-link>Načíst ověřený detail ${VIEWS[view].singular}</a>` : "";
      return `<tbody class="customer-directory-record"><tr>
        <td data-label="${contacts ? "Kontakt" : "Firma"}"><strong>${text(name, contacts ? "Jméno není uvedené" : "Název firmy není uvedený")}</strong>${!contacts && row.shortName ? `<small>${text(row.shortName)}</small>` : ""}</td>
        <td data-label="${contacts ? "Vazba ve Vistosu" : "IČO / adresa"}">${contacts ? text(sourceReference(row.company), "Název subjektu není ověřený") : `${text(row.ico, "IČO neuvedeno")}<small>${text(addressText(row.address), "Adresa neuvedena")}</small>`}</td>
        <td data-label="E-mail / telefon">${text(row.email, "E-mail neuveden")}<small>${text(row.phone, "Telefon neuveden")}</small></td>
        <td class="customer-directory-row-action"><button type="button" data-customer-detail="${detailId}" data-customer-record-key="${escape(recordKey)}" aria-controls="${detailId}" aria-expanded="${expanded ? "true" : "false"}" aria-label="Podrobnosti ${VIEWS[view].singular} ${escape(name || "bez názvu")}">Podrobnosti ${VIEWS[view].singular}</button>${relationLink}</td>
      </tr><tr id="${detailId}" class="customer-directory-detail-row"${expanded ? "" : " hidden"}><td colspan="4">${recordDetails(row, view)}${exactLink}</td></tr></tbody>`;
    }).join("")}</table>`;
}

export function customerDirectorySection(view = "companies") {
  const safeView = Object.hasOwn(VIEWS, view) ? view : "companies";
  return `<section class="customer-directory" data-customer-directory="${safeView}" aria-labelledby="customer-directory-title" aria-busy="true"><h2 id="customer-directory-title">${VIEWS[safeView].title}</h2><p role="status">Načítám adresář…</p></section>`;
}

// Transient state only. It is cleared on account/permission changes and is never
// persisted in browser storage. A detached view cannot receive a late response.
let session = { owner: "", state: null };
let activeMount = null;

function ownerKey(user) {
  if (!user?.id) return "";
  return JSON.stringify([user.id, user.role, user.permissions, user.allowedModules, user.deniedModules, user.modules, user.status, user.active]);
}

export function customerDirectoryReadStatus(user) {
  if (session.owner !== ownerKey(user) || !session.state) return { status: "idle" };
  const state = session.state;
  return { status: state.status, view: state.view, loadedAt: state.payload?.source?.loadedAt || "", total: state.payload?.pagination?.total ?? null };
}

function humanError(error) {
  if (error?.status === 401) return "Přihlášení vypršelo. Přihlaste se znovu.";
  if (error?.status === 403) return "K tomuto adresáři nemáte přístup.";
  if (error?.status === 429) return "Vistos nyní dosáhl limitu požadavků. Zkuste načtení zopakovat později.";
  if (error?.code === "customer_page_out_of_range") return "Počet záznamů se změnil a tato stránka už není dostupná. Otevřete první stránku.";
  if (error?.status === 400) return "Odkaz obsahuje neplatný nebo nepodporovaný filtr. Otevřete celý seznam.";
  const reasons = {
    customer_source_changed: "Údaje se během čtení změnily. Obnovte seznam.",
    customer_source_count_unverified: "Vistos nepotvrdil počet záznamů. Seznam nyní nelze spolehlivě stránkovat.",
    customer_source_filter_unverified: "Vistos nepotvrdil požadovaný filtr záznamů. Výsledek proto není zobrazený.",
    customer_source_identity_unverified: "Identitu vráceného záznamu nelze ověřit. Výsledek proto není zobrazený.",
    customer_source_order_unverified: "Vistos nepotvrdil pořadí záznamů. Seznam nyní nelze spolehlivě stránkovat.",
    customer_source_page_unverified: "Zdroj nevrátil ověřenou úplnou stránku. Zkuste načtení zopakovat.",
    customer_source_permission_denied: "Vistos nepovolil čtení tohoto seznamu. Přístup ke zdroji musí ověřit správce.",
    customer_source_schema_unverified: "Podobu údajů ve Vistosu se nepodařilo ověřit. Napojení musí ověřit správce.",
    customer_read_limit: "Načtení překročilo bezpečný limit požadavků. Zkuste ho zopakovat později."
  };
  if (Object.hasOwn(reasons, error?.code)) return reasons[error.code];
  return "Adresář se nepodařilo načíst. Zkuste načtení zopakovat.";
}

function validPayload(payload, state) {
  const paging = payload?.pagination;
  if (state.hasId && (!sourceId(state.id) || !Array.isArray(payload?.rows) || payload.rows.some((row) => sourceId(row?.id) !== state.id) || paging?.total > 1)) return false;
  if (state.hasCompanyId && (!sourceId(state.companyId) || !Array.isArray(payload?.rows) || payload.rows.some((row) => row?.company?.state !== "source_reference" || sourceId(row.company.id) !== state.companyId))) return false;
  return ["ready", "empty"].includes(payload?.status) && payload.readOnly === true && Array.isArray(payload.rows)
    && payload.rows.every((row) => row && typeof row === "object" && !Array.isArray(row))
    && paging?.page === state.page && paging?.pageSize === state.pageSize
    && Number.isSafeInteger(paging.total) && paging.total >= 0
    && typeof paging.hasNext === "boolean" && typeof paging.hasPrevious === "boolean"
    && payload.rows.length <= state.pageSize && payload.source?.provider === "vistos"
    && payload.source.countVerified === true && payload.source.orderVerified === true && payload.source.filterVerified === true;
}

function toolbar(state) {
  const action = uiActionContractView({ id: "customer-directory-refresh", busy: state.status === "loading", outcome: state.status === "error" ? "error" : state.status === "ready" ? "success" : "idle", idleLabel: "Obnovit seznam", busyLabel: "Načítám seznam…", successLabel: "Obnovit seznam", errorLabel: "Zkusit načtení znovu" });
  const scoped = state.hasId || state.hasCompanyId;
  const scopeLabel = state.hasId ? "Ověřuje se jeden záznam podle přesného zdrojového ID." : "Zobrazeny jsou kontakty jedné vazby ve Vistosu. Název ani typ subjektu se z ID neodvozuje.";
  return `<header class="customer-directory-head"><div><h2 id="customer-directory-title">${state.hasId ? `Detail ${VIEWS[state.view].singular}` : VIEWS[state.view].title}</h2><p>Údaje z adresáře Vistos.</p></div><button type="button" class="customer-directory-refresh ui-action-contract" data-customer-refresh ${uiActionContractAttributes(action)}>${escape(action.label)}</button></header>
    ${scoped ? `<div class="customer-directory-scope"><p>${scopeLabel}</p><a href="${recordUrl(state, state.view)}" data-link>Zpět na celý seznam ${VIEWS[state.view].noun}</a></div>` : ""}
    <div class="customer-directory-filters"><label><span>Filtr aktuální stránky</span><input type="search" data-customer-filter autocomplete="off" maxlength="160" placeholder="Jméno, název nebo kontakt" value="${escape(state.filter)}" aria-describedby="customer-directory-filter-help"></label>
    <label class="customer-directory-page-size"><span>Na stránce</span><select data-customer-page-size aria-label="Počet záznamů na stránce">${PAGE_SIZES.map((size) => `<option value="${size}"${size === state.pageSize ? " selected" : ""}>${size}</option>`).join("")}</select></label></div>
    <p id="customer-directory-filter-help" class="customer-directory-note">Filtr prohledává pouze právě načtenou stránku, nikoli celý adresář.</p>`;
}

function results(state) {
  if (state.status === "loading") return `<div class="customer-directory-state" role="status"><h3>Načítám ${VIEWS[state.view].title.toLocaleLowerCase("cs")}…</h3><p>Čekám na ověřenou odpověď zdroje.</p></div>`;
  if (state.status === "error") return `<div class="customer-directory-state customer-directory-state--error" role="alert"><h3>${VIEWS[state.view].title} se nepodařilo načíst</h3><p>${escape(humanError(state.error))}</p>${state.error?.code === "customer_page_out_of_range" ? '<button type="button" data-customer-page="1">Otevřít první stránku</button>' : state.error?.status === 400 ? `<a href="${recordUrl(state, state.view)}" data-link>Otevřít celý seznam</a>` : ""}</div>`;
  const payload = state.payload;
  if (!payload) return "";
  const rows = filterCustomerDirectoryRows(payload.rows, state.filter, state.view);
  const page = payload.pagination;
  const count = state.filter ? `Filtr aktuální stránky: ${rows.length} z ${payload.rows.length} záznamů.` : `Na stránce ${payload.rows.length} záznamů.`;
  const total = `${state.hasId || state.hasCompanyId ? "Celkem pro tuto vazbu" : "Celkem ve zdroji"} ${page.total.toLocaleString("cs-CZ")}.`;
  const empty = payload.rows.length === 0
    ? `<div class="customer-directory-state"><h3>${state.hasId && page.total === 0 ? "Záznam nebyl ve zdroji nalezen" : page.total === 0 ? `Seznam ${VIEWS[state.view].noun} je prázdný` : "Na této stránce nejsou záznamy"}</h3><p>${page.total === 0 ? state.hasCompanyId ? "Zdroj pro tuto vazbu nevrátil žádné kontakty." : "Zdroj vrátil ověřený prázdný výsledek." : "Vraťte se na předchozí nebo první stránku."}</p>${page.page > 1 ? '<button type="button" data-customer-page="1">Otevřít první stránku</button>' : ""}</div>`
    : `<div class="customer-directory-state"><h3>Na této stránce není shoda</h3><p>Změňte filtr nebo přejděte na jinou stránku adresáře.</p><button type="button" data-customer-clear-filter>Vymazat filtr stránky</button></div>`;
  return `<p class="customer-directory-count" role="status">${escape(count)} ${escape(total)}</p>
    <p class="customer-directory-source">Zdroj: Vistos · Načteno ${text(dateText(payload.source.loadedAt), "čas neuveden")}</p>
    ${rows.length ? recordsTable(rows, state) : empty}
    <nav class="customer-directory-pagination" aria-label="Stránkování adresáře"><button type="button" data-customer-page="${page.page - 1}"${page.hasPrevious ? "" : " disabled"}>Předchozí stránka</button><span>Strana ${page.page}${page.total > 0 ? ` z ${Math.ceil(page.total / page.pageSize)}` : ""}</span><button type="button" data-customer-page="${page.page + 1}"${page.hasNext ? "" : " disabled"}>Další stránka</button></nav>`;
}

function paint(state, onlyResults = false) {
  const mount = activeMount;
  if (!mount || mount.state !== state || !mount.root.isConnected) return;
  mount.root.setAttribute("aria-busy", String(state.status === "loading"));
  if (onlyResults) {
    mount.root.querySelector("[data-customer-results]").innerHTML = results(state);
    return;
  }
  mount.root.innerHTML = `${toolbar(state)}<div data-customer-results>${results(state)}</div>`;
  mount.root.querySelector("[data-customer-page-size]").disabled = state.status === "loading";
}

async function load(state, apiJson, owner) {
  if (state.status === "loading") return;
  const revision = ++state.revision;
  state.status = "loading";
  state.payload = null;
  state.error = null;
  paint(state);
  try {
    const query = new URLSearchParams({ page: String(state.page), pageSize: String(state.pageSize) });
    if (state.hasId) query.set("id", state.id);
    if (state.hasCompanyId) query.set("companyId", state.companyId);
    const payload = await apiJson(`${VIEWS[state.view].endpoint}?${query}`, { method: "GET", cache: "no-store" });
    if (session.owner !== owner || session.state !== state || state.revision !== revision) return;
    if (!validPayload(payload, state)) throw Object.assign(new Error("Adresář neposkytl ověřenou stránku."), { code: "customer_source_page_unverified" });
    state.payload = payload;
    if (state.hasId && !state.loadedOnce) payload.rows.forEach((row) => state.expanded.add(sourceId(row.id)));
    state.loadedOnce = true;
    state.status = "ready";
  } catch (error) {
    if (session.owner !== owner || session.state !== state || state.revision !== revision) return;
    state.payload = null;
    state.status = "error";
    state.error = { status: error?.status, code: scalar(error?.payload?.code || error?.code) };
  }
  paint(state);
}

export function mountCustomerDirectory(app, { apiJson, user, navigate, href = (route) => route } = {}) {
  const owner = ownerKey(user);
  if (session.owner !== owner) {
    activeMount?.dispose(); activeMount = null;
    session = { owner, state: null };
  }
  const root = app.querySelector("[data-customer-directory]");
  if (!root || !owner) { activeMount?.dispose(); activeMount = null; return; }
  if (activeMount?.root === root) return;
  activeMount?.dispose();
  const view = Object.hasOwn(VIEWS, root.dataset.customerDirectory) ? root.dataset.customerDirectory : "companies";
  const params = new URLSearchParams(window.location.search);
  const mobile = window.matchMedia("(max-width: 720px)").matches;
  const requestedSize = integer(params.get("pageSize"), 0);
  const pageSize = PAGE_SIZES.includes(requestedSize) ? requestedSize : mobile ? 8 : 25;
  const page = integer(params.get("page"), 1);
  const hasId = params.has("id"), id = params.get("id") || "";
  const hasCompanyId = view === "contacts" && params.has("companyId"), companyId = hasCompanyId ? params.get("companyId") || "" : "";
  const key = JSON.stringify([view, page, pageSize, hasId, id, hasCompanyId, companyId]);
  if (session.state?.key !== key) {
    const filter = session.state?.view === view ? session.state.filter : "";
    session.state = { key, view, page, pageSize, hasId, id, hasCompanyId, companyId, href, filter, expanded: new Set(), loadedOnce: false, status: "idle", payload: null, error: null, revision: 0 };
  }
  const state = session.state;
  state.href = href;
  const listeners = new AbortController();
  activeMount = { root, state, dispose: () => listeners.abort() };
  const goToPage = (nextPage, nextSize = pageSize) => {
    const url = new URL(window.location.href);
    url.searchParams.set("page", String(Math.max(1, nextPage)));
    url.searchParams.set("pageSize", String(nextSize));
    navigate(`${url.pathname}${url.search}${url.hash}`);
  };
  root.addEventListener("input", (event) => {
    if (!event.target.matches("[data-customer-filter]")) return;
    state.filter = event.target.value;
    paint(state, true);
  }, { signal: listeners.signal });
  root.addEventListener("change", (event) => {
    if (event.target.matches("[data-customer-page-size]") && state.status !== "loading") goToPage(1, integer(event.target.value, 25));
  }, { signal: listeners.signal });
  root.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    if (button.hasAttribute("data-customer-refresh")) { void load(state, apiJson, owner); return; }
    if (button.hasAttribute("data-customer-clear-filter")) {
      state.filter = "";
      const input = root.querySelector("[data-customer-filter]"); input.value = ""; input.focus();
      paint(state, true); return;
    }
    if (button.hasAttribute("data-customer-page") && state.status !== "loading") { goToPage(integer(button.dataset.customerPage, 1)); return; }
    if (button.hasAttribute("data-customer-detail")) {
      const detail = root.querySelector(`#${button.dataset.customerDetail}`);
      if (detail) {
        detail.hidden = !detail.hidden;
        button.setAttribute("aria-expanded", String(!detail.hidden));
        if (detail.hidden) state.expanded.delete(button.dataset.customerRecordKey);
        else state.expanded.add(button.dataset.customerRecordKey);
      }
    }
  }, { signal: listeners.signal });
  paint(state);
  if (state.status === "idle") void load(state, apiJson, owner);
}
