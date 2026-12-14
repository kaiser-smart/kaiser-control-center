export const VISTOS_MODULE_ROUTE = "/vistos";
export const VISTOS_DASHBOARD_ROUTE = "/vistos/dashboard";
export const VISTOS_MODULE_ROUTES = Object.freeze([VISTOS_MODULE_ROUTE, VISTOS_DASHBOARD_ROUTE]);

export function vistosModuleQuery(search = "") {
  const params = new URLSearchParams(search);
  const integer = (key, fallback, max) => {
    const value = params.get(key);
    return value === null ? fallback : /^\d+$/.test(value) && Number.isSafeInteger(Number(value))
      && Number(value) >= 1 && Number(value) <= max ? Number(value) : null;
  };
  const entity = params.get("entity") || "";
  const page = integer("page", 1, 100000);
  const pageSize = integer("pageSize", 25, 50);
  const id = params.get("id") || "";
  const mode = params.get("mode") || "";
  const duplicate = [...params.keys()].some((key) => params.getAll(key).length > 1);
  const valid = !duplicate && (!entity || /^[A-Za-z][A-Za-z0-9]{0,80}$/.test(entity))
    && page !== null && [8, 25, 50].includes(pageSize)
    && (!params.has("id") || /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))
    && (!id || page === 1) && ["", "archive", "live", "existing"].includes(mode);
  return { entity, page, pageSize, id, mode, valid };
}

export function vistosModuleRoute({ entity = "", page = 1, pageSize = 25, id = "", mode = "" } = {}) {
  if (!entity) return VISTOS_DASHBOARD_ROUTE;
  const params = new URLSearchParams({ entity });
  if (page > 1) params.set("page", String(page));
  if (pageSize !== 25) params.set("pageSize", String(pageSize));
  if (id) params.set("id", id);
  if (mode) params.set("mode", mode);
  return `${VISTOS_MODULE_ROUTE}?${params}`;
}
