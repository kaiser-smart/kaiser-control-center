import assert from "node:assert/strict";
import test from "node:test";
import { createSessionGuard } from "../src/data/sessionGuard.js";

const user = { id: "synthetic-session-user", role: "dispecer", active: true, status: "active", department: "A", managerId: "manager-a", accessScopeVersion: "scope-a" };
function fixture() {
  const listeners = new Map(), timers = new Map(), parts = new Map();
  let nextTimer = 0, changed = 0, ended = 0, payloadUser = { ...user };
  let requestImpl = async () => new Response(JSON.stringify({ user: payloadUser, sessionExpiresAt: Date.now() + 3600000 }));
  const element = () => ({ style: { display: "block" }, inert: false, addEventListener(name, callback) { this[name] = callback; } });
  const root = { ...element(), after() {} };
  const gate = { ...element(), querySelector(key) { if (!parts.has(key)) parts.set(key, element()); return parts.get(key); } };
  const storage = new Map();
  const win = { navigator: { onLine: true }, localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }, location: { reload() { changed++; } },
    setTimeout(callback, ms) { const id = ++nextTimer; timers.set(id, { callback, ms }); return id; }, clearTimeout(id) { timers.delete(id); }, addEventListener(name, callback) { listeners.set(name, callback); } };
  const doc = { cookie: "", visibilityState: "visible", hidden: false, createElement: () => gate, addEventListener(name, callback) { listeners.set(name, callback); } };
  const guard = createSessionGuard({ root, win, doc, getUser: () => user, onEnd: () => ended++, onUserChanged: () => changed++, request: (...args) => requestImpl(...args) });
  guard.authenticated({ user, sessionExpiresAt: Date.now() + 3600000 });
  return { guard, root, gate, timers, listeners, doc, win, setUser(next) { payloadUser = next; }, setRequest(fn) { requestImpl = fn; }, get changed() { return changed; }, get ended() { return ended; } };
}

for (const [field, value] of [["id", "different-user"], ["role", "readonly"], ["department", "B"], ["managerId", "manager-b"], ["accessScopeVersion", "scope-b"], ["permissions", [{ moduleId: "absence", action: "view", allowed: false }]]]) {
  test(`session change in ${field} locks previous data and requests a fresh application`, async () => {
    const f = fixture();
    f.setUser({ ...user, [field]: value });
    assert.equal(await f.guard.check(), false);
    assert.equal(f.changed, 1);
    assert.equal(f.root.style.display, "none");
    assert.equal(f.root.inert, true);
    assert.equal(f.timers.size, 0);
  });
}

test("open page checks current access within 60 seconds and unavailable directory keeps it locked", async () => {
  const f = fixture();
  assert.equal([...f.timers.values()][0].ms, 60000);
  assert.equal(await f.guard.check(), true);
  assert.equal(f.root.inert, false);
  f.setRequest(async () => new Response("{}", { status: 503 }));
  assert.equal(await f.guard.check(), false);
  assert.equal(f.root.inert, true);
  assert.equal(f.root.style.display, "none");
});

test("periodic unchanged-session check leaves the current form visible while waiting", async () => {
  const f = fixture();
  let release;
  f.setRequest(() => new Promise(resolve => { release = resolve; }));
  const checking = f.guard.check({ background: true });
  assert.equal(f.root.style.display, "block");
  assert.equal(f.root.inert, false);
  release(new Response(JSON.stringify({ user, sessionExpiresAt: Date.now() + 3600000 })));
  assert.equal(await checking, true);
  assert.equal(f.changed, 0);
});

test("a delayed session response cannot restore data after logout or revoked account", async () => {
  const f = fixture();
  let release;
  f.setRequest(path => path === "/api/auth/logout" ? Promise.resolve(new Response("{}")) : new Promise(resolve => { release = resolve; }));
  const checking = f.guard.check();
  await f.guard.signOut();
  release(new Response(JSON.stringify({ user, sessionExpiresAt: Date.now() + 3600000 })));
  assert.equal(await checking, false);
  assert.equal(f.root.inert, true);
  assert.equal(f.ended, 1);
});
