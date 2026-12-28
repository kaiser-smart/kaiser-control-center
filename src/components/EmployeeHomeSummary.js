import { hasPermission, roleLabel } from "../permissions.js";
import { SmartIcon } from "./icons/SmartIcon.js";

const LIMIT = 200;
const REFRESH_MS = 60_000;

function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function scopeKey(user) {
  return JSON.stringify([user?.id, user?.role, user?.managerId, user?.department,
    user?.accessScopeVersion, user?.permissions, user?.modules, user?.allowedModules, user?.deniedModules]);
}

function dateOnly(value) {
  const date = String(value || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) ? date : "";
}

function displayDate(value) {
  const [year, month, day] = value.split("-");
  return `${Number(day)}. ${Number(month)}. ${year}`;
}

function countLabel(count, one, few, many) {
  return `${count} ${count === 1 ? one : count >= 2 && count <= 4 ? few : many}`;
}

export function createEmployeeHomeSummary({ request, onChange = () => {}, href = value => value, now = () => new Date() }) {
  let state = null;
  let epoch = 0;

  function clear() {
    epoch += 1;
    state = null;
  }

  function ensure(user) {
    if (!user?.id || !hasPermission(user, "absence", "view")) {
      clear();
      return Promise.resolve();
    }
    const key = scopeKey(user);
    if (state?.key === key && (state.loading || now().getTime() - state.attemptedAt < REFRESH_MS)) {
      return state.pending || Promise.resolve();
    }
    const ticket = ++epoch;
    state = { key, loading: true, attemptedAt: now().getTime(), own: null, documents: null, medical: null, medicalLoaded: false, approvals: null, errors: [] };
    const employeePath = `/api/employees/${encodeURIComponent(user.id)}`;
    const canApprove = hasPermission(user, "absence", "approve");
    const canViewEmployee = hasPermission(user, "employees", "view");
    const jobs = [
      ["own", "/api/absence-requests?mine=1&limit=200", "Moje žádosti"],
      ...(canViewEmployee ? [["documents", `${employeePath}/documents`, "Dokumenty"], ["medical", `${employeePath}/medical-exam`, "Lékařská prohlídka"]] : []),
      ...(canApprove ? [["approvals", "/api/absence-requests/pending?limit=200", "Žádosti ke schválení"]] : [])
    ];
    const pending = (async () => {
      const results = await Promise.allSettled(jobs.map(([, url]) => request(url)));
      if (epoch !== ticket || state?.key !== key) return;
      results.forEach((result, index) => {
        const [kind, , label] = jobs[index];
        if (result.status === "fulfilled") {
          const value = result.value;
          if (kind === "own" && Array.isArray(value.requests)) {
            state.own = value.requests.filter(item => item.employeeId === user.id);
          } else if (kind === "approvals" && Array.isArray(value.requests)) {
            state.approvals = value.requests.filter(item => item.canApprove === true && item.employeeId !== user.id);
          } else if (kind === "documents" && Array.isArray(value.documents)) {
            state.documents = value.documents;
          } else if (kind === "medical" && Object.hasOwn(value, "medicalExam")) {
            state.medical = value.medicalExam;
            state.medicalLoaded = true;
          } else {
            state.errors.push(label);
          }
        } else {
          state.errors.push(label);
        }
      });
      state.loading = false;
      state.pending = null;
      onChange();
    })();
    state.pending = pending;
    return pending;
  }

  function markup(user) {
    if (!hasPermission(user, "absence", "view") || !state || state.key !== scopeKey(user)) return "";
    const ownCount = state.own?.filter(item => ["pending_approval", "pending", "Čeká na schválení"].includes(item.status)).length;
    const today = now().toLocaleDateString("sv-SE", { timeZone: "Europe/Prague" });
    const horizon = new Date(`${today}T12:00:00Z`);
    horizon.setUTCDate(horizon.getUTCDate() + 30);
    const latest = horizon.toISOString().slice(0, 10);
    const deadlines = [
      ...(state.documents || []).map(document => ({
        date: dateOnly(document.expiresAt), title: document.name || document.type || "Dokument", type: document.type || "Dokument"
      })),
      ...(dateOnly(state.medical?.nextExamDate) ? [{ date: dateOnly(state.medical.nextExamDate), title: "Lékařská prohlídka", type: "Prohlídka" }] : [])
    ].filter(item => item.date && item.date <= latest).sort((a, b) => a.date.localeCompare(b.date));
    const cardUrl = href(`/zamestnanci/${encodeURIComponent(user.id)}`);
    const loading = state.loading ? "Načítám…" : "Nedostupné";
    const deadlineStatus = state.loading ? loading : state.documents === null ? "Dokumenty nedostupné"
      : !state.medicalLoaded ? "Část termínů nedostupná" : `${countLabel(deadlines.length, "termín", "termíny", "termínů")} do 30 dnů nebo po platnosti`;
    const card = (name, url, icon, title, status, hint) => `<a href="${escapeHtml(url)}" data-link data-employee-home-${name}>
      <span class="employee-home-summary__icon">${SmartIcon(icon)}</span>
      <span class="employee-home-summary__content"><strong>${escapeHtml(title)}</strong>
        <span class="employee-home-summary__status">${escapeHtml(status)}</span>
        <small class="employee-home-summary__hint">${escapeHtml(hint)}</small>
      </span><span class="employee-home-summary__arrow">${SmartIcon("chevron-right")}</span>
    </a>`;
    return `<section class="employee-home-summary" aria-labelledby="employee-home-title" aria-busy="${state.loading}" data-employee-home-summary>
      <div class="employee-home-summary__heading"><h2 id="employee-home-title">Můj přehled</h2><span>${escapeHtml(roleLabel(user.role))}</span></div>
      <div class="employee-home-summary__grid">
        ${card("own", href("/dovolena-nemoc/moje-zadosti"), "calendar", "Moje žádosti",
          ownCount === undefined ? loading : `${ownCount} čeká na schválení`,
          state.own?.length >= LIMIT ? `Z posledních ${LIMIT} žádostí` : "Moje nepřítomnosti")}
        ${hasPermission(user, "absence", "approve") ? card("approvals", href("/dovolena-nemoc/ke-schvaleni"), "access-approve", "Čeká na mé schválení",
          state.approvals === null ? loading : state.approvals.length >= LIMIT ? `${state.approvals.length}+ žádostí`
            : countLabel(state.approvals.length, "žádost", "žádosti", "žádostí"),
          "Pouze žádosti, které mohu schválit") : ""}
        ${hasPermission(user, "employees", "view") ? card("deadlines", cardUrl, "time", "Moje termíny", deadlineStatus,
          !state.loading && !state.medicalLoaded ? "Lékařskou prohlídku se nepodařilo načíst" : "Platnost dokumentů a prohlídky") : ""}
      </div>
      ${deadlines.length ? `<ul class="employee-home-deadlines">${deadlines.slice(0, 3).map(item => `<li><a href="${escapeHtml(cardUrl)}" data-link><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(displayDate(item.date))}${item.date < today ? " · po platnosti" : ""}</span></a></li>`).join("")}</ul>` : ""}
      ${state.errors.length ? `<p class="permissions-note" role="status">Nepodařilo se načíst: ${escapeHtml(state.errors.join(", "))}.</p>` : ""}
    </section>`;
  }

  return { ensure, markup, clear };
}
