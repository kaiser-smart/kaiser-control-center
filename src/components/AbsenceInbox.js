import { hasPermission, normalizeRole } from "../permissions.js";
import { absenceStatusLabel, canApproveAbsence, canSeeAllAbsences } from "../data/absence.js";

export const INBOX_LIMIT = 200;

function samePerson(left, right) {
  return Boolean(left && right && String(left).trim().toLowerCase() === String(right).trim().toLowerCase());
}

export function personalRequest(item, user) {
  return samePerson(item.employeeId, user?.id);
}

export function awaitingDecision(item) {
  return absenceStatusLabel(item.status || item.statusLabel) === "Čeká na schválení";
}

export function assignedToMe(item, user) {
  return samePerson(item.managerId, user?.id) && canApproveAbsence(item, user);
}

export function canBrowseTeam(user) {
  return hasPermission(user, "absence", "view") &&
    (canSeeAllAbsences(user) || ["garazmistr", "dispecer"].includes(normalizeRole(user?.role)));
}

export function decisionText(item, user) {
  if (!awaitingDecision(item)) return "";
  if (assignedToMe(item, user)) return "Čeká na vaše rozhodnutí";
  const manager = String(item.managerName || "").trim();
  const who = manager ? "Schvaluje " + manager : "Schvalovatel není určen";
  if (personalRequest(item, user)) return who;
  return canApproveAbsence(item, user) ? who + " · Můžete také rozhodnout" : who;
}

// Never derive either inbox from a filtered month or a company-wide page.
// A failed or truncated response must not be presented as an empty queue.
export function createAbsenceInbox({ request, onChange, now = Date.now }) {
  let snapshot;

  function clear() {
    snapshot = undefined;
  }

  async function load(current, name, url, accept) {
    try {
      const result = await request(url);
      if (current !== snapshot) return;
      if (!Array.isArray(result?.requests) || (result.apiStatus && result.apiStatus !== "ready")) {
        throw new Error("Missing absence data");
      }
      current[name] = {
        status: "ready", rows: result.requests.filter(accept),
        limited: result.requests.length >= INBOX_LIMIT
      };
    } catch {
      if (current !== snapshot) return;
      current[name] = { status: "error", rows: [] };
    }
    onChange();
  }

  function ensure(user) {
    if (!user?.id || !hasPermission(user, "absence", "view")) {
      clear();
      return null;
    }
    const approve = hasPermission(user, "absence", "approve");
    const key = JSON.stringify([user.id, user.role, user.accessScopeVersion, user.managerId, approve, user.permissions]);
    if (snapshot?.key === key && (snapshot.own.status === "loading" ||
      snapshot.approvals?.status === "loading" || now() - snapshot.started < 60000)) return snapshot;
    const current = {
      key, started: now(), own: { status: "loading", rows: [] },
      approvals: approve ? { status: "loading", rows: [] } : null
    };
    snapshot = current;
    void load(current, "own", "/api/absence-requests?mine=1&limit=" + INBOX_LIMIT, item => personalRequest(item, user));
    if (approve) {
      void load(current, "approvals", "/api/absence-requests/pending?limit=" + INBOX_LIMIT,
        item => !personalRequest(item, user) && item.accessScope !== "self" && canApproveAbsence(item, user));
    }
    return current;
  }

  return { ensure, clear };
}
