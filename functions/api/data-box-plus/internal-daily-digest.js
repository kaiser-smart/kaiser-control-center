import { runDataBoxMorningCheck } from "../../_lib/data-box-morning-check.js";
import { DataBoxDailyDigestError, runDataBoxDailyDigest } from "../../_lib/data-box-daily-digest.js";

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

async function authorized(request, env) {
  const expected = String(env.DATA_BOX_DAILY_DIGEST_TOKEN || "").trim();
  const supplied = request.headers.get("Authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1] || "";
  if (expected.length < 32 || !supplied || supplied.length > 512) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([expected, supplied].map(async (token) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token)))));
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

export async function onRequest({ request, env }) {
  if (request.method !== "POST") return json({ error: "Použijte POST." }, 405, { Allow: "POST" });
  if (!await authorized(request, env)) return json({ error: "Neoprávněný požadavek." }, 401);
  // The trusted server clock determines the interval. No caller-supplied date,
  // recipient, URL, sender, force flag or resend override is accepted.
  try {
    const body = await request.json().catch(() => ({}));
    const result = body?.mode === "morning-check"
      ? await runDataBoxMorningCheck(env)
      : await runDataBoxDailyDigest(env);
    return json(result, result.status === "failed" ? 503 : result.status === "unknown" ? 202 : 200);
  } catch (error) {
    return json({ error: "Denní přehled se nepodařilo připravit.", code: error instanceof DataBoxDailyDigestError ? error.code : "digest_unavailable" }, error instanceof DataBoxDailyDigestError ? error.status : 503);
  }
}
