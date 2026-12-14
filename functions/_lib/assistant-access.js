import { currentUser, json } from "./auth.js";
import { UserStoreError } from "./users-store.js";
import { hasPermission, normalizeRole } from "../../src/permissions.js";

export function canUseAssistant(user) {
  return hasPermission(user, "dashboard", "view") ||
    (["ridic", "pracovnik"].includes(normalizeRole(user?.role)) && hasPermission(user, "absence", "view"));
}

export function canUseAssistantRoute(user, route = "") {
  const path = String(route).split("?")[0].replace(/\/$/, "") || "/";
  if (path === "/datove-schranky-plus") return hasPermission(user, "data-box-plus", "view");
  if (!(["ridic", "pracovnik"].includes(normalizeRole(user?.role)))) return true;
  if (["/", "/zamestnanci", "/dovolena-nemoc"].includes(path) || path.startsWith("/zamestnanci/")) return hasPermission(user, "absence", "view");
  if (path === "/trasy-svozu") return hasPermission(user, "collection-routes", "view");
  if (path === "/hlaseni-ridicu") return hasPermission(user, "driver-reports", "view");
  return false;
}

export async function requireAssistantPermission(env, request) {
  let user;
  try { user = await currentUser(env, request); }
  catch (error) {
    if (!(error instanceof UserStoreError)) throw error;
    return { user: null, response: json({ error: "Ověření přístupu není dostupné." }, 503) };
  }
  if (!user) return { user: null, response: json({ error: "Nepřihlášeno." }, 401) };
  return { user, response: canUseAssistant(user) ? null : json({ error: "Nemáte oprávnění používat asistenta." }, 403) };
}
