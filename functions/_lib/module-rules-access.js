import { json } from "./auth.js";
import { normalizeRole } from "../../src/permissions.js";

export function moduleAdministrationReadResponse(user) {
  return ["ridic", "pracovnik"].includes(normalizeRole(user?.role))
    ? json({
        error: "Pravidla a provozní logy jsou dostupné pouze oprávněným firemním rolím.",
        code: "module_administration_scope_forbidden",
        apiStatus: "ready"
      }, 403)
    : null;
}
