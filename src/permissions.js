export const ACTIONS = ["view", "create", "edit", "delete", "approve", "export", "manage", "parts-search", "view_finance", "view_personal", "vistos_write"];
export const PERMISSION_MODULES = [
  "ccs-fuel",
  "dashboard",
  "jobs",
  "integrations",
  "fleet",
  "vehicle-tracking",
  "data-box-plus",
  "driver-reports",
  "service-maintenance",
  "tyres",
  "collection-routes",
  "sampling-routes",
  "vistos",
  "costs",
  "receivables",
  "reports",
  "rcs-sms-autopilot",
  "users",
  "settings",
  "self-repair",
  "absence",
  "feedback"
];

export const TEST_MODE_FULL_ACCESS = false;
export const FULL_ACCESS_ROLES = ["admin"];
export const TEST_MODE_FULL_ACCESS_ROLES = ["admin"];
export const SUPERVISOR_ROLES = ["admin", "management", "kancelar", "garazmistr", "dispecer"];

export const ROLE_LABELS = {
  admin: "Admin",
  management: "Vedení",
  kancelar: "Kancelář",
  garazmistr: "Garážmistr",
  dispecer: "Dispečer",
  ridic: "Řidič",
  pracovnik: "Pracovník",
  readonly: "Pouze čtení"
};

export const ROLE_DESCRIPTIONS = {
  admin: "Plný přístup ke všem modulům, nastavení, uživatelům a integracím.",
  management: "Firemní provoz a personální přehled, bez správy přístupů.",
  kancelar: "Administrativa, zákazníci, reporty a personální agenda, bez správy přístupů.",
  garazmistr: "Vozidla, servis, pneumatiky, hlášení závad a týmové schvalování.",
  dispecer: "Trasy, svozy, řidiči a provozní přehled.",
  ridic: "Řidičský displej s vlastní trasou, servisními hlášeními a hlášením problémů aplikace.",
  pracovnik: "Vlastní zaměstnanecká karta, dokumenty, nepřítomnosti a hlášení problémů aplikace.",
  readonly: "Čtení provozních modulů; v personální agendě pouze vlastní údaje."
};

const ROLE_ALIASES = {
  garage_master: "garazmistr",
  garaz_master: "garazmistr",
  driver: "ridic",
  office: "kancelar",
  dispatcher: "dispecer",
  worker: "pracovnik",
  delnik: "pracovnik",
  "dělník": "pracovnik",
  "pracovník": "pracovnik",
  read_only: "readonly"
};

const MODULE_ALIASES = {
  "tankovani-ccs": "ccs-fuel",
  zakazky: "jobs",
  "vozovy-park": "fleet",
  "sledovani-vozidel": "vehicle-tracking",
  "datova-schranka": "data-box-plus",
  "datove-schranky-plus": "data-box-plus",
  "hlaseni-ridicu": "driver-reports",
  "servis-udrzba": "service-maintenance",
  pneumatiky: "tyres",
  "trasy-svozu": "collection-routes",
  "trasy-vzorku": "sampling-routes",
  zakaznici: "vistos",
  naklady: "costs",
  pohledavky: "receivables",
  receivables: "receivables",
  reporty: "reports",
  "rcs-sms-konverzace": "rcs-sms-autopilot",
  "rcs-sms-autopilot": "rcs-sms-autopilot",
  uzivatele: "users",
  nastaveni: "settings",
  samoopravy: "self-repair",
  "dovolena-nemoc": "absence",
  // Employee navigation keeps the existing HR/API permission scope.
  employees: "absence",
  zamestnanci: "absence",
  pripominky: "feedback"
};

function actions(moduleId, actionList) {
  return actionList.map((action) => `${moduleId}:${action}`);
}

export const ROLE_PERMISSIONS = {
  admin: ["*:*"],
  management: [
    ...actions("dashboard", ["view"]),
    ...actions("jobs", ["view"]),
    ...["ccs-fuel", "fleet", "vehicle-tracking", "data-box", "data-box-plus", "driver-reports", "service-maintenance", "tyres", "collection-routes", "sampling-routes", "vistos", "costs", "receivables", "reports", "rcs-sms-autopilot", "feedback"].flatMap(moduleId => actions(moduleId, ["view", "create", "edit", "delete", "approve", "export", "manage", "parts-search"])),
    ...actions("absence", ["view", "create", "edit", "approve", "export"]),
    ...actions("users", ["view"]),
    ...actions("settings", ["view"])
  ],
  kancelar: [
    ...actions("dashboard", ["view"]),
    ...actions("fleet", ["view", "edit", "export"]),
    ...actions("vehicle-tracking", ["view", "export"]),
    ...actions("vistos", ["view", "edit", "export"]),
    ...actions("costs", ["view", "edit", "export"]),
    ...actions("receivables", ["view", "export", "manage"]),
    ...actions("reports", ["view", "export"]),
    ...actions("rcs-sms-autopilot", ["view", "manage", "export"]),
    ...actions("users", ["view"]),
    ...actions("settings", ["view"]),
    ...actions("absence", ["view", "create", "edit", "approve", "export"]),
    ...actions("feedback", ["view", "create", "edit", "export"])
  ],
  garazmistr: [
    ...actions("dashboard", ["view"]),
    ...actions("fleet", ["view", "edit"]),
    ...actions("vehicle-tracking", ["view"]),
    ...actions("driver-reports", ["view", "edit", "manage", "parts-search"]),
    ...actions("service-maintenance", ["view", "create", "edit", "manage"]),
    ...actions("tyres", ["view", "edit", "export"]),
    ...actions("costs", ["view", "export"]),
    ...actions("receivables", ["view"]),
    ...actions("reports", ["view", "export"]),
    ...actions("rcs-sms-autopilot", ["view"]),
    ...actions("absence", ["view", "create", "approve"]),
    ...actions("feedback", ["view", "create"])
  ],
  dispecer: [
    ...actions("dashboard", ["view"]),
    ...actions("fleet", ["view"]),
    ...actions("vehicle-tracking", ["view"]),
    ...actions("driver-reports", ["view", "parts-search"]),
    ...actions("collection-routes", ["view", "edit", "manage"]),
    ...actions("sampling-routes", ["view", "edit", "manage"]),
    ...actions("costs", ["view"]),
    ...actions("receivables", ["view"]),
    ...actions("reports", ["view"]),
    ...actions("rcs-sms-autopilot", ["view", "manage"]),
    ...actions("absence", ["view", "create", "approve"]),
    ...actions("feedback", ["view", "create"])
  ],
  ridic: [
    ...actions("driver-reports", ["view", "create"]),
    ...actions("collection-routes", ["view"]),
    ...actions("absence", ["view", "create"]),
    ...actions("feedback", ["view", "create"])
  ],
  pracovnik: [
    ...actions("absence", ["view", "create"]),
    ...actions("feedback", ["view", "create"])
  ],
  readonly: [
    ...actions("dashboard", ["view"]),
    ...actions("fleet", ["view"]),
    ...actions("vehicle-tracking", ["view"]),
    ...actions("driver-reports", ["view"]),
    ...actions("service-maintenance", ["view"]),
    ...actions("tyres", ["view"]),
    ...actions("collection-routes", ["view"]),
    ...actions("sampling-routes", ["view"]),
    ...actions("vistos", ["view"]),
    ...actions("costs", ["view"]),
    ...actions("receivables", ["view"]),
    ...actions("reports", ["view"]),
    ...actions("absence", ["view"]),
    ...actions("feedback", ["view"])
  ]
};

export const ROLE_DEFINITIONS = Object.keys(ROLE_LABELS).map((role) => ({
  id: role,
  name: role,
  label: ROLE_LABELS[role],
  description: ROLE_DESCRIPTIONS[role],
  defaultPermissions: ROLE_PERMISSIONS[role].flatMap((permission) => {
    if (permission === "*:*") {
      return [{ moduleId: "*", action: "*", allowed: true }];
    }

    const [moduleId, action] = permission.split(":");
    return [{ moduleId, action, allowed: true }];
  })
}));

export function normalizeRole(role) {
  const key = String(role || "readonly").trim().toLowerCase();
  return ROLE_ALIASES[key] || key || "readonly";
}

export function normalizeModuleId(moduleId) {
  const key = String(moduleId || "").trim();
  return MODULE_ALIASES[key] || key;
}

export function roleLabel(role) {
  return ROLE_LABELS[normalizeRole(role)] || "Uživatel";
}

export function isUserActive(user) {
  if (!user) {
    return false;
  }

  if (user.active === false) {
    return false;
  }

  const status = String(user.status || "active").toLowerCase();
  return status === "active" || status === "aktivní";
}

function moduleListIncludes(list, moduleId) {
  const normalized = normalizeModuleId(moduleId);
  return Array.isArray(list) && list.some((item) => normalizeModuleId(item) === normalized);
}

function permissionSetForRole(role) {
  return new Set(ROLE_PERMISSIONS[normalizeRole(role)] || []);
}

export function canManageUserAccess(user) {
  return isUserActive(user) && normalizeRole(user?.role) === "admin";
}

export function isSupervisorRole(user) {
  return isUserActive(user) && SUPERVISOR_ROLES.includes(normalizeRole(user?.role));
}

export function getRoleAccessSummary(role) {
  const summaries = {
    admin: { sees: "Všechny moduly a zaměstnance.", can: "Spravovat aplikaci, účty, role a nadřízené.", approves: "Žádosti ostatních zaměstnanců." },
    management: { sees: "Firemní provoz a personální agendu.", can: "Řídit provoz a upravovat personální údaje.", approves: "Žádosti ostatních zaměstnanců." },
    kancelar: { sees: "Administrativu, zákazníky a personální agendu.", can: "Zpracovávat administrativu a personální údaje.", approves: "Žádosti přímých podřízených." },
    garazmistr: { sees: "Vozidla, servis a pracovní přehled přímých podřízených.", can: "Řešit servis, pneumatiky a hlášení.", approves: "Žádosti přímých podřízených." },
    dispecer: { sees: "Trasy, vozidla a pracovní přehled přímých podřízených.", can: "Plánovat trasy a přidělovat práci.", approves: "Žádosti přímých podřízených." },
    ridic: { sees: "Vlastní trasu, hlášení, zaměstnaneckou kartu a dokumenty.", can: "Pracovat s trasou, zadat vlastní hlášení, nepřítomnost a problém aplikace.", approves: "Nic." },
    pracovnik: { sees: "Vlastní zaměstnaneckou kartu, dokumenty, nepřítomnosti a hlášení problémů.", can: "Podat vlastní žádost o nepřítomnost a nahlásit problém aplikace.", approves: "Nic." },
    readonly: { sees: "Povolené provozní přehledy a vlastní personální údaje.", can: "Prohlížet údaje bez úprav.", approves: "Nic." }
  };
  return summaries[normalizeRole(role)] || { sees: "Žádné údaje.", can: "Nic.", approves: "Nic." };
}

export function isFullAccessRole(user) {
  const role = normalizeRole(typeof user === "string" ? user : user?.role);

  if (typeof user === "object" && user && !isUserActive(user)) {
    return false;
  }

  const fullAccessRoles = TEST_MODE_FULL_ACCESS ? TEST_MODE_FULL_ACCESS_ROLES : FULL_ACCESS_ROLES;
  return fullAccessRoles.includes(role);
}

function permissionKey(moduleId, action) {
  return `${normalizeModuleId(moduleId)}:${String(action || "view").trim()}`;
}

function rolePermissionSet(user) {
  // The shared fixed role is authoritative in the browser and the API.
  return permissionSetForRole(user?.role);
}

function explicitPermission(user, moduleId, action) {
  const normalizedModuleId = normalizeModuleId(moduleId);
  const normalizedAction = String(action || "view").trim();
  const permissions = Array.isArray(user?.permissions) ? user.permissions : [];

  return permissions.find((permission) => (
    normalizeModuleId(permission.moduleId) === normalizedModuleId &&
    String(permission.action || "").trim() === normalizedAction
  ));
}

export function hasPermission(user, moduleId, action = "view") {
  if (!isUserActive(user)) {
    return false;
  }

  const normalizedModuleId = normalizeModuleId(moduleId);
  const normalizedAction = String(action || "view").trim();
  const role = normalizeRole(user?.role);

  // An active administrator has the same full application permissions in the
  // browser and the connector. Company scope, feature gates and confirmations
  // are still enforced by the original API handlers.
  if (role === "admin") {
    return true;
  }

  // Access administration cannot be granted by an old module/permission override.
  if (normalizedModuleId === "users" && normalizedAction !== "view") return false;
  if (normalizedModuleId === "users" && !["management", "kancelar"].includes(role)) return false;
  if (normalizedModuleId === "*" || !ROLE_PERMISSIONS[role]) return false;
  if (role === "readonly" && normalizedAction !== "view") return false;

  const userPermission = explicitPermission(user, normalizedModuleId, normalizedAction);
  if (userPermission?.allowed === false || moduleListIncludes(user.deniedModules, normalizedModuleId)) return false;

  // Personal roles have a hard ceiling, including legacy positive overrides.
  if (["ridic", "pracovnik"].includes(role)) {
    if (!permissionSetForRole(role).has(permissionKey(normalizedModuleId, normalizedAction))) return false;
    if (role === "ridic" && ["collection-routes", "driver-reports"].includes(normalizedModuleId)) return true;
    return !Array.isArray(user.modules) || user.modules.length === 0 || moduleListIncludes(user.modules, normalizedModuleId);
  }

  // Other roles still need explicit grants for sensitive Vistos capabilities;
  // the management test-mode wildcard must not broaden these permissions.
  if (normalizedModuleId === 'jobs' || normalizedModuleId === 'integrations' || (normalizedModuleId === 'receivables' && normalizedAction === 'vistos_write')) {
    const grant = explicitPermission(user, normalizedModuleId, normalizedAction);
    if (normalizedModuleId === 'jobs' && normalizedAction === 'view' && !grant && role === 'management') return true;
    return role !== 'ridic' && grant?.allowed === true;
  }

  if (normalizedModuleId === "data-box" && !["admin", "management"].includes(role)) {
    return false;
  }

  if (isFullAccessRole(user)) {
    return true;
  }

  if (userPermission) {
    return userPermission.allowed === true;
  }

  if (normalizedAction === "view" && moduleListIncludes(user.allowedModules, normalizedModuleId)) {
    return true;
  }

  if (Array.isArray(user.modules) && user.modules.length > 0 && !moduleListIncludes(user.modules, normalizedModuleId)) {
    return false;
  }

  const permissions = rolePermissionSet(user);
  return (
    permissions.has("*:*") ||
    permissions.has(`${normalizedModuleId}:*`) ||
    permissions.has(`${normalizedModuleId}:${normalizedAction}`)
  );
}

export function canViewModule(user, moduleId) {
  return hasPermission(user, moduleId, "view");
}

export function filterModulesByUser(user, moduleItems) {
  return moduleItems.filter((moduleItem) => canViewModule(user, moduleItem.id));
}

export function requirePermission(user, moduleId, action = "view") {
  if (!hasPermission(user, moduleId, action)) {
    throw new Error("permission_denied");
  }

  return true;
}
