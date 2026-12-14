import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createSessionCookie } from "../functions/_lib/auth.js";
import { canUseAssistant, canUseAssistantRoute } from "../functions/_lib/assistant-access.js";
import { onRequestGet as signedUrl } from "../functions/api/ai/elevenlabs/signed-url.js";
import { onRequestGet as search } from "../functions/api/ai/search.js";
import { useElevenLabsAssistant } from "../src/useElevenLabsAssistant.js";

const user = (role, extra = {}) => ({ id: `assistant-test-${role}`, name: "Synthetic assistant user", email: `${role}@example.test`, role, active: true, status: "active", ...extra });

async function session(actor, bindings = {}) {
  const env = { AUTH_MODE: "mock", APP_ENV: "test", AUTH_USERS_JSON: JSON.stringify([actor]), SARLOTA_WEATHER_DISABLED: "true", ...bindings };
  const cookie = (await createSessionCookie(env, actor)).split(";")[0];
  const headers = { Cookie: cookie };
  return {
    env,
    headers,
    signedUrl: route => signedUrl({ env, request: new Request(`https://test.invalid/api/ai/elevenlabs/signed-url?assistant=sarlota&currentRoute=${encodeURIComponent(route)}`, { headers }) })
  };
}

test("personal assistant uses permitted personal modules without company dashboard access", () => {
  for (const role of ["ridic", "pracovnik"]) {
    const actor = user(role);
    assert.equal(canUseAssistant(actor), true);
    for (const route of [null, undefined, "", "/", "/zamestnanci", "/dovolena-nemoc", "/pripominky", "/opravit"]) assert.equal(canUseAssistantRoute(actor, route), true);
    for (const route of ["null", "undefined", "/dashboard", "/vozovy-park", "/datove-schranky-plus", "/trasy-svozu/test"]) assert.equal(canUseAssistantRoute(actor, route), false);
    assert.equal(canUseAssistantRoute(actor, "/trasy-svozu"), role === "ridic");
  }
  assert.equal(canUseAssistant({ ...user("ridic"), active: false }), false);
});

test("real signed-url endpoint permits own absence pages and rejects foreign contexts without provider calls", async t => {
  let outbound = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("External network forbidden"); });
  for (const role of ["ridic", "pracovnik"]) {
    const current = await session(user(role, { id: "User_CASE/42" }));
    for (const route of [
      "/dovolena-nemoc/dashboard", "/dovolena-nemoc/moje-zadosti", "/dovolena-nemoc/moje-zadosti/?status=pending#zadosti",
      "/dovolena-nemoc/nova-zadost", "/dovolena-nemoc/rychle-zadani#co-potrebujete", "/zamestnanci/User_CASE%2F42"
    ]) {
      const response = await current.signedUrl(route);
      assert.equal(response.status, 503, `${role}: ${route}`);
      assert.equal((await response.json()).code, "ELEVENLABS_AGENT_ID_MISSING", "route passed authorization; no provider is configured");
    }
    for (const route of [
      "/datove-schranky-plus", "/vozovy-park", "/trasy-svozu/test",
      "/dovolena-nemoc/ke-schvaleni", "/dovolena-nemoc/kalendar", "/dovolena-nemoc/reporty", "/dovolena-nemoc/nastaveni",
      "/dovolena-nemoc/pravidla-automatizace", "/dovolena-nemoc/moje-zadosti/other", "/dovolena-nemoc/zamestnanci/other",
      "/zamestnanci/other", "/zamestnanci/user_case%2F42", "/zamestnanci/User_CASE%2F42/other"
    ]) {
      const response = await current.signedUrl(route);
      assert.equal(response.status, 403, `${role}: ${route}`);
      assert.equal((await response.json()).error, "Nemáš oprávnění k vybranému modulu.");
    }
    const navigation = await search({ env: current.env, request: new Request("https://test.invalid/api/ai/search?q=zamestnanci", { headers: current.headers }) });
    assert.equal(navigation.status, 200);
    assert.equal(JSON.stringify(await navigation.json()).includes('"route":"/vozovy-park"'), false);
  }
  assert.equal(outbound, 0);
});

function feedbackDatabase(t, actor) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of ["0001_create_users.sql", "0002_add_user_manager.sql", "modular/core/0001_core_foundation.sql",
    "0015_create_module_rules.sql", "0016_create_module_automation_runner_runs.sql", "0034_create_self_repair_cases.sql",
    "0051_create_self_repair_case_attachments.sql", "0060_create_feedback_case_workflow.sql", "modular/core/0008_repair_queue.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));
  }
  const personnelSchema = readFileSync(new URL("../migrations/modular/core/0003_remaining_core_schema.sql", import.meta.url), "utf8");
  sqlite.exec(personnelSchema.match(/CREATE TABLE IF NOT EXISTS employee_cards\s*\([\s\S]*?\);/)[0]);
  sqlite.prepare("INSERT INTO users (id,name,email,role,status,active,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?)")
    .run(actor.id, actor.name, actor.email, actor.role, "active", "2026-01-01", "2026-01-01");
  const insert = sqlite.prepare(`INSERT INTO self_repair_cases
    (id,source,case_type,status,priority,risk_level,module_key,module_name,target_repo_key,target_production_url,
      title,description,reporter_user_id,reporter_user_name,fingerprint,first_seen_at,last_seen_at,created_at,updated_at,
      internal_note,technical_context_json)
    VALUES (?,'user_feedback','bug','new','Běžná','unclassified','feedback','Feedback','fixture','https://test.invalid',
      'Synthetic report','Synthetic description',?,'Synthetic reporter',?,'2026-01-01','2026-01-01','2026-01-01','2026-01-01',
      'PRIVATE FEEDBACK CANARY',?)`);
  for (const [id, reporter, repairModule] of [
    ["own-case", actor.id, false], ["own-repair", actor.id, true], ["own-legacy-email", actor.email, false],
    ["foreign-case", "other-user", false], ["foreign-repair", "other-user", true]
  ]) insert.run(id, reporter, id, JSON.stringify({ repairModule, privateDetail: "PRIVATE FEEDBACK CANARY" }));
  const binding = { prepare(sql) {
    const statement = sqlite.prepare(sql);
    let values = [];
    return {
      bind(...bindings) { values = bindings; return this; },
      async first() { return statement.get(...values) || null; },
      async all() { return { success: true, results: statement.all(...values) }; },
      async run() { return { success: true, meta: statement.run(...values) }; }
    };
  } };
  return { sqlite, binding, env: { DB_CORE: binding, DB_MESSAGES: binding, DB_AUDIT: binding, DB_ARCHIVE: binding,
    APP_ENV: "production", AUTH_USERS_JSON: "", AUTH_SESSION_SECRET: "synthetic-assistant-feedback-session-secret-only" } };
}

test("actual frontend and signed-url handler authorize own feedback without granting foreign or technical contexts", async t => {
  let outbound = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("External network forbidden"); });
  const previousWindow = globalThis.window;
  globalThis.window = { location: { pathname: "/" }, setTimeout, clearTimeout };
  t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
  for (const role of ["pracovnik", "ridic"]) {
    const actor = user(role);
    const db = feedbackDatabase(t, actor);
    const current = await session(actor, db.env);
    let requestedUrl;
    const assistant = useElevenLabsAssistant({ fetchJson: async path => {
      requestedUrl = new URL(path, "https://test.invalid");
      return signedUrl({ env: current.env, request: new Request(requestedUrl, { headers: current.headers }) });
    } });
    for (const [route, allowed] of [
      ["/pripominky", true], ["/opravit", true], ["/pripominky/own-case", true],
      ["/pripominky/own-repair", true], ["/pripominky/own-legacy-email", true],
      ["/pripominky/foreign-case", false], ["/pripominky/foreign-repair", false],
      ["/pripominky/missing-case", false], ["/pripominky/own-case/other", false],
      ["/pripominky/%ZZ", false], ["/pripominky-admin", false], ["/opravit/runner", false], ["/samoopravy", false]
    ]) {
      globalThis.window.location.pathname = route;
      const response = await assistant.prepareSignedUrl("sarlota", { interfaceMode: "voice" });
      assert.equal(requestedUrl.searchParams.get("currentRoute"), route);
      assert.equal(response.status, allowed ? 503 : 403, `${role}: ${route}`);
      const payload = await response.json();
      if (allowed) assert.equal(payload.code, "ELEVENLABS_AGENT_ID_MISSING", "route passed authorization without contacting a provider");
      else assert.equal(payload.error, "Nemáš oprávnění k vybranému modulu.");
      assert.equal(JSON.stringify(payload).includes("PRIVATE FEEDBACK CANARY"), false);
    }
    assert.equal((await current.signedUrl("/pripominky/own-case?tab=messages#detail")).status, 503);
    assert.equal((await current.signedUrl("/pripominky/foreign-case?caseId=own-case#/pripominky/own-case")).status, 403);
  }
  assert.equal(outbound, 0);
});

test("feedback voice rechecks revoked directory grants on the existing session and keeps module permissions independent", async t => {
  let outbound = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("External network forbidden"); });
  const previousWindow = globalThis.window;
  globalThis.window = { location: { pathname: "/" }, setTimeout, clearTimeout };
  t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
  for (const role of ["pracovnik", "ridic"]) {
    const actor = user(role), db = feedbackDatabase(t, actor), current = await session(actor, db.env);
    const assistant = useElevenLabsAssistant({ fetchJson: path => signedUrl({ env: current.env,
      request: new Request(new URL(path, "https://test.invalid"), { headers: current.headers }) }) });
    const request = async (route, allowed) => {
      globalThis.window.location.pathname = route;
      const response = await assistant.prepareSignedUrl("sarlota", { interfaceMode: "voice" });
      assert.equal(response.status, allowed ? 503 : 403, `${role}: ${route}`);
      if (allowed) assert.equal((await response.json()).code, "ELEVENLABS_AGENT_ID_MISSING");
    };
    const deny = (moduleId, action) => db.sqlite.prepare("UPDATE users SET permissions_json=? WHERE id=?")
      .run(JSON.stringify([{ moduleId, action, allowed: false }]), actor.id);
    deny("feedback", "create");
    await request("/opravit", false);
    await request("/pripominky", true);
    await request("/pripominky/own-case", true);
    deny("feedback", "view");
    await request("/opravit", true);
    await request("/pripominky", false);
    await request("/pripominky/own-case", false);
    deny("absence", "view");
    await request("/opravit", true);
    await request("/pripominky", true);
    await request("/pripominky/own-case", true);
    await request(`/zamestnanci/${actor.id}`, false);
    db.sqlite.prepare("UPDATE users SET permissions_json='[]',denied_modules_json='[\"feedback\"]' WHERE id=?").run(actor.id);
    for (const route of ["/opravit", "/pripominky", "/pripominky/own-case"]) await request(route, false);
    db.sqlite.prepare("UPDATE users SET denied_modules_json='[\"feedback\",\"absence\"]' WHERE id=?").run(actor.id);
    globalThis.window.location.pathname = "/pripominky";
    const deniedAssistant = await assistant.prepareSignedUrl("sarlota", { interfaceMode: "voice" });
    assert.equal(deniedAssistant.status, 403);
    assert.equal((await deniedAssistant.json()).error, "Nemáš oprávnění používat asistenta.");
    db.sqlite.prepare("UPDATE users SET active=0,status='disabled' WHERE id=?").run(actor.id);
    globalThis.window.location.pathname = "/pripominky/own-case";
    assert.equal((await assistant.prepareSignedUrl("sarlota", { interfaceMode: "voice" })).status, 401);
  }
  assert.equal(outbound, 0);
});

test("feedback voice remains closed when the detail ownership cannot be read", async t => {
  let outbound = 0, detailReads = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("External network forbidden"); });
  const actor = user("pracovnik"), db = feedbackDatabase(t, actor);
  const unavailable = { prepare(sql) {
    if (/FROM self_repair_cases\b/.test(sql)) { detailReads++; throw new Error("Synthetic feedback database outage"); }
    return db.binding.prepare(sql);
  } };
  const current = await session(actor, { ...db.env, DB_CORE: unavailable });
  const response = await current.signedUrl("/pripominky/own-case");
  assert.equal(response.status, 500);
  assert.equal((await response.json()).code, "elevenlabs_server_error");
  assert.equal(detailReads, 1);
  assert.equal(outbound, 0);
});

function linkedCardDatabase(t, actor) {
  const sqlite = new DatabaseSync(":memory:");
  const schema = readFileSync(new URL("../migrations/modular/core/0003_remaining_core_schema.sql", import.meta.url), "utf8");
  const tables = schema.match(/CREATE TABLE IF NOT EXISTS (?:users|employee_cards)\s*\([\s\S]*?\);/g);
  assert.equal(tables.length, 2);
  sqlite.exec(tables.join("\n"));
  t.after(() => sqlite.close());
  const ownId = `card-${actor.id}`;
  const insert = sqlite.prepare(`INSERT INTO employee_cards
    (id,user_id,first_name,last_name,role,is_hr_only,internal_note,created_at,updated_at)
    VALUES (?,?, 'Synthetic','Employee','admin',?,'PRIVATE CARD CANARY','2026-01-01','2026-01-01')`);
  insert.run(ownId, actor.id, 0);
  insert.run("foreign-card", "foreign-login", 0);
  insert.run("hr-only-card", "no-login", 1);
  const binding = { prepare(sql) {
    const statement = sqlite.prepare(sql);
    let values = [];
    return {
      bind(...bindings) { values = bindings; return this; },
      async first() { return statement.get(...values) || null; },
      async all() { return { success: true, results: statement.all(...values) }; },
      async run() { return { success: true, meta: statement.run(...values) }; }
    };
  } };
  return { ownId, binding };
}

test("actual frontend signed-url builder passes personal pages and linked cards to the real handler", async t => {
  let outbound = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("External network forbidden"); });
  const previousWindow = globalThis.window;
  globalThis.window = { location: { pathname: "/" }, setTimeout, clearTimeout };
  t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
  for (const role of ["pracovnik", "ridic"]) {
    const actor = user(role);
    const db = linkedCardDatabase(t, actor);
    const current = await session(actor, { DB_CORE: db.binding, DB_ARCHIVE: db.binding });
    let requestedUrl;
    const assistant = useElevenLabsAssistant({ fetchJson: async path => {
      requestedUrl = new URL(path, "https://test.invalid");
      return signedUrl({ env: current.env, request: new Request(requestedUrl, { headers: current.headers }) });
    } });
    for (const [route, allowed] of [
      ["/", true],
      ["/dovolena-nemoc/moje-zadosti", true],
      ["/dovolena-nemoc/nova-zadost", true],
      [`/zamestnanci/${encodeURIComponent(actor.id)}`, true],
      [`/zamestnanci/${encodeURIComponent(db.ownId)}`, true],
      ["/zamestnanci/foreign-card", false],
      ["/zamestnanci/hr-only-card", false],
      ["/zamestnanci/missing-card", false],
      [`/zamestnanci/${encodeURIComponent(db.ownId)}/other`, false],
      ["/zamestnanci/%ZZ", false],
      ["/vozovy-park", false],
      ["/trasy-svozu/test", false]
    ]) {
      globalThis.window.location.pathname = route;
      const response = await assistant.prepareSignedUrl("sarlota", { interfaceMode: "voice" });
      assert.equal(requestedUrl.searchParams.get("currentRoute"), route, "The actual page must reach server authorization");
      assert.equal(response.status, allowed ? 503 : 403, `${role}: ${route}`);
      const payload = await response.json();
      if (allowed) assert.equal(payload.code, "ELEVENLABS_AGENT_ID_MISSING", "authorized without contacting a provider");
      else assert.equal(payload.error, "Nemáš oprávnění k vybranému modulu.");
      assert.equal(JSON.stringify(payload).includes("PRIVATE CARD CANARY"), false);
    }
    const withQuery = await current.signedUrl(`/zamestnanci/${encodeURIComponent(db.ownId)}?tab=documents#detail`);
    assert.equal(withQuery.status, 503);
    const suffix = await current.signedUrl(`/zamestnanci/${encodeURIComponent(db.ownId)}/other?tab=documents#detail`);
    assert.equal(suffix.status, 403);
    const noRoute = await signedUrl({ env: current.env, request: new Request("https://test.invalid/api/ai/elevenlabs/signed-url?assistant=sarlota", { headers: current.headers }) });
    assert.equal(noRoute.status, 503, "An omitted route uses the generic root context, not the literal string null");
  }
  assert.equal(outbound, 0);
});

test("linked card authorization remains closed when the card or live directory cannot be verified", async t => {
  let outbound = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("External network forbidden"); });
  const actor = user("pracovnik");
  const db = linkedCardDatabase(t, actor);
  let cardReads = 0;
  const unavailableCard = { prepare(sql) {
    if (/SELECT \* FROM employee_cards WHERE/.test(sql)) { cardReads++; throw new Error("Synthetic card outage"); }
    return db.binding.prepare(sql);
  } };
  const cardSession = await session(actor, { DB_CORE: unavailableCard, DB_ARCHIVE: db.binding });
  assert.equal((await cardSession.signedUrl(`/zamestnanci/${db.ownId}`)).status, 403);
  assert.equal(cardReads, 1);
  const unavailableDirectory = { prepare(sql) {
    if (/FROM users\b/.test(sql)) throw new Error("Synthetic directory outage");
    return db.binding.prepare(sql);
  } };
  const directorySession = await session(actor, { DB_CORE: unavailableDirectory, DB_ARCHIVE: db.binding });
  assert.equal((await directorySession.signedUrl(`/zamestnanci/${db.ownId}`)).status, 503);
  assert.equal(outbound, 0);
});

test("real signed-url endpoint requires absence view, create and approve for their registered pages", async t => {
  let outbound = 0;
  t.mock.method(globalThis, "fetch", async () => { outbound++; throw new Error("External network forbidden"); });
  const denied = action => [{ moduleId: "absence", action, allowed: false }];
  const cases = [
    [user("pracovnik", { permissions: denied("create") }), "/dovolena-nemoc/moje-zadosti", true],
    [user("pracovnik", { permissions: denied("create") }), "/dovolena-nemoc/nova-zadost", false],
    [user("pracovnik", { permissions: denied("create") }), "/dovolena-nemoc/rychle-zadani#co-potrebujete", false],
    [user("management", { permissions: denied("view") }), "/dovolena-nemoc/moje-zadosti", false],
    [user("readonly"), "/dovolena-nemoc/nova-zadost", false],
    [user("readonly"), "/dovolena-nemoc/ke-schvaleni", false],
    [user("dispecer"), "/dovolena-nemoc/ke-schvaleni", true],
    [user("dispecer", { permissions: denied("approve") }), "/dovolena-nemoc/ke-schvaleni", false],
    [user("ridic", { permissions: [{ moduleId: "absence", action: "approve", allowed: true }] }), "/dovolena-nemoc/ke-schvaleni", false]
  ];
  for (const [actor, route, allowed] of cases) {
    const response = await (await session(actor)).signedUrl(route);
    assert.equal(response.status, allowed ? 503 : 403, `${actor.role}: ${route}`);
    if (allowed) assert.equal((await response.json()).code, "ELEVENLABS_AGENT_ID_MISSING");
  }
  const noAbsence = await session(user("pracovnik", { permissions: denied("view") }));
  const response = await noAbsence.signedUrl("/dovolena-nemoc/moje-zadosti");
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, "Nemáš oprávnění k vybranému modulu.", "The independently permitted feedback module does not restore absence access");
  assert.equal(outbound, 0);
});
