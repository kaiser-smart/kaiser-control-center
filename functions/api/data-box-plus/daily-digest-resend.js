import { currentUser, json, requireUserPermission } from "../../_lib/auth.js";
import { hasPermission } from "../../../src/permissions.js";
import { DataBoxDailyDigestError } from "../../_lib/data-box-daily-digest.js";
import { dataBoxDigestResendReview, runDataBoxDigestResend } from "../../_lib/data-box-digest-resend.js";

const MAX_BODY_BYTES = 2048;

async function boundedJson(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new DataBoxDailyDigestError("digest_resend_body_missing", "Chybí potvrzení odeslání.", { status: 400, retryable: false });
  const parts = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new DataBoxDailyDigestError("digest_resend_body_too_large", "Příliš velký požadavek.", { status: 413, retryable: false });
      }
      parts.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new DataBoxDailyDigestError("digest_resend_json_invalid", "Neplatné potvrzení odeslání.", { status: 400, retryable: false }); }
  } finally { reader.releaseLock(); }
}

export async function onRequest({ request, env }) {
  if (!["GET", "POST"].includes(request.method)) return json({ error: "Nepodporovaná metoda." }, 405, { Allow: "GET, POST" });
  const url = new URL(request.url);
  if (request.method === "POST") {
    // Same mutation guard as digest-links/revoke and the existing admin API.
    if (request.headers.get("origin") !== url.origin || request.headers.get("sec-fetch-site") === "cross-site") {
      return json({ error: "Nepovolený původ požadavku." }, 403);
    }
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return json({ error: "Očekává se JSON." }, 415);
    }
    if (url.search) return json({ error: "Parametry odeslání patří pouze do potvrzeného požadavku." }, 400);
  }
  let actor;
  try {
    const { response } = await requireUserPermission(env, request, "data-box-plus", "manage");
    if (response) return response;
    actor = await currentUser(env, request, { strict: true });
    if (!actor) return json({ error: "Nepřihlášeno." }, 401);
    if (!hasPermission(actor, "data-box-plus", "manage")) return json({ error: "Nemáte oprávnění." }, 403);
  } catch { return json({ error: "Aktuální oprávnění nelze ověřit." }, 503); }

  try {
    if (request.method === "GET") {
      const keys = [...url.searchParams.keys()];
      if (keys.length > 1 || keys.some((key) => key !== "requestId")) return json({ error: "Neplatné parametry kontroly stavu." }, 400);
      return json(await dataBoxDigestResendReview(env, url.searchParams.has("requestId") ? { requestId: url.searchParams.get("requestId") } : {}));
    }
    const result = await runDataBoxDigestResend(env, actor, await boundedJson(request));
    return json({ request: result }, result.status === "failed" ? 503 : ["composing", "sending", "unknown"].includes(result.status) ? 202 : 200);
  } catch (error) {
    return json({ error: error instanceof DataBoxDailyDigestError ? error.message : "Stav opakovaného odeslání se nepodařilo ověřit. Před dalším krokem obnovte jeho stav.",
      code: error instanceof DataBoxDailyDigestError ? error.code : "digest_resend_unavailable" },
    error instanceof DataBoxDailyDigestError ? error.status : 503);
  }
}
