import { currentUser, json, publicUser, verifySession } from "../_lib/auth.js";
import { UserStoreError } from "../_lib/users-store.js";

export async function onRequestGet({ request, env }) {
  let user;
  try { user = await currentUser(env, request); }
  catch (error) {
    if (!(error instanceof UserStoreError)) throw error;
    return json({ error: "Ověření přístupu není dostupné. Zkuste to znovu." }, 503);
  }

  if (!user) {
    return json({ error: "Nepřihlášeno." }, 401);
  }

  const session = await verifySession(env, request);
  if (!session) return json({ error: "Nepřihlášeno." }, 401);
  return json({ user: publicUser(user), sessionExpiresAt: session.exp * 1000 });
}
