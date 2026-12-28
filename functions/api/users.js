import { getUsers, json, publicUser, readJson, requireAdmin, requireUserPermission } from "../_lib/auth.js";
import { UserStoreError, saveStoredUser } from "../_lib/users-store.js";
import { assertCurrentUserAccess, validateUserManager } from "../_lib/user-access.js";

function userSaveError(error) {
  if (error instanceof UserStoreError) {
    return json({ error: error.message }, error.status);
  }

  console.error("users.save_failed", { message: error.message });
  return json(
    {
      error: "Změny se teď nepodařilo uložit. Zkuste to prosím znovu za chvíli."
    },
    500
  );
}

function sameUserId(left, right) {
  return String(left || "").trim().toLowerCase() === String(right || "").trim().toLowerCase();
}

export async function onRequestGet({ request, env }) {
  const { response } = await requireUserPermission(env, request, "users", "view");

  if (response) {
    return response;
  }

  const users = await getUsers(env);
  return json({ users: users.map(publicUser) });
}

export async function onRequestPost({ request, env }) {
  const { user, response } = await requireAdmin(env, request);

  if (response) {
    return response;
  }

  try {
    const users = await getUsers(env);
    const rawPayload = await readJson(request);
    const existing = users.find(item => sameUserId(item.id, rawPayload?.id));
    const id = existing?.id || rawPayload?.id || "";
    const payload = validateUserManager(rawPayload, users, id, user);
    const nextUser = { ...existing, ...payload, ...(id ? { id } : {}) };
    assertCurrentUserAccess(user, nextUser, id);
    const savedUser = await saveStoredUser(env, nextUser);
    return json({ user: publicUser(savedUser) }, 201);
  } catch (error) {
    return userSaveError(error);
  }
}
