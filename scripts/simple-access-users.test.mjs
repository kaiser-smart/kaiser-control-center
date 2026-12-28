import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { hasPermission, canManageUserAccess, ROLE_LABELS, isFullAccessRole } from "../src/permissions.js";
import { accessScopeVersion, createSessionCookie, currentUser, getUsers } from "../functions/_lib/auth.js";
import { onRequestGet as me } from "../functions/api/me.js";
import { onRequestPost as postUser } from "../functions/api/users.js";
import { onRequestPatch as patchUser } from "../functions/api/users/[id].js";
import { onRequestPatch as disableUser } from "../functions/api/users/[id]/disable.js";
import { onRequestPost as startAuth } from "../functions/api/auth/start.js";
import { onRequestPost as verifyAuth } from "../functions/api/auth/verify.js";

const activeUser = (id, role) => ({ id, name: `Synthetic ${id}`, email: `${id}@example.test`, role, active: true, status: "active" });
function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const name of ["0001_create_users.sql", "0002_add_user_manager.sql"]) sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  const users = Object.keys(ROLE_LABELS).map(role => activeUser(`test-${role}`, role));
  for (const user of users) sqlite.prepare("INSERT INTO users (id,name,email,role,status,active,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?)")
    .run(user.id, user.name, user.email, user.role, user.status, "2026-01-01", "2026-01-01");
  const statement = (sql, values = []) => ({ bind: (...args) => statement(sql, args),
    async first() { return sqlite.prepare(sql).get(...values) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...values) }; },
    async run() { return { success: true, meta: sqlite.prepare(sql).run(...values) }; }
  });
  const env = { DB_CORE: { prepare: sql => statement(sql) }, APP_ENV: "production", AUTH_SESSION_SECRET: "synthetic-session-secret-only" };
  async function context(role, body = {}, targetId = "test-ridic", method = "PATCH") {
    const cookie = await createSessionCookie(env, users.find(user => user.role === role));
    return { env, params: { id: targetId }, request: new Request(`https://test.invalid/api/users/${targetId}`, {
      method, headers: { Cookie: cookie.split(";")[0], "Content-Type": "application/json" }, body: JSON.stringify(body)
    }) };
  }
  return { sqlite, env, users, context };
}

test("only active Admin manages access even with legacy positive or browser role overrides", () => {
  for (const role of Object.keys(ROLE_LABELS)) {
    const user = { ...activeUser("test", role), permissions: [{ moduleId: "users", action: "edit", allowed: true }], allowedModules: ["users"], rolePermissions: { [role]: [{ moduleId: "*", action: "*", allowed: true }] } };
    assert.equal(hasPermission(user, "users", "edit"), role === "admin", role);
    assert.equal(canManageUserAccess(user), role === "admin", role);
    assert.equal(isFullAccessRole(user), role === "admin", role);
  }
  assert.equal(canManageUserAccess({ ...activeUser("admin", "admin"), active: false }), false);
  const manager = { ...activeUser("manager", "management"), permissions: [{ moduleId: "absence", action: "edit", allowed: false }] };
  assert.equal(hasPermission(manager, "absence", "edit"), false);
  assert.equal(hasPermission({ ...manager, deniedModules: ["absence"] }, "absence", "view"), false);
  assert.equal(hasPermission({ ...activeUser("reader", "readonly"), permissions: [{ moduleId: "absence", action: "create", allowed: true }] }, "absence", "create"), false);
  assert.equal(hasPermission({ ...activeUser("reader", "readonly"), permissions: [{ moduleId: "users", action: "view", allowed: true }], allowedModules: ["users"] }, "users", "view"), false);
});

test("personal roles cannot use stored positive grants to enter company modules", () => {
  for (const role of ["ridic", "pracovnik"]) for (const moduleId of ["users", "dashboard", "fleet", "vehicle-tracking", "reports", "jobs", "integrations", "settings"]) {
    const user = { ...activeUser("test", role), permissions: [{ moduleId, action: "view", allowed: true }], allowedModules: [moduleId] };
    assert.equal(hasPermission(user, moduleId, "view"), false, `${role}/${moduleId}`);
  }
  assert.equal(hasPermission(activeUser("unknown", "not-a-role"), "absence", "view"), false);
  assert.equal(hasPermission(activeUser("worker", "pracovnik"), "absence", "create"), true);
});

test("actual contact, create/upsert, role change, permission and disable endpoints reject all non-admin roles without writes", async t => {
  const f = fixture(t);
  for (const role of Object.keys(ROLE_LABELS).filter(role => role !== "admin")) {
    f.sqlite.prepare("UPDATE users SET permissions_json = ? WHERE id = ?").run(JSON.stringify([{ moduleId: "users", action: "edit", allowed: true }]), `test-${role}`);
    const before = f.sqlite.prepare("SELECT * FROM users ORDER BY id").all();
    for (const body of [
      { name: "Unauthorized contact change", email: "unauthorized@example.invalid", phone: "+420000000000" },
      { active: false, status: "disabled" }, { active: true, status: "active" },
      { role: "admin" }, { permissions: [{ moduleId: "*", action: "*", allowed: true }] }, { managerId: "" }
    ]) assert.equal((await patchUser(await f.context(role, body))).status, 403, role);
    assert.equal((await postUser(await f.context(role, { ...activeUser("test-ridic", "admin") }, "test-ridic", "POST"))).status, 403, role);
    assert.equal((await disableUser(await f.context(role))).status, 403, role);
    assert.deepEqual(f.sqlite.prepare("SELECT * FROM users ORDER BY id").all(), before);
  }
});

test("Admin updates directory and supervisor safely; upsert cannot disable/demote own Admin account", async t => {
  const f = fixture(t);
  assert.equal((await patchUser(await f.context("admin", { role: "pracovnik", managerId: "test-dispecer" }))).status, 200);
  assert.equal(f.sqlite.prepare("SELECT role FROM users WHERE id='test-ridic'").get().role, "pracovnik");
  assert.equal(f.sqlite.prepare("SELECT manager_id FROM users WHERE id='test-ridic'").get().manager_id, "test-dispecer");
  assert.equal((await patchUser(await f.context("admin", { managerId: "" }))).status, 200);
  assert.equal(f.sqlite.prepare("SELECT manager_id FROM users WHERE id='test-ridic'").get().manager_id, null);
  for (const managerId of ["missing", "test-pracovnik", "test-ridic"]) assert.equal((await patchUser(await f.context("admin", { managerId }))).status, 400, managerId);
  assert.equal((await patchUser(await f.context("admin", { role: "unknown-role" }))).status, 400);
  for (const payload of [{ role: "management" }, { active: false }, { status: "disabled" }, { active: false, status: "disabled" }]) {
    assert.equal((await patchUser(await f.context("admin", payload, "test-admin"))).status, 400);
    assert.equal((await postUser(await f.context("admin", { id: "test-admin", ...payload }, "test-admin", "POST"))).status, 400);
  }
  assert.equal((await patchUser(await f.context("admin", { managerId: "test-garazmistr" }, "test-dispecer"))).status, 200);
  assert.equal((await patchUser(await f.context("admin", { managerId: "test-dispecer" }, "test-garazmistr"))).status, 400);
});

test("Admin contact-only PATCH preserves legacy cycles, invalid supervisors and access; explicit bad hierarchy stays rejected", async t => {
  const f = fixture(t);
  // Seed pre-existing data directly: the current API must never create these links.
  for (const [id, managerId] of [
    ["test-dispecer", "test-garazmistr"], ["test-garazmistr", "test-dispecer"],
    ["test-management", "test-kancelar"], ["test-kancelar", "test-management"],
    ["test-ridic", "test-pracovnik"]
  ]) f.sqlite.prepare("UPDATE users SET manager_id=?, manager_name=? WHERE id=?").run(managerId, `Legacy ${managerId}`, id);
  const rows = () => f.sqlite.prepare("SELECT * FROM users ORDER BY id").all().map(row => ({ ...row }));
  for (const [targetId, managerId, managerError] of [
    ["test-dispecer", "test-garazmistr", "Vazba nadřízených nesmí tvořit kruh."],
    ["test-ridic", "test-pracovnik", "Vyberte aktivního nadřízeného s vedoucí pracovní rolí."]
  ]) {
    f.sqlite.prepare(`UPDATE users SET department=?, position=?, permissions_json=?,
      modules_json=?, allowed_modules_json=?, denied_modules_json=? WHERE id=?`).run(
      "Legacy team", "Legacy job", JSON.stringify([{ moduleId: "absence", action: "edit", allowed: false }]),
      JSON.stringify(["absence", "feedback"]), JSON.stringify(["absence"]), JSON.stringify(["feedback"]), targetId
    );
    const before = rows();
    const scopeBefore = await accessScopeVersion(await getUsers(f.env));
    const contact = { name: `Updated ${targetId}`, email: `updated-${targetId}@example.invalid`, phone: "+420000000000" };
    const response = await patchUser(await f.context("admin", contact, targetId));
    assert.equal(response.status, 200, targetId);
    const saved = (await response.json()).user;
    assert.deepEqual({ name: saved.name, email: saved.email, phone: saved.phone }, contact);
    assert.equal(saved.managerId, managerId);
    const after = rows();
    assert.deepEqual(after, before.map(row => row.id === targetId
      ? { ...row, ...contact, updated_at: after.find(item => item.id === targetId).updated_at }
      : row));
    assert.equal(await accessScopeVersion(await getUsers(f.env)), scopeBefore);
    for (const [invalidManager, expectedError] of [
      [managerId, managerError], ["test-management", "Vazba nadřízených nesmí tvořit kruh."]
    ]) {
      const rejected = await patchUser(await f.context("admin", { name: "Must not be stored", managerId: invalidManager }, targetId));
      assert.equal(rejected.status, 400, `${targetId}/${invalidManager}`);
      assert.equal((await rejected.json()).error, expectedError);
      assert.deepEqual(rows(), after, "Rejected hierarchy must not change contacts or any other directory field");
    }
  }
});

test("Admin status-only PATCH toggles legacy-invalid accounts without rewriting hierarchy or grants; issued cookies follow current state", async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 14, 12) });
  for (const [id, managerId] of [
    ["test-dispecer", "test-garazmistr"], ["test-garazmistr", "test-dispecer"],
    ["test-ridic", "test-pracovnik"]
  ]) f.sqlite.prepare("UPDATE users SET manager_id=?, manager_name=? WHERE id=?").run(managerId, `Legacy ${managerId}`, id);
  const rows = () => f.sqlite.prepare("SELECT * FROM users ORDER BY id").all().map(row => ({ ...row }));
  for (const targetId of ["test-dispecer", "test-ridic"]) {
    f.sqlite.prepare(`UPDATE users SET phone=?, department=?, position=?, permissions_json=?,
      modules_json=?, allowed_modules_json=?, denied_modules_json=? WHERE id=?`).run(
      "+420000000000", "Legacy team", "Legacy job", JSON.stringify([{ moduleId: "absence", action: "edit", allowed: false }]),
      JSON.stringify(["absence", "feedback"]), JSON.stringify(["absence"]), JSON.stringify(["feedback"]), targetId
    );
    const cookie = await createSessionCookie(f.env, f.users.find(user => user.id === targetId));
    const session = { env: f.env, request: new Request("https://test.invalid/api/me", { headers: { Cookie: cookie.split(";")[0] } }) };
    const initialResponse = await me(session);
    assert.equal(initialResponse.status, 200);
    const initial = await initialResponse.json();
    for (const active of [false, true]) {
      const before = rows();
      const scopeBefore = await accessScopeVersion(await getUsers(f.env));
      t.mock.timers.tick(1000);
      const updatedAt = new Date().toISOString();
      const status = active ? "active" : "disabled";
      const response = await patchUser(await f.context("admin", { active, status }, targetId));
      assert.equal(response.status, 200, `${targetId}/${status}`);
      const saved = (await response.json()).user;
      assert.equal(saved.active, active);
      assert.equal(saved.status, status);
      assert.deepEqual(rows(), before.map(row => row.id === targetId
        ? { ...row, active: Number(active), status, updated_at: updatedAt }
        : row));
      const scopeAfter = await accessScopeVersion(await getUsers(f.env));
      assert.notEqual(scopeAfter, scopeBefore, "Changing login status must invalidate the previous access scope");
      const current = await currentUser(f.env, session.request);
      const identityResponse = await me(session);
      if (!active) {
        assert.equal(current, null);
        assert.equal(identityResponse.status, 401, "The previously issued cookie must not authorize a disabled account");
        assert.deepEqual(await identityResponse.json(), { error: "Nepřihlášeno." });
      } else {
        assert.equal(identityResponse.status, 200);
        const identity = await identityResponse.json();
        assert.equal(current.id, targetId);
        assert.equal(current.accessScopeVersion, scopeAfter);
        assert.equal(identity.user.accessScopeVersion, scopeAfter);
        assert.equal(scopeAfter, initial.user.accessScopeVersion);
        assert.deepEqual(identity, { ...initial, user: { ...initial.user, updatedAt } });
      }
    }
  }
});

test("browser cookies re-read role/disabled status; unavailable directory fails closed without issuing sessions", async t => {
  const f = fixture(t);
  const context = await f.context("admin");
  f.sqlite.prepare("UPDATE users SET role='pracovnik' WHERE id='test-admin'").run();
  assert.equal((await currentUser(f.env, context.request)).role, "pracovnik");
  assert.equal((await patchUser(context)).status, 403);
  f.sqlite.prepare("UPDATE users SET active=0, status='disabled' WHERE id='test-admin'").run();
  assert.equal(await currentUser(f.env, context.request), null);
  f.env.AUTH_USERS_JSON = JSON.stringify([activeUser("test-admin", "admin")]);
  f.env.DB_CORE.prepare = () => { throw new Error("Simulated directory failure"); };
  assert.equal((await me(context)).status, 503);
  assert.equal((await patchUser(context)).status, 503);
  const login = { env: f.env, request: new Request("https://test.invalid/api/auth/verify", { method: "POST", body: JSON.stringify({ identifier: "test-admin@example.test", code: "123456" }) }) };
  const startLogin = { ...login, request: login.request.clone() };
  const denied = await verifyAuth(login);
  assert.equal(denied.status, 503);
  assert.equal(denied.headers.get("set-cookie"), null);
  assert.equal((await startAuth(startLogin)).status, 503);
});

test("cleared authoritative manager/modules do not recover configured grants; scope revision changes for moved reports", async t => {
  const f = fixture(t);
  f.env.AUTH_USERS_JSON = JSON.stringify([{ ...activeUser("test-ridic", "admin"), managerId: "test-dispecer", allowedModules: ["users"], department: "stale" }]);
  const users = await getUsers(f.env);
  const driver = users.find(user => user.id === "test-ridic");
  assert.equal(driver.role, "ridic");
  assert.equal(driver.managerId, "");
  assert.equal(driver.department, "");
  assert.equal(driver.allowedModules, undefined);
  const before = await accessScopeVersion(users);
  assert.equal(await accessScopeVersion([...users].reverse()), before);
  f.sqlite.prepare("UPDATE users SET manager_id='test-dispecer' WHERE id='test-ridic'").run();
  assert.notEqual(await accessScopeVersion(await getUsers(f.env)), before);
  const context = await f.context("dispecer");
  const identity = await (await me(context)).json();
  assert.match(identity.user.accessScopeVersion, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(identity.user).includes("test-ridic"), false);
  f.sqlite.exec("CREATE TABLE employee_cards (id TEXT PRIMARY KEY, user_id TEXT, manager_id TEXT); INSERT INTO employee_cards VALUES ('hr-only-test','hr-only-test','test-dispecer')");
  const hrScope = await (await me(context)).json();
  assert.notEqual(hrScope.user.accessScopeVersion, identity.user.accessScopeVersion);
  f.sqlite.prepare("UPDATE employee_cards SET manager_id='' WHERE id='hr-only-test'").run();
  const moved = await (await me(context)).json();
  assert.notEqual(moved.user.accessScopeVersion, hrScope.user.accessScopeVersion);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE id='hr-only-test'").get().n, 0);
});
