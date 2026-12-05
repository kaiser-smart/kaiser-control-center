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

export const TEST_MODE_FULL_ACCESS = true;
export const FULL_ACCESS_ROLES = ["admin"];
export const TEST_MODE_FULL_ACCESS_ROLES = ["admin", "management"];

export const ROLE_LABELS = {
  admin: "Admin",
  management: "Management",
  kancelar: "Kancelář",
  garazmistr: "Garážmistr",
  dispecer: "Dispečer",
  ridic: "Řidič",
  readonly: "Readonly"
};

export const ROLE_DESCRIPTIONS = {
  admin: "Plný přístup ke všem modulům, nastavení, uživatelům a integracím.",
  management: "Testovací plný přístup stejně jako Admin. Později půjde zpřísnit.",
  kancelar: "Administrativa, zákazníci, reporty, dovolené a základní práce s uživateli.",
  garazmistr: "Vozidla, servis, pneumatiky, hlášení závad a týmové schvalování.",
  dispecer: "Trasy, svozy, řidiči a provozní přehled.",
  ridic: "Uzamčený Řidičský displej s vlastní svozovou trasou a vlastními servisními hlášeními.",
  readonly: "Pouze čtení vybraných modulů bez úprav."
};

const ROLE_ALIASES = {
  garage_master: "garazmistr",
  garaz_master: "garazmistr",
  driver: "ridic",
  office: "kancelar",
  dispatcher: "dispecer",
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
  management: ["*:*"],
  kancelar: [
    ...actions("dashboard", ["view"]),
    ...actions("fleet", ["view", "edit", "export"]),
    ...actions("vehicle-tracking", ["view", "export"]),
    ...actions("vistos", ["view", "edit", "export"]),
    ...actions("costs", ["view", "edit", "export"]),
    ...actions("receivables", ["view", "export", "manage"]),
    ...actions("reports", ["view", "export"]),
    ...actions("rcs-sms-autopilot", ["view", "manage", "export"]),
    ...actions("users", ["view", "edit"]),
    ...actions("settings", ["view"]),
    ...actions("absence", ["view", "create", "edit", "export"]),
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
    ...actions("dashboard", ["view"]),
    ...actions("fleet", ["view"]),
    ...actions("vehicle-tracking", ["view"]),
    ...actions("driver-reports", ["view", "create"]),
    ...actions("collection-routes", ["view"]),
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
    ...actions("feedback", ["view", "create"])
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
  return new Set(ROLE_PERMISSIONS[normalizeRole(role)] || ROLE_PERMISSIONS.readonly);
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
  const role = normalizeRole(user?.role);
  const rolePermissions = user?.rolePermissions?.[role];

  if (Array.isArray(rolePermissions)) {
    return new Set(rolePermissions
      .filter((permission) => permission?.allowed !== false)
      .map((permission) => (
        permission.moduleId === "*" && permission.action === "*"
          ? "*:*"
          : permissionKey(permission.moduleId, permission.action)
      )));
  }

  return permissionSetForRole(role);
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

  // Other roles still need explicit grants for sensitive Vistos capabilities;
  // the management test-mode wildcard must not broaden these permissions.
  if (normalizedModuleId === 'jobs' || normalizedModuleId === 'integrations' || (normalizedModuleId === 'receivables' && normalizedAction === 'vistos_write')) {
    const grant = explicitPermission(user, normalizedModuleId, normalizedAction);
    if (normalizedModuleId === 'jobs' && normalizedAction === 'view' && !grant && isFullAccessRole(user)) return true;
    return role !== 'ridic' && grant?.allowed === true;
  }

  if (normalizedModuleId === "data-box" && !["admin", "management"].includes(role)) {
    return false;
  }

  if (isFullAccessRole(user)) {
    return true;
  }

  const userPermission = explicitPermission(user, normalizedModuleId, normalizedAction);
  if (userPermission) {
    return userPermission.allowed === true;
  }

  if (moduleListIncludes(user.deniedModules, normalizedModuleId)) {
    return false;
  }

  if (role === "ridic" && normalizedModuleId === "collection-routes" && normalizedAction === "view") {
    return true;
  }

  if (
    role === "ridic" &&
    normalizedModuleId === "driver-reports" &&
    ["view", "create"].includes(normalizedAction)
  ) {
    return true;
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
