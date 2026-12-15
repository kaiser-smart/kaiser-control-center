import {
  checkRateLimit,
  createSession,
  findAllowedUser,
  isMockEnabled,
  json,
  normalizeIdentifier,
  publicUser,
  rateLimitKey,
  readJson,
  verifyTwilioCode
} from "../../_lib/auth.js";
import { UserStoreError } from "../../_lib/users-store.js";

export async function onRequestPost({ request, env }) {
  const { identifier, code, rememberMe } = await readJson(request);
  const normalized = normalizeIdentifier(identifier);
  const otp = String(code || "").trim();

  if (!normalized || !otp) {
    return json({ error: "Přihlášení se nepodařilo." }, 400);
  }

  if (!checkRateLimit(rateLimitKey(request, "verify", normalized), 8)) {
    return json({ error: "Přihlášení se nepodařilo." }, 429);
  }

  let user;
  try { user = await findAllowedUser(env, normalized); }
  catch (error) {
    if (!(error instanceof UserStoreError)) throw error;
    return json({ error: "Ověření přístupu není dostupné. Zkuste to znovu." }, 503);
  }

  if (!user) {
    console.log("auth.verify.denied", { reason: "user_not_allowed" });
    return json({ error: "Přihlášení se nepodařilo." }, 401);
  }

  let verified = false;

  if (isMockEnabled(env)) {
    verified = otp === "123456";
  } else {
    try {
      verified = await verifyTwilioCode(env, normalized, otp);
    } catch (error) {
      console.error("auth.verify.failed", { message: error.message });
      return json({ error: "Přihlášení se nepodařilo." }, 503);
    }
  }

  if (!verified) {
    console.log("auth.verify.denied", { reason: "bad_code", userId: user.id });
    return json({ error: "Přihlášení se nepodařilo." }, 401);
  }

  const session = await createSession(env, user, rememberMe);
  console.log("auth.verify.success", { userId: user.id, role: user.role });

  return json(
    {
      ok: true,
      sessionExpiresAt: session.expiresAt,
      user: publicUser({
        ...user,
        lastLoginAt: new Date().toISOString()
      })
    },
    200,
    { "Set-Cookie": session.cookie }
  );
}
