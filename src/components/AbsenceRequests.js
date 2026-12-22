import { SmartIcon } from "./icons/SmartIcon.js";
import { toIsoDate } from "../data/absence.js";
import { INBOX_LIMIT, assignedToMe, awaitingDecision, decisionText } from "./AbsenceInbox.js";

const fullDate = new Intl.DateTimeFormat("cs-CZ", { day: "numeric", month: "long", year: "numeric" });
const timestamp = new Intl.DateTimeFormat("cs-CZ", {
  day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Prague"
});
const weekdays = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"];
const atNoon = value => new Date(`${value}T12:00:00`);

export function dateRange(from, to = from) {
  const start = atNoon(from);
  const end = atNoon(to || from);
  if (!Number.isFinite(+start) || !Number.isFinite(+end)) return "";
  if (+start === +end) return fullDate.format(start);
  // Czech formatRange may abbreviate a shared month to a number.
  if (start.getFullYear() !== end.getFullYear()) return `${fullDate.format(start)} – ${fullDate.format(end)}`;
  if (start.getMonth() === end.getMonth()) return `${start.getDate()}.–${fullDate.format(end)}`;
  const first = fullDate.formatToParts(start).filter(part => part.type !== "year").map(part => part.value).join("").trim();
  return `${first} – ${fullDate.format(end)}`;
}

// Advance calendar days, not 24-hour periods. A week can span a DST transition.
export function requestWeek(item, offset = 0) {
  const start = atNoon(item.dateFrom);
  if (!Number.isFinite(+start)) return [];
  start.setDate(start.getDate() - (start.getDay() + 6) % 7 + 7 * offset);
  return weekdays.map((label, index) => {
    const day = new Date(start);
    day.setDate(day.getDate() + index);
    const iso = toIsoDate(day);
    return {
      label, iso, number: day.getDate(), weekend: index > 4,
      selected: item.dateFrom <= iso && iso <= (item.dateTo || item.dateFrom)
    };
  });
}

function when(value) {
  return value && Number.isFinite(Date.parse(value)) ? timestamp.format(new Date(value)) : "";
}

const requestCount = n => `${n} ${n === 1 ? "žádost" : n > 1 && n < 5 ? "žádosti" : "žádostí"}`;
const tabIcons = { dashboard: "calendar", calendar: "absence", my: "jobs", approval: "check", reports: "reports" };

// The shared catalog supplies controls. These small drawings identify the brand,
// a personal request, vacation and the empty approval queue in this view.
const drawings = {
  brand: '<path stroke-width="1.8" d="M12 19C5 19 1.5 14 1.5 6 8 6 12 10 12 16v3Zm0 0c7 0 10.5-5 10.5-13C16 6 12 10 12 16"/>',
  person: '<circle cx="12" cy="7" r="4.25"/><path d="M3 20c0-4 4-6.5 9-6.5s9 2.5 9 6.5c-5 2-13 2-18 0Z"/>',
  bed: '<path d="M2 5v15m0-4h20v4m0-4v-3a4 4 0 0 0-4-4h-5a3 3 0 0 0-3 3v4"/><circle cx="6" cy="10" r="2.25"/>',
  palm: '<path d="M3 22c3-7 14-7 18 0ZM10 17Q9 11 11.5 7M11.5 7Q5 4 2 11q5-4 9.5-4Zm0 0Q15 1 21 5q-5-.2-9.5 2Zm0 0Q8-1 3 4q6 0 8.5 3Zm0 0q1-6 6-5M11.5 7q8-1 9.5 7-5-6-9.5-7Zm0 0q-6 0-6 7 3-5 6-7Z"/>',
  detail: '<path d="M11 21H4V3h12v6M7 7h6M7 10h3"/><circle cx="15" cy="15" r="4.5"/><path d="m18.5 18.5 3 3"/>',
  done: '<path d="M12 20H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6M7 7h8m-8 4h5"/><circle cx="17.5" cy="17.5" r="5.5"/><path d="m15 17 2 2 3-3"/>'
};
function drawing(name) {
  return `<svg class="leave-art leave-art--${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${drawings[name]}</svg>`;
}

export function createAbsenceRequestsView({
  escapeHtml: esc, durationLabel, timeLabel, detailHref, queueNotice, route
}) {
  function header(user, userBar, home, tabs, inbox) {
    return `<header class="ui-system-v2__toolbar leave-header">
      <a class="leave-brand" href="${esc(home)}" data-link aria-label="Smart odpady – zpět na moduly">${drawing("brand")}Smart odpady</a>
      <h1>${SmartIcon("absence")}Dovolená / Nemoc</h1>
      <button class="leave-bell" type="button" aria-label="Upozornění na žádosti" popovertarget="leave-alerts">${SmartIcon("notification")}</button>
      <div id="leave-alerts" popover class="leave-popover">
        <strong>Čekající žádosti</strong>
        ${quickLinks(inbox, user, false)}
        <button type="button" data-absence-refresh>${SmartIcon("refresh")} Obnovit</button>
      </div>
      <button class="leave-profile" type="button" popovertarget="leave-account">
        ${drawing("person")}<span>${esc(user.name || user.email || "Můj účet")}</span>${SmartIcon("chevron-down")}
      </button>
      <div id="leave-account" popover class="leave-popover">
        <a href="${esc(home)}" data-link>${SmartIcon("modules")} Všechny moduly</a>
        ${userBar}
      </div>
    </header>
    <nav class="absence-tabs" aria-label="Menu modulu Dovolená / Nemoc">
      ${tabs.map(tab => `<a class="absence-tab${tab.id === "my" ? " absence-tab--active" : ""}"
        href="${esc(route(tab.id))}" ${tab.id === "my" ? 'aria-current="page"' : ""} data-link>
        ${SmartIcon(tabIcons[tab.id])}${esc(tab.label)}</a>`).join("")}
    </nav>`;
  }

  function progress(item, user) {
    const submitted = when(item.submittedAt || item.createdAt);
    const step = (state, title, caption) => `<li class="leave-step leave-step--${state}"${state === "current" ? ' aria-current="step"' : ""}>
      <span class="leave-marker" aria-hidden="true"></span>
      <strong>${esc(title)}</strong>
      ${caption ? `<span class="leave-caption${state === "current" ? " absence-decision" : ""}">${esc(caption)}</span>` : ""}
    </li>`;
    if (awaitingDecision(item)) {
      return `<ol class="leave-progress" aria-label="Stav žádosti">
        ${step("done", "Odesláno", submitted)}
        ${step("current", "Čeká na schválení", decisionText(item, user))}
        ${step("next", "Rozhodnutí", "Zatím nerozhodnuto")}
      </ol>`;
    }
    const approved = item.status === "Schváleno";
    const rejected = item.status === "Zamítnuto";
    const date = when(approved ? item.approvedAt : rejected ? item.rejectedAt : item.updatedAt);
    if (!approved && !rejected) {
      return `<p class="leave-outcome">${esc(item.status)}${date ? " · " + esc(date) : ""}</p>`;
    }
    return `<ol class="leave-progress leave-progress--closed" aria-label="Stav žádosti">
      ${step("done", "Odesláno", submitted)}
      ${step(rejected ? "refused" : "done", item.status, [item.approverName, date].filter(Boolean).join(" · "))}
    </ol>`;
  }

  function calendar(item, offset) {
    const days = requestWeek(item, offset);
    if (!days.length) return "";
    const inactive = ["Zamítnuto", "Zrušeno"].includes(item.status);
    return `<section class="leave-week" aria-label="Týdenní kalendář">
      <div class="leave-week-head">
        <h3>${SmartIcon("calendar")} Týdenní kalendář</h3>
        <span aria-live="polite">${esc(dateRange(days[0].iso, days[6].iso))}</span>
        <button type="button" aria-label="Předchozí týden" data-week-step="-1">${SmartIcon("chevron-left")}</button>
        <button type="button" aria-label="Následující týden" data-week-step="1">${SmartIcon("chevron-right")}</button>
      </div>
      <ol class="leave-days">
        ${days.map(day => `<li class="${day.weekend ? "is-weekend" : ""}${day.selected ? (inactive ? " is-inactive" : " is-selected") : ""}">
          <time datetime="${esc(day.iso)}">${day.label}<b>${day.number}</b></time>
          ${day.selected ? `<small>${drawing("bed")}${esc(inactive ? item.status : item.type)}</small>` : ""}
        </li>`).join("")}
      </ol>
      ${offset ? '<button class="leave-week-reset" type="button" data-week-step="0">Zpět na termín žádosti</button>' : ""}
    </section>`;
  }

  function card(item, user, index, open, weeks) {
    const vacation = item.type === "Dovolená";
    const term = dateRange(item.dateFrom, item.dateTo);
    const past = awaitingDecision(item) && (item.dateTo || item.dateFrom) < toIsoDate(new Date());
    const title = vacation ? "Moje dovolená" : item.type === "Nemoc" ? "Moje nemoc" : item.type;
    const period = [term, timeLabel(item)].filter(Boolean).join(" · ");
    return `<article class="leave-request" data-request-id="${esc(item.id)}">
      <button type="button" class="leave-toggle" data-request-toggle aria-expanded="${open}" aria-controls="leave-body-${index}">
        ${vacation ? drawing("palm") : SmartIcon("health")}
        <span><span class="leave-type">${esc(title)}</span>
          <strong>${esc(period)} <span class="leave-duration">(${esc(durationLabel(item))})</span></strong></span>
        ${!open ? `<span class="leave-status">${esc(item.status)}</span>` : ""}
        ${SmartIcon("chevron-down")}
      </button>
      <div id="leave-body-${index}"${open ? "" : " hidden"}>
        ${open ? `<div class="leave-meta">
          <span>${drawing("person")}${esc(item.employeeName || user.name)}</span>
          <span>${SmartIcon("calendar")}${esc(item.type)}</span>
          <span class="leave-status">${esc(item.status)}</span>
          ${past ? "<small>Termín už proběhl</small>" : ""}
        </div>
        ${progress(item, user)}
        ${calendar(item, weeks)}` : ""}
      </div>
    </article>`;
  }

  function approvals(queue, user) {
    if (!queue) return "";
    const assigned = queue.rows.filter(item => assignedToMe(item, user));
    const extra = queue.rows.length - assigned.length;
    const clear = !assigned.length && !extra && !queue.limited;
    return `<section class="leave-panel leave-approvals" aria-labelledby="leave-approval-title">
      <div class="leave-heading">${SmartIcon("check")}
        <div><h2 id="leave-approval-title">Moje schvalování</h2><p>Žádosti, které čekají na vaše schválení.</p></div>
      </div>
      ${queueNotice(queue) || `<a data-absence-queue="assigned" class="leave-assigned" href="${esc(route("approval"))}" data-link>
        <span class="leave-emblem${assigned.length ? " has-count" : ""}" data-count="${assigned.length}">
          ${assigned.length || drawing("done")}
        </span>
        <strong>${assigned.length ? "Žádosti, které mám schválit" : clear ? "Nemáte co schvalovat." : "Žádná z načtených žádostí vám není přidělena."}</strong>
        ${clear ? '<span class="leave-clear">Všechny žádosti k vašemu schválení jsou vyřízené.</span>' : ""}
        ${extra ? `<span>O dalších žádostech můžete také rozhodnout (${extra}).</span>` : ""}
        ${queue.limited ? `<small>Z prvních ${INBOX_LIMIT} žádostí</small>` : ""}
        ${!clear ? '<span class="leave-open">Otevřít schvalování</span>' : ""}
      </a>`}
    </section>`;
  }

  function quickLinks({ own, approvals }, user, track = true) {
    const link = (queue, count, title, href, icon, mine) => {
      const ready = queue.status === "ready";
      const value = ready ? (mine ? `${count} ${count > 1 && count < 5 ? "čekají" : "čeká"}` : requestCount(count))
        : queue.status === "loading" ? "Načítám…" : "Nedostupné";
      return `<a class="leave-stat" data-link href="${esc(href)}" ${track && mine ? 'data-absence-queue="own" title="Moje žádosti čekající na schválení"' : ""}>
        ${icon}<strong>${title}</strong>
        <span ${track && ready ? `data-count="${count}"` : ""}>${value}
          ${ready && queue.limited ? `<small>Z ${INBOX_LIMIT} načtených</small>` : ""}</span>
        ${SmartIcon("chevron-right")}
      </a>`;
    };
    return `<div class="leave-links">
      ${link(own, own.rows.filter(awaitingDecision).length, "Moje žádosti", route("my") + "?stav=ceka", drawing("bed"), true)}
      ${approvals ? link(approvals, approvals.rows.filter(item => assignedToMe(item, user)).length,
        "K rozhodnutí", route("approval"), SmartIcon("check"), false) : ""}
    </div>`;
  }

  function personal({ user, inbox, requests, filters, state, canCreate, waiting, period }) {
    const { own } = inbox;
    const active = requests.find(item => item.id === state?.id) || requests[0];
    const isOpen = own.status === "ready" && active && !(state?.id === active.id && state.collapsed);
    const noMatches = waiting ? "Žádná vaše žádost nečeká na schválení." : "Pro zvolené období a filtry tu nejsou žádné žádosti.";
    return `<div class="leave-workspace">
      <section class="leave-panel leave-main" aria-labelledby="absence-list-title" data-absence-list="${waiting ? "waiting" : "own"}">
        <div class="leave-heading">
          ${drawing("bed")}
          <div><h2 id="absence-list-title">Moje žádosti</h2>
            <p>${waiting ? "Čekající na schválení za všechna období" : "Vaše dovolené a nemoci – přehled, stav a detaily žádostí."}</p>
          </div>
          <div class="leave-actions">
            ${canCreate ? `<button type="button" class="leave-primary" data-absence-tab="new" data-absence-new-type="Dovolená">${SmartIcon("plus")} Nová dovolená</button>
              <button type="button" data-absence-tab="new" data-absence-new-type="Nemoc">${SmartIcon("health")} Přidat nemoc</button>` : ""}
            ${isOpen ? `<a data-link data-absence-open href="${detailHref(active.id)}">${drawing("detail")} Detail žádosti</a>` : ""}
          </div>
        </div>
        ${own.limited ? `<p role="status">Zobrazeny výsledky z posledních ${INBOX_LIMIT} žádostí.</p>` : ""}
        ${queueNotice(own) || (requests.length
          ? requests.map((item, index) => card(item, user, index, isOpen && item === active, state?.id === item.id ? state.weeks : 0)).join("")
          : `<p class="absence-empty">${own.limited ? "Mezi načtenými žádostmi není žádná shoda." : noMatches}</p>`)}
        ${waiting ? `<a class="leave-return" data-link href="${esc(route("my"))}">${SmartIcon("chevron-left")} Moje žádosti za měsíc</a>`
          : `<details class="leave-filters" ${!requests.length && own.status === "ready" ? "open" : ""}>
            <summary>Filtry a historie · ${esc(period)}</summary>${filters}
          </details>`}
      </section>
      <aside class="leave-side" aria-label="Přehled žádostí">
        ${approvals(inbox.approvals, user)}
        <section class="leave-panel leave-overview">
          <h2>${SmartIcon("reports")} Rychlý přehled</h2>
          ${quickLinks(inbox, user)}
          <div class="leave-foot">Všechna období<button type="button" data-absence-refresh>${SmartIcon("refresh")} Obnovit</button></div>
        </section>
      </aside>
    </div>`;
  }

  return { header, personal };
}
