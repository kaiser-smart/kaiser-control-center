import { json, requireAdmin } from "../../_lib/auth.js";
import {
  FuelIdentityError, fuelIdentitySources, loadFuelIdentityAssignments, loadFuelIdentityCandidates,
  loadFuelIdentityProposals,
  previewFuelIdentityAssignment, saveFuelIdentityAssignment, closeFuelIdentityAssignment, revokeFuelIdentityAssignment
} from "../../_lib/fleet-fuel-identities.js";

function failure(error) {
  if (error instanceof FuelIdentityError) return json({ error: error.message, code: error.code }, error.status);
  return json({ error: "Podklady pro vazby se nepodařilo spolehlivě načíst.", code: "fuel_identity_unavailable" }, 503);
}

export async function onRequestGet({ request, env }) {
  // Personal identities and changes keep the existing privileged policy until
  // the team explicitly decides a narrower operational role matrix.
  const { user, response } = await requireAdmin(env, request);
  if (response) return response;
  try {
    const params = new URL(request.url).searchParams;
    if (params.get("view") === "review") return json(await loadFuelIdentityProposals(env, user, { limit: params.get("limit") || 100, offset: params.get("offset") || 0 }));
    if (params.has("view") && params.get("view") !== "assignments") return json({ error: "Neznámý přehled vazeb." }, 400);
    const sources = fuelIdentitySources(env);
    const assignments = Object.fromEntries(await Promise.all(sources.map(async source => [source.source, await loadFuelIdentityAssignments(env, source)])));
    return json({ sources, assignments, candidates: await loadFuelIdentityCandidates(env, user) });
  } catch (error) { return failure(error); }
}

export async function onRequestPost({ request, env }) {
  const { user, response } = await requireAdmin(env, request);
  if (response) return response;
  if (request.headers.get("Origin") !== new URL(request.url).origin || !request.headers.get("Content-Type")?.startsWith("application/json")) return json({ error: "Neplatný původ požadavku.", code: "fuel_identity_origin_invalid" }, 403);
  const reader = request.body?.getReader();
  if (!reader) return json({ error: "Chybí zadání." }, 400);
  try {
    const chunks = []; let size = 0;
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 8192) { await reader.cancel(); return json({ error: "Příliš velký požadavek." }, 413); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    let input;
    try { input = JSON.parse(new TextDecoder().decode(bytes)); } catch { return json({ error: "Neplatné zadání." }, 400); }
    if (!input || Array.isArray(input) || typeof input !== "object") return json({ error: "Neplatné zadání." }, 400);
    if (input.action === "preview") {
      const action = input.decisionAction || "create";
      if (!["create", "close", "revoke"].includes(action)) return json({ error: "Neplatná změna vazby." }, 400);
      return json(await previewFuelIdentityAssignment(env, user, { ...input, action }));
    }
    if (input.action === "create") return json(await saveFuelIdentityAssignment(env, user, input));
    if (input.action === "close") return json(await closeFuelIdentityAssignment(env, user, input));
    if (input.action === "revoke") return json(await revokeFuelIdentityAssignment(env, user, input));
    return json({ error: "Neznámá změna vazby." }, 400);
  } catch (error) { return failure(error); }
}
