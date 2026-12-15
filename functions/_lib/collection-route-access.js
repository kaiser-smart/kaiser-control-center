import { json } from "./auth.js";
import { normalizeRole } from "../../src/permissions.js";

export function isPersonalCollectionRouteRole(user) {
  return ["ridic", "pracovnik"].includes(normalizeRole(user?.role));
}

// Collection-routes:view includes a driver's own daily route. It does not
// authorize the company-wide source imports, customer sites or route inventory.
export function companyCollectionRouteReadResponse(user) {
  return isPersonalCollectionRouteRole(user)
    ? json({
        error: "Máte přístup pouze k vlastním přiděleným trasám.",
        code: "collection_route_company_scope_forbidden",
        apiStatus: "ready"
      }, 403)
    : null;
}
