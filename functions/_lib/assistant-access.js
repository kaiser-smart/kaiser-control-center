import { currentUser, json } from "./auth.js";
import { UserStoreError } from "./users-store.js";
import { EmployeeStoreError, getEmployeeCard } from "./employees-store.js";
import { getFeedbackCase } from "./feedback-case-store.js";
import { SelfRepairStoreError } from "./self-repair-store.js";
import { hasPermission, normalizeRole } from "../../src/permissions.js";

const ABSENCE_ASSISTANT_ROUTES = new Map([
  ["/dovolena-nemoc", "view"],
  ["/dovolena-nemoc/dashboard", "view"],
  ["/dovolena-nemoc/moje-zadosti", "view"],
  ["/dovolena-nemoc/nova-zadost", "create"],
  ["/dovolena-nemoc/rychle-zadani", "create"],
  ["/dovolena-nemoc/ke-schvaleni", "approve"]
]);

export function canUseAssistant(user) {
  return hasPermission(user, "dashboard", "view") ||
    (["ridic", "pracovnik"].includes(normalizeRole(user?.role)) && (
      hasPermission(user, "absence", "view") || hasPermission(user, "feedback", "view") || hasPermission(user, "feedback", "create")
    ));
}

function assistantRoutePath(route) {
  return String(route ?? "").split(/[?#]/)[0].replace(/\/$/, "") || "/";
}

export function canUseAssistantRoute(user, route = "") {
  const path = assistantRoutePath(route);
  if (path === "/datove-schranky-plus") return hasPermission(user, "data-box-plus", "view");
  const absenceAction = ABSENCE_ASSISTANT_ROUTES.get(path);
  if (absenceAction) return hasPermission(user, "absence", "view") && hasPermission(user, "absence", absenceAction);
  if (path === "/opravit") return hasPermission(user, "feedback", "create");
  if (path === "/pripominky") return hasPermission(user, "feedback", "view");
  if (!(["ridic", "pracovnik"].includes(normalizeRole(user?.role)))) return true;
  if (["/", "/zamestnanci"].includes(path)) return hasPermission(user, "absence", "view");
  const ownEmployeeId = String(user?.id || "").trim();
  if (ownEmployeeId && path === `/zamestnanci/${encodeURIComponent(ownEmployeeId)}`) return hasPermission(user, "absence", "view");
  if (path === "/trasy-svozu") return hasPermission(user, "collection-routes", "view");
  if (path === "/hlaseni-ridicu") return hasPermission(user, "driver-reports", "view");
  return false;
}

export async function canUseAssistantRouteForRequest(env, user, route = "") {
  if (canUseAssistantRoute(user, route)) return true;
  if (!["ridic", "pracovnik"].includes(normalizeRole(user?.role))) return false;
  const path = assistantRoutePath(route);
  const feedbackMatch = /^\/pripominky\/([^/]+)$/.exec(path);
  if (feedbackMatch) {
    if (!hasPermission(user, "feedback", "view")) return false;
    let caseId;
    try { caseId = decodeURIComponent(feedbackMatch[1]); }
    catch { return false; }
    if (!caseId || path !== `/pripominky/${encodeURIComponent(caseId)}`) return false;
    try {
      // Reuse the detail endpoint's current ownership and public projection.
      const detail = await getFeedbackCase(env, user, caseId);
      return detail.case?.id === caseId && detail.case.isOwn === true;
    } catch (error) {
      if (error instanceof SelfRepairStoreError && [403, 404].includes(error.status)) return false;
      throw error;
    }
  }
  if (!hasPermission(user, "absence", "view")) return false;
  const match = /^\/zamestnanci\/([^/]+)$/.exec(path);
  if (!match) return false;
  let employeeId;
  try { employeeId = decodeURIComponent(match[1]); }
  catch { return false; }
  if (!employeeId || path !== `/zamestnanci/${encodeURIComponent(employeeId)}`) return false;
  try {
    // The session has already resolved this actor against the live directory.
    // Resolve only the requested card; the client cannot supply an owner ID.
    const employee = await getEmployeeCard(env, [user], user, employeeId);
    return employee.id === employeeId && employee.userId === user.id
      && employee.hasLogin === true && employee.isHrOnly !== true;
  } catch (error) {
    if (error instanceof EmployeeStoreError && [403, 404].includes(error.status)) return false;
    throw error;
  }
}

export async function requireAssistantPermission(env, request) {
  let user;
  try { user = await currentUser(env, request); }
  catch (error) {
    if (!(error instanceof UserStoreError)) throw error;
    return { user: null, response: json({ error: "Ověření přístupu není dostupné." }, 503) };
  }
  if (!user) return { user: null, response: json({ error: "Nepřihlášeno." }, 401) };
  return { user, response: canUseAssistant(user) ? null : json({ error: "Nemáš oprávnění používat asistenta." }, 403) };
}
