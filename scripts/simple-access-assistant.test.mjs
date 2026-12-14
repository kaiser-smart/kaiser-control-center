import assert from "node:assert/strict";
import test from "node:test";
import { createSessionCookie } from "../functions/_lib/auth.js";
import { canUseAssistant, canUseAssistantRoute } from "../functions/_lib/assistant-access.js";
import { onRequestGet as signedUrl } from "../functions/api/ai/elevenlabs/signed-url.js";
import { onRequestGet as search } from "../functions/api/ai/search.js";

const user = role => ({ id: `assistant-test-${role}`, name: "Synthetic assistant user", email: `${role}@example.test`, role, active: true, status: "active" });

test("personal assistant uses permitted personal modules without company dashboard access", () => {
  for (const role of ["ridic", "pracovnik"]) {
    const actor = user(role);
    assert.equal(canUseAssistant(actor), true);
    for (const route of ["/", "/zamestnanci", "/dovolena-nemoc"]) assert.equal(canUseAssistantRoute(actor, route), true);
    for (const route of ["/dashboard", "/vozovy-park", "/datove-schranky-plus", "/trasy-svozu/test"]) assert.equal(canUseAssistantRoute(actor, route), false);
    assert.equal(canUseAssistantRoute(actor, "/trasy-svozu"), role === "ridic");
  }
  assert.equal(canUseAssistant({ ...user("ridic"), active: false }), false);
});

test("real signed-url endpoint rejects foreign personal module contexts before external provider calls", async t => {
  let outbound = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("External network forbidden"); });
  const actor = user("ridic");
  const env = { AUTH_MODE: "mock", APP_ENV: "test", AUTH_USERS_JSON: JSON.stringify([actor]) };
  const cookie = (await createSessionCookie(env, actor)).split(";")[0];
  for (const route of ["/datove-schranky-plus", "/vozovy-park", "/trasy-svozu/test"]) {
    const response = await signedUrl({ env, request: new Request(`https://test.invalid/api/ai/elevenlabs/signed-url?assistant=sarlota&currentRoute=${encodeURIComponent(route)}`, { headers: { Cookie: cookie } }) });
    assert.equal(response.status, 403, route);
  }
  assert.equal(outbound, 0);
  const navigation = await search({ env, request: new Request("https://test.invalid/api/ai/search?q=zamestnanci", { headers: { Cookie: cookie } }) });
  assert.equal(navigation.status, 200);
  assert.equal(JSON.stringify(await navigation.json()).includes('"route":"/vozovy-park"'), false);
});
