import test from "node:test";
import assert from "node:assert/strict";
import { onRequestGet, onRequestPost } from "../functions/api/fleet/fuel-assignments.js";
import { bindSmartConnectorActor } from "../functions/_lib/smart-connector-actor.js";

const admin = { id: "synthetic-fuel-admin", name: "Test", role: "admin", active: true, status: "active" };
const readonly = { ...admin, id: "synthetic-fuel-readonly", role: "readonly" };
function request(user, { method = "GET", body, origin = "https://smart-odpady.ai", headers = {} } = {}) {
  const value = new Request("https://smart-odpady.ai/api/fleet/fuel-assignments", { method, ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body), headers: { Origin: origin, "Content-Type": "application/json", ...headers } } : {}) });
  bindSmartConnectorActor(value, { userId: user.id, scopes: ["smart:read", "smart:write"] });
  return value;
}
const authEnv = { AUTH_USERS_JSON: JSON.stringify([admin, readonly]) };
const authOnlyCore = { prepare(sql) {
  const scopeQuery = sql.replace(/\s+/g, " ").trim() === "SELECT id, user_id, manager_id FROM employee_cards ORDER BY id";
  if (!/\busers\b/i.test(sql) && !scopeQuery) throw new Error("must not inspect personal fuel data");
  return { all: async () => ({ results: [] }) };
} };

test("server denies personal history to nonprivileged actors before reading data", async () => {
  const env = { ...authEnv, DB_CORE: authOnlyCore };
  assert.equal((await onRequestGet({ env, request: request(readonly) })).status, 403);
  assert.equal((await onRequestPost({ env, request: request(readonly, { method: "POST", body: { action: "preview" } }) })).status, 403);
});

test("identity writes enforce same origin, JSON size and recognized action", async () => {
  assert.equal((await onRequestPost({ env: authEnv, request: request(admin, { method: "POST", origin: "https://foreign.example", body: { action: "create" } }) })).status, 403);
  assert.equal((await onRequestPost({ env: authEnv, request: request(admin, { method: "POST", body: "x".repeat(9000) }) })).status, 413);
  assert.equal((await onRequestPost({ env: authEnv, request: request(admin, { method: "POST", body: "{" }) })).status, 400);
  assert.equal((await onRequestPost({ env: authEnv, request: request(admin, { method: "POST", body: { action: "erase" } }) })).status, 400);
});

test("preview requires a configured source and cannot masquerade as a write", async () => {
  const body = { action: "preview", decisionAction: "create", source: "orwii", accountId: "synthetic-source", system: "orwii_vehicle_id", externalKey: "source-1", targetType: "vehicle", targetId: "vistos-1", validFrom: "2026-01-01T00:00:00Z", evidenceId: "synthetic-evidence" };
  const response = await onRequestPost({ env: { ...authEnv, DB_CORE: authOnlyCore }, request: request(admin, { method: "POST", body }) });
  assert.equal(response.status, 409); assert.equal((await response.json()).code, "fuel_identity_account_not_configured");
  const invalid = await onRequestPost({ env: authEnv, request: request(admin, { method: "POST", body: { ...body, decisionAction: "erase" } }) });
  assert.equal(invalid.status, 400);
});
