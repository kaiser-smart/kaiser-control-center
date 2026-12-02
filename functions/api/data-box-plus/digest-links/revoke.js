import { currentUser, json, requireUserPermission } from "../../../_lib/auth.js";
import { hasPermission } from "../../../../src/permissions.js";
import { revokeDataBoxDigestLink, revokeDataBoxDigestLinksForDailyRun } from "../../../_lib/data-box-digest-links.js";

const MAX_BODY_BYTES = 2048;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,239}$/;

async function boundedJson(request) {
  const reader = request.body?.getReader();
  if (!reader) return { response: json({ error: "Chybí ID odkazu nebo běhu." }, 400) };
  const parts = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        return { response: json({ error: "Příliš velký požadavek." }, 413) };
      }
      parts.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const keys = Object.keys(value);
    if (keys.length !== 1 || !["linkId", "runId"].includes(keys[0])) throw new Error();
    const id = value[keys[0]];
    if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new Error();
    if (keys[0] === "runId" && !/^ds-digest-\d{4}-\d{2}-\d{2}$/.test(id)) throw new Error();
    return { value };
  } catch {
    return { response: json({ error: "Uveďte právě jedno platné ID odkazu nebo běhu." }, 400) };
  } finally {
    reader.releaseLock();
  }
}

/** Protected administration only. Public capability routes cannot revoke links. */
export async function onRequest({ request, env }) {
  if (request.method !== "POST") return json({ error: "Nepodporovaná metoda." }, 405, { Allow: "POST" });
  // Match the existing forpsi/admin mutation guard, including a mandatory Origin.
  if (request.headers.get("origin") !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site") {
    return json({ error: "Nepovolený původ požadavku." }, 403);
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return json({ error: "Očekává se JSON." }, 415);
  }

  let actor;
  try {
    const { response } = await requireUserPermission(env, request, "data-box-plus", "manage");
    if (response) return response;
    // Do not fall back to the default directory when a configured directory is unavailable.
    actor = await currentUser(env, request, { strict: true });
    if (!actor) return json({ error: "Nepřihlášeno." }, 401);
    if (!hasPermission(actor, "data-box-plus", "manage")) return json({ error: "Nemáte oprávnění." }, 403);
  } catch {
    return json({ error: "Aktuální oprávnění nelze ověřit." }, 503);
  }

  const parsed = await boundedJson(request);
  if (parsed.response) return parsed.response;
  try {
    const result = Object.hasOwn(parsed.value, "linkId")
      ? await revokeDataBoxDigestLink(env, parsed.value.linkId, { actorId: actor.id })
      : await revokeDataBoxDigestLinksForDailyRun(env, parsed.value.runId, { actorId: actor.id });
    // A repeat is harmless. No token, token hash, message content or link URL is returned.
    return json({ revoked: result.revoked });
  } catch {
    return json({ error: "Zneplatnění odkazu se nepodařilo ověřit. Obnovte stav před opakováním." }, 503);
  }
}
