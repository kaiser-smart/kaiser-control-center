import { canManageUserAccess, isSupervisorRole, isUserActive, normalizeRole } from "../../src/permissions.js";
import { UserStoreError } from "./users-store.js";

const sameId = (left, right) => String(left || "").trim().toLowerCase() === String(right || "").trim().toLowerCase();

export function validateUserManager(payload, users, id = "", currentUser = null) {
  if (!Object.hasOwn(payload || {}, "managerId")) {
    const { managerName: ignored, ...rest } = payload || {};
    return rest;
  }
  if (!canManageUserAccess(currentUser)) throw new UserStoreError("Přístupy a nadřízené spravuje pouze Admin.", 403, "user_access_forbidden");
  const managerId = String(payload.managerId || "").trim();
  if (!managerId) return { ...payload, managerId: "", managerName: "" };
  if (sameId(managerId, id)) throw new UserStoreError("Uživatel nesmí být sám sobě nadřízený.", 400, "user_manager_self");
  const manager = users.find(user => sameId(user.id, managerId));
  if (!manager || !isUserActive(manager) || !isSupervisorRole(manager)) throw new UserStoreError("Vyberte aktivního nadřízeného s vedoucí pracovní rolí.", 400, "user_manager_invalid");
  const visited = new Set([String(id).trim().toLowerCase()]);
  let cursor = manager;
  while (cursor) {
    const key = String(cursor.id).trim().toLowerCase();
    if (visited.has(key)) throw new UserStoreError("Vazba nadřízených nesmí tvořit kruh.", 400, "user_manager_cycle");
    visited.add(key);
    cursor = cursor.managerId ? users.find(user => sameId(user.id, cursor.managerId)) : null;
  }
  return { ...payload, managerId: manager.id, managerName: manager.name || "" };
}

export function assertCurrentUserAccess(user, nextUser, id) {
  if (!sameId(user?.id, id)) return;
  if (!isUserActive(nextUser)) throw new UserStoreError("Vlastní účet nejde vypnout, abyste se nezamkli mimo správu.", 400, "user_self_disable");
  if (canManageUserAccess(user) && normalizeRole(nextUser?.role) !== "admin") throw new UserStoreError("Vlastní účet Admina nejde změnit na omezenou roli.", 400, "user_self_demote");
}
