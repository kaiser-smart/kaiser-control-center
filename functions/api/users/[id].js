import { getUsers, json, publicUser, readJson, requireAdmin } from "../../_lib/auth.js";
import { UserStoreError, saveStoredUser } from "../../_lib/users-store.js";
import { assertCurrentUserAccess, validateUserManager } from "../../_lib/user-access.js";

function routeUserId(request, params) {
  const id = params?.id || new URL(request.url).pathname.split("/").at(-1);
  return decodeURIComponent(String(id || "")).trim();
}

function userSaveError(error) {
  if (error instanceof UserStoreError) {
    return json({ error: error.message }, error.status);
  }

  console.error("users.patch_failed", { message: error.message });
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

export async function onRequestPatch({ request, env, params }) {
  const { user, response } = await requireAdmin(env, request);

  if (response) {
    return response;
  }

  try {
    const id = routeUserId(request, params);
    const users = await getUsers(env);
    const existingUser = users.find((item) => sameUserId(item.id, id));

    if (!existingUser) {
      return json({ error: "Uživatel nebyl nalezen." }, 404);
    }

    const payload = validateUserManager(await readJson(request), users, existingUser.id, user);
    const nextUser = {
      ...existingUser,
      ...payload,
      id: existingUser.id
    };
    assertCurrentUserAccess(user, nextUser, existingUser.id);
    const savedUser = await saveStoredUser(env, nextUser, { id: existingUser.id });
    return json({ user: publicUser(savedUser) });
  } catch (error) {
    return userSaveError(error);
  }
}
