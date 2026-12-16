import { hasPermission } from "../permissions.js";
import { createEmployeeEventsState, EMPLOYEE_EVENT_KINDS } from "../data/employeeEvents.js";
import { SmartIcon } from "./icons/SmartIcon.js";

const PREVIEW_ROWS = 3;
const DEFINITIONS = {
  namedays: { title: "Dnešní svátky", icon: "calendar", partial: "Pro určení všech svátků chybí některé údaje." },
  vacations: { title: "Schválené dovolené", icon: "absence", partial: "Část schválených dovolených nelze ověřit." },
  anniversaries: { title: "Pracovní výročí", icon: "time", partial: "Některá výročí nelze určit." }
};
const STATE_MESSAGES = {
  offline: "Jste offline. Po připojení a ověření přístupu načteme aktuální přehled.",
  checking: "Ověřuji přístup k dnešním aktualitám…",
  paused: "Aktuality se zobrazí po ověření přístupu.",
  rollover: "Začal nový den. Načítám dnešní aktuality…",
  session: "Přístup se změnil. Ověřuji aktuální oprávnění.",
  unavailable: "Dnešní aktuality se nepodařilo načíst. Zkuste přehled obnovit."
};

function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function displayDate(date) {
  return new Intl.DateTimeFormat("cs-CZ", {
    day: "numeric", month: "long", year: "numeric", timeZone: "UTC"
  }).format(new Date(`${date}T12:00:00Z`));
}

function scopeLabel(scope) {
  return scope === "company" ? "Ve firmě" : scope === "directReportsAndSelf" ? "Já a přímí podřízení" : "Pouze já";
}

function headingScope(categories) {
  const scopes = Object.values(categories).filter(category => category.status !== "forbidden").map(category => category.scope);
  if (scopes.includes("company")) return "Dnes ve firmě";
  if (scopes.includes("directReportsAndSelf")) return "Dnes v mém týmu";
  return "Moje dnešní aktuality";
}

function emptyMessage(kind, scope) {
  const self = scope === "self";
  if (kind === "namedays") return self ? "Dnes nemáte svátek." : "Dnes v tomto přehledu nikdo nemá svátek.";
  if (kind === "vacations") return self ? "Dnes nemáte schválenou dovolenou." : "Dnes v tomto přehledu nikdo nemá schválenou dovolenou.";
  return self ? "Dnes nemáte výročí 5, 10, 15 ani 20 let." : "Dnes tu není výročí 5, 10, 15 ani 20 let.";
}

function itemDetail(kind, item) {
  if (kind === "anniversaries") return `${item.years} let ve firmě`;
  if (kind === "namedays") return "Dnes má svátek";
  if (item.halfDay === true) return "Schválená dovolená · půl dne";
  if (item.halfDay === false) return "Schválená dovolená · celý den";
  return "Schválená dovolená · část dne není upřesněna";
}

function categoryMarkup(kind, category, expanded) {
  if (category.status === "forbidden") return "";
  const definition = DEFINITIONS[kind];
  const title = kind === "anniversaries" && category.scope === "self" ? "Moje výročí" : definition.title;
  const unavailable = category.status === "unavailable";
  const partial = category.dataComplete === false || (!category.complete && !category.hasMore);
  const items = category.items;
  const count = items.length;
  const shown = expanded ? items : items.slice(0, PREVIEW_ROWS);
  const badge = unavailable ? "Nedostupné" : count ? `${count}${category.hasMore ? "+" : ""}`
    : partial ? "Neúplné" : category.hasMore ? "Další část" : "0";
  const countDescription = unavailable ? "Zdroj nedostupný" : !count && (partial || category.hasMore)
    ? "Přehled zatím není úplný" : partial || category.hasMore
    ? `${count} dosud potvrzených událostí, přehled není úplný` : `${count} událostí`;
  let body;
  if (unavailable) {
    body = `<p class="employee-events__message">Údaje se nepodařilo načíst. Zkuste přehled obnovit.</p>`;
  } else if (items.length) {
    body = `<ul class="employee-events__list" id="employee-events-${kind}-list">${shown.map(item => `<li>
      <span class="employee-events__name"><bdi>${escapeHtml(item.displayName)}</bdi></span>
      <span class="employee-events__detail">${escapeHtml(itemDetail(kind, item))}</span>
    </li>`).join("")}</ul>`;
  } else {
    body = `<p class="employee-events__message">${escapeHtml(partial
      ? "Úplný přehled dnes nelze určit." : category.hasMore
        ? "V načtené části zatím není událost. Pokračujte načtením další části."
        : emptyMessage(kind, category.scope))}</p>`;
  }
  const toggle = count > PREVIEW_ROWS ? `<button type="button" class="employee-events__button employee-events__button--text"
    id="employee-events-${kind}-toggle" data-employee-events-action="expand" data-employee-events-kind="${kind}"
    aria-expanded="${expanded}" aria-controls="employee-events-${kind}-list">${expanded ? "Zobrazit méně"
      : category.hasMore ? `Zobrazit načtené (${count})` : `Zobrazit všechny (${count})`}</button>` : "";
  return `<article class="employee-events__card employee-events__card--${kind}" aria-labelledby="employee-events-${kind}-title">
    <div class="employee-events__card-heading">
      <span class="employee-events__icon">${SmartIcon(definition.icon)}</span>
      <div class="employee-events__card-label"><h3 id="employee-events-${kind}-title">${escapeHtml(title)}</h3>
        <p>${escapeHtml(scopeLabel(category.scope))}</p></div>
      <span class="employee-events__count${unavailable || partial ? " employee-events__count--muted" : ""}"
        aria-label="${escapeHtml(countDescription)}">${escapeHtml(badge)}</span>
    </div>
    ${body}
    ${partial && !unavailable ? `<p class="employee-events__notice">${SmartIcon("warning")}<span>${escapeHtml(definition.partial)}</span></p>` : ""}
    ${toggle}
  </article>`;
}

function loadingCards(user) {
  return EMPLOYEE_EVENT_KINDS.filter(kind => kind === "vacations" || hasPermission(user, "employees", "view"))
    .map(kind => `<article class="employee-events__card employee-events__card--loading" aria-labelledby="employee-events-${kind}-title">
      <div class="employee-events__card-heading"><span class="employee-events__icon">${SmartIcon(DEFINITIONS[kind].icon)}</span>
      <h3 id="employee-events-${kind}-title">${escapeHtml(DEFINITIONS[kind].title)}</h3></div>
      <span class="employee-events__skeleton" aria-hidden="true"></span>
      <span class="employee-events__skeleton employee-events__skeleton--short" aria-hidden="true"></span>
    </article>`).join("");
}

export function renderEmployeeEvents(view, user, expanded = new Set()) {
  if (!view || !hasPermission(user, "absence", "view") || view.error === "forbidden") return "";
  const data = view.data;
  if (data && EMPLOYEE_EVENT_KINDS.every(kind => data.categories[kind].status === "forbidden")) return "";
  const busy = view.loading || view.pageLoading;
  const blocked = ["offline", "checking", "paused", "session"].includes(view.error);
  const status = view.pageLoading ? "Načítám další část přehledu…" : view.loading
    ? data ? "Obnovuji přehled…" : "Načítám dnešní aktuality…"
    : STATE_MESSAGES[view.error] || "";
  const hasMore = data?.hasMore;
  return `<section class="employee-events" data-employee-events aria-labelledby="employee-events-title" aria-busy="${Boolean(busy)}">
    <header class="employee-events__heading">
      <div><h2 id="employee-events-title">Aktuality</h2><p>${data ? escapeHtml(headingScope(data.categories)) : "Dnešní aktuality"}</p></div>
      <div class="employee-events__tools">
        <span class="employee-events__date">${data ? `<time datetime="${escapeHtml(data.date)}">${escapeHtml(displayDate(data.date))}</time> · Praha` : "Časové pásmo Praha"}</span>
        <button type="button" class="employee-events__button employee-events__refresh" id="employee-events-refresh"
          data-employee-events-action="refresh" aria-label="Obnovit dnešní aktuality" aria-disabled="${Boolean(busy || blocked)}"${blocked ? " disabled" : ""}>
          ${SmartIcon("refresh")}<span>Obnovit</span>
        </button>
      </div>
    </header>
    <p class="employee-events__status${status ? "" : " employee-events__status--empty"}" role="status" aria-live="polite">${escapeHtml(status)}</p>
    ${data ? `<div class="employee-events__grid">${EMPLOYEE_EVENT_KINDS.map(kind => categoryMarkup(kind, data.categories[kind], expanded.has(kind))).join("")}</div>`
      : view.loading || view.error === "loading" ? `<div class="employee-events__grid">${loadingCards(user)}</div>` : ""}
    ${view.pageError ? `<p class="employee-events__notice" role="status">${escapeHtml(view.pageError)}</p>` : ""}
    ${hasMore ? `<div class="employee-events__pagination"><p>Načtena je část oprávněného přehledu. Počty zahrnují pouze potvrzené načtené události.</p>
      ${data.nextCursor ? `<button type="button" id="employee-events-more" class="employee-events__button" data-employee-events-action="more"
        aria-disabled="${Boolean(busy)}">${view.pageLoading ? "Načítám další část…" : "Načíst další část"}</button>`
        : `<p class="employee-events__notice">Další část nyní není dostupná. Zkuste přehled obnovit.</p>`}</div>` : ""}
  </section>`;
}

export function createEmployeeEvents(options) {
  const { onChange = () => {}, doc = globalThis.document } = options;
  let boundRoot = null;
  let expanded = new Set();
  let identity = "";
  let day = "";
  let mountedUser = null;

  function changed() {
    const focused = doc?.activeElement;
    const focusId = focused?.dataset?.employeeEventsAction && boundRoot?.contains(focused) ? focused.id : null;
    onChange();
    if (focusId) {
      const next = boundRoot?.querySelector(`#${focusId}`)
        || (focusId === "employee-events-more" ? boundRoot?.querySelector("#employee-events-refresh") : null);
      next?.focus({ preventScroll: true });
    }
  }

  const state = createEmployeeEventsState({ ...options, onChange: changed });

  function markup(user) {
    mountedUser = user;
    const view = state.snapshot(user);
    if (view && (identity !== view.identity || (view.data && day !== view.data.date))) expanded.clear();
    identity = view?.identity || "";
    if (view?.data) day = view.data.date;
    return renderEmployeeEvents(view, user, expanded);
  }

  function onClick(event) {
    const button = event.target?.closest?.("[data-employee-events-action]");
    if (!button || !boundRoot?.contains(button) || !button.closest("[data-employee-events]")
      || button.disabled || button.getAttribute("aria-disabled") === "true") return;
    const action = button.dataset.employeeEventsAction;
    if (action === "refresh") void state.refresh();
    else if (action === "more") void state.loadMore();
    else if (action === "expand" && EMPLOYEE_EVENT_KINDS.includes(button.dataset.employeeEventsKind)) {
      const kind = button.dataset.employeeEventsKind;
      if (!state.snapshot(mountedUser)?.data) return;
      if (expanded.has(kind)) expanded.delete(kind);
      else expanded.add(kind);
      changed();
    }
  }

  function bind(root) {
    if (boundRoot === root) return;
    boundRoot?.removeEventListener("click", onClick);
    boundRoot = root;
    boundRoot?.addEventListener("click", onClick);
  }

  function clear() {
    state.clear();
    // Logout can wait for a network request. Remove names from the DOM immediately.
    boundRoot?.querySelector("[data-employee-events]")?.remove();
    expanded.clear();
    identity = day = "";
    mountedUser = null;
  }

  return {
    ensure: state.ensure, markup, bind, clear, suspend: clear, invalidate: state.invalidate,
    dispose() { clear(); bind(null); state.dispose(); }
  };
}
