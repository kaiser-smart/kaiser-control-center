export const CUSTOMER_DIRECTORY_ROUTE = "/zakaznici";
export const CUSTOMER_COMPANIES_ROUTE = `${CUSTOMER_DIRECTORY_ROUTE}/firmy`;
export const CUSTOMER_CONTACTS_ROUTE = `${CUSTOMER_DIRECTORY_ROUTE}/kontakty`;
export const CUSTOMER_DASHBOARD_ROUTE = `${CUSTOMER_DIRECTORY_ROUTE}/dashboard`;

// The customer directory stays directly available. Vistos now has its own live
// module/dashboard; only the former customer dashboard shares that overview.
export const CUSTOMER_DIRECTORY_LEGACY_ROUTES = Object.freeze({
  "/zakaznici/dashboard": "/vistos/dashboard"
});

export function resolveCustomerDirectoryPath(pathname) {
  const path = String(pathname || "");
  const candidate = path.endsWith("/") ? path.slice(0, -1) : path;
  return Object.hasOwn(CUSTOMER_DIRECTORY_LEGACY_ROUTES, candidate)
    ? CUSTOMER_DIRECTORY_LEGACY_ROUTES[candidate]
    : path;
}

// Return a same-origin replacement URL without parsing or rewriting search/hash.
// The caller replaces the current history entry; it must not add another visit.
export function getCustomerDirectoryLegacyUrl(location, basePath = "") {
  const pathname = String(location?.pathname || "");
  const base = String(basePath || "").replace(/\/+$/, "");
  if (base && pathname !== base && !pathname.startsWith(`${base}/`)) return null;

  const modulePath = base ? pathname.slice(base.length) || "/" : pathname;
  const canonicalPath = resolveCustomerDirectoryPath(modulePath);
  if (canonicalPath === modulePath) return null;

  return `${base}${canonicalPath}${location?.search || ""}${location?.hash || ""}`;
}
