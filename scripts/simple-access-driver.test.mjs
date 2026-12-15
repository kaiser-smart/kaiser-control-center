import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createSessionCookie } from "../functions/_lib/auth.js";
import { hasPermission } from "../src/permissions.js";
import { driverReportContextForUser } from "../functions/_lib/driver-report-context.js";
import { resolveFleetVehiclesForDriver, validateFleetLicensePlate } from "../functions/_lib/fleet-vehicles-store.js";
import { createDriverPartRequest, getDriverPartRequest, listDriverPartRequests } from "../functions/_lib/driver-part-requests-store.js";
import { companyCollectionRouteReadResponse } from "../functions/_lib/collection-route-access.js";
import { buildCollectionRoutesSarlotaContext } from "../functions/_lib/collection-routes-sarlota-context.js";
import { searchRecords } from "../functions/_lib/global-search-store.js";
import { onRequestGet as vehicleList } from "../functions/api/vehicles.js";
import { onRequestGet as userList } from "../functions/api/users.js";
import { onRequestGet as reportContext } from "../functions/api/ai/driver-reports/context.js";
import { onRequestGet as plateLookup } from "../functions/api/driver-reports/license-plate.js";
import { onRequestGet as legacyDriverRun } from "../functions/api/collection-routes/driver-runs/[runId].js";

const driver = { id: "driver-a", name: "Synthetic Driver A", email: "driver-a@example.test", role: "ridic", status: "active", active: true };
const worker = { id: "worker-a", name: "Synthetic Worker A", email: "worker-a@example.test", role: "pracovnik", status: "active", active: true };
const vehicle = (id, assignedDriverId, licensePlate) => ({
  id, vehicleId: id, assignedDriverId, assignedDriverName: "Synthetic Driver",
  licensePlate, model: "Synthetic Truck", brand: "Test", vin: `VIN-${id}`,
  status: "active", source: "fleet_db"
});
const ownVehicle = vehicle("own-truck", driver.id, "1AA 1001");
const foreignVehicle = vehicle("foreign-truck", "driver-b", "1AA 1002");
const unassignedVehicle = { ...vehicle("unassigned-truck", "", "1AA 1003"), assignedDriverName: driver.name };

function fixture(user = driver, vehicles = [ownVehicle, foreignVehicle, unassignedVehicle]) {
  return {
    APP_ENV: "test", AUTH_MODE: "mock", AUTH_SESSION_SECRET: "synthetic-test-secret-only",
    AUTH_USERS_JSON: JSON.stringify([user]),
    SARLOTA_DRIVER_REPORTS_TEST_FLEET_JSON: JSON.stringify({
      provider: "fleet_db", source: "fleet_db", vehicles,
      driverCandidates: [{ ...driver, userId: driver.id }, { id: "driver-b", userId: "driver-b", name: "Synthetic Driver B" }]
    })
  };
}

async function request(env, user, path) {
  const cookie = await createSessionCookie(env, user);
  return new Request(`https://test.example${path}`, { headers: { Cookie: cookie.split(";")[0] } });
}

function sqliteD1(sql) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(sql);
  const prepare = (sql, values = []) => ({
    bind: (...bindings) => prepare(sql, bindings),
    all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
    first: async () => sqlite.prepare(sql).get(...values) || null,
    run: async () => ({ success: true, meta: sqlite.prepare(sql).run(...values) })
  });
  return { sqlite, binding: { prepare, batch: async statements => {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  } } };
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External network forbidden in isolated NAN-22 tests"); };
after(() => { globalThis.fetch = originalFetch; });

test("driver context remains available without company fleet/dashboard access", async () => {
  const env = fixture();
  assert.equal(hasPermission(driver, "fleet", "view"), false);
  assert.equal(hasPermission(driver, "dashboard", "view"), false);
  const result = await driverReportContextForUser(env, driver);
  assert.equal(result.status, 200);
  assert.equal(result.payload.vehiclesVerified, true);
  assert.equal(result.payload.permissions.canViewFleet, false);
  assert.equal(result.payload.permissions.canViewAssignedVehicles, true);
  assert.deepEqual(result.payload.vehicles.map(item => item.id), ["own-truck"]);
  assert.equal(JSON.stringify(result).includes("foreign-truck"), false);
  assert.equal(JSON.stringify(result).includes("unassigned-truck"), false);
});

test("caller-supplied driver identities and matching names do not expand own assigned vehicles", async () => {
  const result = await resolveFleetVehiclesForDriver(fixture(), driver, {
    strictDriverAssignment: false, driverIds: ["driver-b"], driverUserId: "driver-b",
    userId: "driver-b", driverName: driver.name, verifiedDriverNameAssignment: true,
    vehicleId: "foreign-truck", vehicleSelection: "foreign-truck"
  });
  assert.deepEqual(result.candidates.map(item => item.id), ["own-truck"]);
  const noAssignment = await resolveFleetVehiclesForDriver(fixture(driver, [foreignVehicle, unassignedVehicle]), driver, {
    driverIds: ["driver-b"], allowVerifiedDriverNameAssignment: true, driverName: driver.name
  });
  assert.deepEqual(noAssignment.candidates, []);
});

test("plate validation and typo suggestions never reveal another driver's fleet record", async () => {
  const env = fixture();
  const own = await validateFleetLicensePlate(env, "1AA1001", driver);
  assert.equal(own.exact, true);
  assert.equal(own.vehicle.id, "own-truck");
  const foreign = await validateFleetLicensePlate(env, "1AA1002", driver);
  assert.equal(foreign.exact, false);
  assert.equal(foreign.vehicle, null);
  assert.ok(foreign.suggestions.every(item => item.id === "own-truck"));
  assert.equal(JSON.stringify(foreign).includes("VIN-foreign-truck"), false);
  const denied = { ...driver, permissions: [{ moduleId: "driver-reports", action: "create", allowed: false }] };
  await assert.rejects(() => validateFleetLicensePlate(fixture(denied), "1AA1001", denied), error => error.status === 403);
});

test("real APIs deny broad fleet/users reads but retain scoped report context and plate checks", async () => {
  const env = fixture();
  for (const [handler, path] of [[vehicleList, "/api/vehicles"], [userList, "/api/users"]]) {
    const response = await handler({ env, request: await request(env, driver, path) });
    assert.equal(response.status, 403, path);
  }
  const context = await reportContext({ env, request: await request(env, driver, "/api/ai/driver-reports/context") });
  assert.equal(context.status, 200);
  assert.deepEqual((await context.json()).vehicles.map(item => item.id), ["own-truck"]);
  const lookup = await plateLookup({ env, request: await request(env, driver, "/api/driver-reports/license-plate?spz=1AA1002") });
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).exact, false);
  const workerContext = await driverReportContextForUser(fixture(worker), worker);
  assert.equal(workerContext.status, 403);
});

test("creating a report cannot impersonate another driver or substitute an unassigned vehicle", async () => {
  await assert.rejects(() => createDriverPartRequest({}, driver, { driverUserId: "driver-b" }), error => error.code === "driver_part_identity_forbidden");
  const blockedDatabase = { prepare() { throw new Error("No database read or write expected before rejection"); } };
  const env = { ...fixture(), DB_CORE: blockedDatabase, DB_AUDIT: blockedDatabase };
  await assert.rejects(() => createDriverPartRequest(env, driver, {
    vehicleId: "foreign-truck", licensePlate: "1AA1001", defectDescription: "Synthetic defect"
  }), error => error.code === "driver_part_vehicle_forbidden");
  await assert.rejects(() => createDriverPartRequest(env, driver, {
    vehicleId: "foreign-truck", licensePlate: "1AA1002", defectDescription: "Synthetic defect"
  }), error => error.code === "driver_part_license_plate_not_found");
});

test("create-only actors cannot inject service status, verified parts, orders or prices", async () => {
  const schema = ["0023_create_driver_part_requests.sql", "0025_add_mercedes_parts_lookup_fields.sql",
    "modular/core/0001_core_foundation.sql", "modular/audit/0001_audit_foundation.sql"]
    .map(name => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8")).join("\n");
  const db = sqliteD1(`${schema}
    CREATE TABLE users (id TEXT, name TEXT, email TEXT, phone TEXT, role TEXT, status TEXT, active INTEGER,
      department TEXT, position TEXT, manager_id TEXT, manager_name TEXT, permissions_json TEXT, modules_json TEXT,
      allowed_modules_json TEXT, denied_modules_json TEXT, created_at TEXT, updated_at TEXT, last_login_at TEXT);
    CREATE TABLE employee_cards (id TEXT, user_id TEXT, first_name TEXT, last_name TEXT, email TEXT, phone TEXT);
  `);
  try {
    const restrictedManager = { ...driver, role: "management", permissions: [
      { moduleId: "driver-reports", action: "manage", allowed: false },
      { moduleId: "driver-reports", action: "edit", allowed: false }
    ] };
    for (const actor of [driver, restrictedManager]) {
      assert.equal(hasPermission(actor, "driver-reports", "create"), true);
      assert.equal(hasPermission(actor, "driver-reports", "edit"), false);
      const env = { ...fixture(actor), DB_CORE: db.binding, DB_AUDIT: db.binding };
      const created = await createDriverPartRequest(env, actor, {
        licensePlate: "1AA1001", defectDescription: "Synthetic defect", note: "Driver description retained",
        status: "completed", verifiedPart: "FORGED-VERIFIED", partOrderNumber: "FORGED-ORDER",
        oePartNumber: "FORGED-OE", partName: "FORGED-NAME", partVerificationStatus: "verified_manual",
        partIdentificationStatus: "verified_manual", partVerificationSource: "manual",
        partsProviderStatus: "verified", partsProviderId: "FORGED-PROVIDER",
        partLookupResultJson: '{"forged":true}', priceBoostStatus: "completed",
        priceBoostCheckedAt: "2026-01-01", priceBoostResultJson: '{"forged":true}'
      });
      const stored = db.sqlite.prepare("SELECT * FROM driver_part_requests WHERE id = ?").get(created.id);
      assert.equal(stored.status, "waiting_diagnostics");
      assert.equal(stored.driver_user_id, actor.id);
      assert.match(stored.note, /Driver description retained/);
      for (const column of ["verified_part", "part_order_number", "oe_part_number", "part_name", "part_verification_source",
        "part_lookup_result_json", "price_boost_checked_at", "price_boost_result_json"]) assert.equal(stored[column], null, column);
      assert.notEqual(stored.part_verification_status, "verified_manual");
      assert.notEqual(stored.part_identification_status, "verified_manual");
      assert.notEqual(stored.parts_provider_status, "verified");
      assert.notEqual(stored.parts_provider_id, "FORGED-PROVIDER");
      assert.notEqual(stored.price_boost_status, "completed");
    }
  } finally { db.sqlite.close(); }
});

test("report lists apply ownership before the 200-row limit and direct foreign IDs are denied", async () => {
  const db = sqliteD1(`CREATE TABLE driver_part_requests (
    id TEXT PRIMARY KEY, report_id TEXT, driver_user_id TEXT, driver_name TEXT,
    vehicle_name TEXT, license_plate TEXT, status TEXT, reported_at TEXT,
    created_at TEXT, defect_description TEXT
  );`);
  try {
    const insert = db.sqlite.prepare("INSERT INTO driver_part_requests VALUES (?,?,?,?,?,?,?,?,?,?)");
    insert.run("own-report", "R-OWN", driver.id, driver.name, "Synthetic Truck", "1AA1001", "new_report", "2026-01-01", "2026-01-01", "Synthetic defect");
    for (let index = 0; index < 205; index++) {
      insert.run(`foreign-${index}`, `R-${index}`, "driver-b", "Synthetic Driver B", "Synthetic Truck B", "1AA1002", "new_report", "2026-12-01", "2026-12-01", "Synthetic defect");
    }
    const env = { DB_CORE: db.binding, DB_AUDIT: db.binding };
    const rows = await listDriverPartRequests(env, driver);
    assert.deepEqual(rows.map(item => item.id), ["own-report"]);
    await assert.rejects(() => getDriverPartRequest(env, driver, "foreign-0"), error => error.status === 403);
  } finally { db.sqlite.close(); }
});

test("global search does not call sources outside the driver's allowed modules", async () => {
  const called = [];
  const sources = ["fleet", "receivables", "driver-reports"].map(id => ({
    id, title: id, path: "/api/synthetic", key: "items", map: item => item,
    handler: async () => { called.push(id); return Response.json({ items: [{ id, title: "Synthetic result" }], apiStatus: "ready" }); }
  }));
  const result = await searchRecords({ request: new Request("https://test.example/api/search") }, driver, "Synthetic", sources);
  assert.deepEqual(called, ["driver-reports"]);
  assert.deepEqual(result.records.map(item => item.id), ["driver-reports"]);
});

const companyRoutes = [
  "sites.js", "sites/[id].js", "location-issues.js", "import-batches.js", "import-batches/[id].js",
  "import-batches/[id]/rows.js", "import-batches/[id]/issues.js", "vistos/kommunal-preview.js",
  "vistos/kommunal-preview-export.js", "vistos/kommunal-snapshot.js", "vistos/svoz-kaiser-watchdog.js",
  "svozove-trasy/batches.js", "svozove-trasy/routes.js"
];

test("company route imports/sites are denied on direct endpoints for personal roles", async () => {
  for (const user of [driver, worker]) {
    const env = fixture(user);
    for (const path of companyRoutes) {
      const { onRequestGet, onRequestPost } = await import(`../functions/api/collection-routes/${path}`);
      const handler = onRequestGet || onRequestPost;
      const response = await handler({ env, request: await request(env, user, `/api/collection-routes/${path.replace(/\.js$/, "")}`), params: { id: "synthetic" } });
      assert.equal(response.status, 403, `${user.role}: ${path}`);
      if (user.role === "ridic" && !path.includes("kommunal-preview")) assert.equal((await response.json()).code, "collection_route_company_scope_forbidden", path);
    }
  }
  for (const role of ["admin", "management", "kancelar", "dispecer", "garazmistr", "readonly"]) {
    assert.equal(companyCollectionRouteReadResponse({ ...driver, role }), null, `${role}: existing module grant remains authoritative`);
  }
});

test("legacy route IDs disclose only the authenticated driver's run", async () => {
  const db = sqliteD1(`
    CREATE TABLE collection_route_driver_runs (id TEXT PRIMARY KEY, driver_user_id TEXT, driver_name TEXT);
    CREATE TABLE collection_route_driver_stop_events (run_id TEXT, action TEXT, source_row_id TEXT, created_at TEXT);
    CREATE TABLE users (id TEXT, name TEXT, email TEXT, phone TEXT, role TEXT, status TEXT, active INTEGER,
      department TEXT, position TEXT, manager_id TEXT, manager_name TEXT, permissions_json TEXT, modules_json TEXT,
      allowed_modules_json TEXT, denied_modules_json TEXT, created_at TEXT, updated_at TEXT, last_login_at TEXT);
    INSERT INTO collection_route_driver_runs VALUES ('own-run','driver-a','Synthetic Driver A'),('foreign-run','driver-b','Synthetic Driver B');
  `);
  try {
    const env = { ...fixture(), DB_ARCHIVE: db.binding, DB_CORE: db.binding, DB_AUDIT: db.binding };
    for (const [runId, status] of [["own-run", 200], ["foreign-run", 403]]) {
      const response = await legacyDriverRun({ env, request: await request(env, driver, `/api/collection-routes/driver-runs/${runId}`), params: { runId } });
      assert.equal(response.status, status);
      if (status === 403) assert.equal((await response.text()).includes("Synthetic Driver B"), false);
    }
  } finally { db.sqlite.close(); }
});

test("module-wide rules and automation logs are unavailable to personal roles", async () => {
  for (const user of [driver, worker]) {
    const env = fixture(user);
    for (const moduleKey of ["collection-routes", "driver-reports"]) {
      for (const path of ["rules.js", "automation-runs.js", "rules/[id].js", "rules/[id]/audit.js"]) {
        const { onRequestGet } = await import(`../functions/api/modules/[moduleKey]/${path}`);
        const response = await onRequestGet({ env, request: await request(env, user, `/api/modules/${moduleKey}/${path.replace(/\.js$/, "")}`), params: { moduleKey, id: "synthetic-rule" } });
        assert.equal(response.status, 403, `${user.role}: ${moduleKey}/${path}`);
        if (user.role === "ridic") assert.equal((await response.json()).code, "module_administration_scope_forbidden");
      }
    }
  }
});

function routeVoiceOptions(actor, users, overrides = {}) {
  return {
    detailOverride: {
      run: { id: "own-route", driverUserId: actor.id, status: "confirmed", metadata: {} },
      stops: []
    },
    usersOverride: users,
    vehiclesOverride: {}, weatherOverride: {}, newsOverride: {},
    availabilityOverride: [], memoryOverride: { consent: false }, fuelOverride: {},
    ...overrides
  };
}

const dispatcher = (id, extra = {}) => ({
  id, name: `Synthetic ${id}`, role: "dispecer", active: true, status: "active",
  email: `${id}@example.invalid`, phone: `WORK-${id}`, ...extra
});

test("route voice context restores only own manager and authorized dispatch work contacts", async () => {
  const actor = { ...driver, managerId: "supervisor-a" };
  const crew = { ...worker, name: "Assigned Crew", email: "crew-private@example.test", phone: "CREW-PRIVATE-PHONE", managerId: "supervisor-a" };
  const supervisor = dispatcher("supervisor-a", { role: "garazmistr", managerId: "private-upper-manager" });
  const dispatch = dispatcher("dispatch-a", {
    homePhone: "PRIVATE-HOME-PHONE", privateEmail: "PRIVATE-MAIL", address: "PRIVATE-ADDRESS",
    contract: "PRIVATE-CONTRACT", medical: { diagnosis: "PRIVATE-DIAGNOSIS" }, managerId: "private-upper-manager"
  });
  const unrelated = { ...worker, id: "unrelated-a", name: "Private Unrelated Person", email: "unrelated-private@example.test" };
  const availability = [actor, crew, supervisor, dispatch, unrelated].map((person, index) => ({
    employeeId: person.id, availability: index === 3 ? "unavailable" : "vacation",
    label: `PRIVATE-REASON-${index}`, note: `PRIVATE-NOTE-${index}`,
    dateFrom: `2099-01-0${index + 1}`, dateTo: `2099-01-1${index + 1}`
  }));
  const context = await buildCollectionRoutesSarlotaContext(fixture(actor), actor, routeVoiceOptions(actor,
    [actor, crew, supervisor, dispatch, unrelated], {
      detailOverride: {
        run: { id: "own-route", driverUserId: actor.id, status: "confirmed", metadata: { crewUserIds: [actor.id, crew.id] } },
        stops: []
      },
      availabilityOverride: availability
    }));
  assert.equal(context.route.id, "own-route");
  assert.equal(context.route.driverVerified, true);
  assert.deepEqual(context.directory.map(item => item.id).sort(), [actor.id, supervisor.id, dispatch.id].sort());
  const own = context.directory.find(item => item.id === actor.id);
  assert.deepEqual(own.manager, { id: supervisor.id, name: supervisor.name });
  assert.deepEqual(own.availability, { status: "vacation", label: "Dovolená" });
  const contact = context.directory.find(item => item.id === dispatch.id);
  assert.equal(contact.workEmail, dispatch.email);
  assert.equal(contact.workPhone, dispatch.phone);
  assert.equal(contact.manager, null);
  assert.deepEqual(contact.availability, { status: "unavailable", label: "Mimo pracoviště" });
  assert.deepEqual(context.crew.members.map(item => item.id), [actor.id, crew.id]);
  assert.deepEqual(context.absentDispatchers, [{ id: dispatch.id, name: dispatch.name, label: "Mimo pracoviště" }]);
  assert.equal(context.absentDispatchersVerified, true);
  const serialized = JSON.stringify(context);
  for (const secret of [crew.email, crew.phone, unrelated.name, unrelated.email,
    "PRIVATE-", "private-upper-manager", ...availability.flatMap(item => [item.dateFrom, item.dateTo])]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(serialized.includes(crew.name), true, "The assigned crew can still be named.");
});

test("dispatch contacts require current active dispatch role and effective view/manage grants", async () => {
  const grant = action => ({ moduleId: "collection-routes", action, allowed: true });
  const deny = action => ({ moduleId: "collection-routes", action, allowed: false });
  const granted = dispatcher("explicit-dispatch", { role: "dispatcher", modules: ["fleet"], permissions: [grant("view"), grant("manage")] });
  const excluded = [
    dispatcher("deny-view", { permissions: [deny("view")] }),
    dispatcher("deny-manage", { permissions: [deny("manage")] }),
    dispatcher("deny-module", { permissions: [grant("view"), grant("manage")], deniedModules: ["collection-routes"] }),
    dispatcher("limited-modules", { modules: ["fleet"] }),
    dispatcher("view-only", { modules: ["fleet"], allowedModules: ["collection-routes"] }),
    dispatcher("disabled-dispatch", { active: false }),
    dispatcher("disabled-status", { status: "disabled" }),
    dispatcher("other-role-grant", { role: "kancelar", permissions: [grant("view"), grant("manage")] }),
    dispatcher("personal-role-grant", { role: "pracovnik", permissions: [grant("view"), grant("manage")] })
  ];
  const context = await buildCollectionRoutesSarlotaContext({}, driver, routeVoiceOptions(driver, [driver, granted, ...excluded], {
    availabilityOverride: [granted, ...excluded].map(item => ({ employeeId: item.id, availability: "vacation" }))
  }));
  assert.deepEqual(context.directory.map(item => item.id).sort(), [driver.id, granted.id].sort());
  assert.deepEqual(context.absentDispatchers, [{ id: granted.id, name: granted.name, label: "Dovolená" }]);
  for (const item of excluded) assert.equal(JSON.stringify(context).includes(item.id), false, item.id);
});

test("manager contact follows the current directory ID and rejects invalid supervisors", async () => {
  const manager = dispatcher("current-manager", { role: "garazmistr" });
  const staleManager = dispatcher("stale-manager", { role: "garazmistr" });
  const staleActor = { ...driver, managerId: staleManager.id, managerName: "PRIVATE-STALE-NAME" };
  const liveActor = { ...driver, managerId: manager.id };
  const current = await buildCollectionRoutesSarlotaContext({}, staleActor, routeVoiceOptions(staleActor, [liveActor, manager, staleManager]));
  assert.deepEqual(current.directory.map(item => item.id).sort(), [driver.id, manager.id].sort());
  assert.deepEqual(current.directory.find(item => item.id === driver.id).manager, { id: manager.id, name: manager.name });
  assert.equal(JSON.stringify(current).includes(staleManager.id), false);
  assert.equal(JSON.stringify(current).includes(staleActor.managerName), false);
  for (const invalid of [
    { ...manager, role: "pracovnik" },
    { ...manager, active: false },
    { ...manager, status: "disabled" },
    { ...manager, companyId: "other-company" }
  ]) {
    const context = await buildCollectionRoutesSarlotaContext({}, liveActor, routeVoiceOptions(liveActor, [liveActor, invalid]));
    assert.deepEqual(context.directory.map(item => item.id), [driver.id]);
    assert.equal(context.directory[0].manager, null);
    assert.equal(context.absentDispatchersVerified, false);
  }
});

test("operational contacts preserve explicit company scope and do not infer missing membership", async () => {
  const actor = { ...driver, companyId: "company-a", managerId: "foreign-manager" };
  const matching = dispatcher("matching-dispatch", { companyIds: ["company-a", "company-b"] });
  const foreign = dispatcher("foreign-dispatch", { companyId: "company-b" });
  const unknown = dispatcher("unknown-company");
  const foreignManager = dispatcher("foreign-manager", { companyId: "company-b", role: "management" });
  const context = await buildCollectionRoutesSarlotaContext({}, actor, routeVoiceOptions(actor, [actor, matching, foreign, unknown, foreignManager]));
  assert.deepEqual(context.directory.map(item => item.id).sort(), [actor.id, matching.id].sort());
  assert.equal(context.directory.find(item => item.id === actor.id).manager, null);
  assert.equal(context.absentDispatchersVerified, true);
  assert.deepEqual(context.absentDispatchers, []);
  for (const item of [foreign, unknown, foreignManager]) assert.equal(JSON.stringify(context).includes(item.id), false);
  const legacy = await buildCollectionRoutesSarlotaContext({}, driver, routeVoiceOptions(driver, [driver, unknown, matching]));
  assert.deepEqual(legacy.directory.map(item => item.id).sort(), [driver.id, unknown.id].sort());
});

test("availability failures keep contacts but never claim dispatch is at work", async () => {
  const dispatch = dispatcher("known-dispatch");
  for (const availabilityOverride of [null, {}, [{ employeeId: dispatch.id, availability: "PRIVATE-DIAGNOSIS", label: "PRIVATE-REASON" }]]) {
    const context = await buildCollectionRoutesSarlotaContext({}, driver, routeVoiceOptions(driver, [driver, dispatch], { availabilityOverride }));
    assert.equal(context.absentDispatchersVerified, false);
    assert.deepEqual(context.absentDispatchers, []);
    assert.deepEqual(context.directory.find(item => item.id === dispatch.id).availability, { status: "unknown", label: "Dostupnost neověřena" });
    assert.equal(JSON.stringify(context).includes("PRIVATE-"), false);
  }
  const failedDb = { prepare() { throw new Error("Synthetic availability outage"); } };
  const outage = await buildCollectionRoutesSarlotaContext({ DB_CORE: failedDb }, driver,
    routeVoiceOptions(driver, [driver, dispatch], { availabilityOverride: undefined }));
  assert.equal(outage.absentDispatchersVerified, false);
  assert.ok(outage.directory.every(item => item.availability.status === "unknown"));
  const malformedDb = { prepare() { return { bind() { return this; }, async all() { return { success: false }; } }; } };
  const malformed = await buildCollectionRoutesSarlotaContext({ DB_CORE: malformedDb }, driver,
    routeVoiceOptions(driver, [driver, dispatch], { availabilityOverride: undefined }));
  assert.equal(malformed.absentDispatchersVerified, false);
  assert.ok(malformed.directory.every(item => item.availability.status === "unknown"));
});

test("a missing canonical actor cannot trigger unscoped HR availability reads", async () => {
  const forbiddenDb = { prepare() { assert.fail("Missing actor must not query availability without scoped IDs"); } };
  const context = await buildCollectionRoutesSarlotaContext({ DB_CORE: forbiddenDb }, driver,
    routeVoiceOptions(driver, [dispatcher("unrelated-dispatch")], { availabilityOverride: undefined }));
  assert.deepEqual(context.directory, []);
  assert.deepEqual(context.absentDispatchers, []);
  assert.equal(context.absentDispatchersVerified, false);
});

test("availability SQL scopes actor manager and dispatch before its record limit", async () => {
  const db = sqliteD1(`CREATE TABLE absence_requests (
    employee_id TEXT, type TEXT, date_from TEXT, date_to TEXT, status TEXT, created_at TEXT
  );`);
  try {
    const insert = db.sqlite.prepare("INSERT INTO absence_requests VALUES (?, ?, '2026-12-01', '2026-12-31', 'approved', ?)");
    for (let index = 0; index < 305; index++) insert.run(`private-unrelated-${index}`, "sick", "2026-01-01");
    const manager = dispatcher("sql-manager", { role: "garazmistr" });
    const dispatch = dispatcher("sql-dispatch");
    const actor = { ...driver, managerId: manager.id };
    insert.run(dispatch.id, "sick", "2026-12-13");
    const queries = [];
    const binding = { prepare(sql) {
      const statement = db.binding.prepare(sql);
      return { bind(...values) { queries.push({ sql, values }); return statement.bind(...values); } };
    } };
    const context = await buildCollectionRoutesSarlotaContext({ DB_CORE: binding }, actor,
      routeVoiceOptions(actor, [actor, manager, dispatch], { availabilityOverride: undefined, date: "2026-12-14" }));
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /lower\(employee_id\) IN[\s\S]*LIMIT 300/);
    assert.deepEqual(JSON.parse(queries[0].values[2]).sort(), [actor.id, manager.id, dispatch.id].sort());
    assert.equal(context.absentDispatchersVerified, true);
    assert.deepEqual(context.absentDispatchers, [{ id: dispatch.id, name: dispatch.name, label: "Mimo pracoviště" }]);
    assert.equal(JSON.stringify(context).includes("private-unrelated"), false);
    assert.equal(JSON.stringify(context).includes("2026-12-01"), false);
    assert.equal(JSON.stringify(context).includes("2026-12-31"), false);
  } finally { db.sqlite.close(); }
});

test("admin and management TEST simulations inherit only the driver's operational contacts", async () => {
  const actor = { ...driver, companyId: "company-a" };
  const dispatch = dispatcher("simulation-dispatch", { companyId: "company-a" });
  const unrelated = dispatcher("foreign-admin-dispatch", { companyId: "company-b" });
  for (const role of ["admin", "management"]) {
    const tester = { id: `tester-${role}`, name: "Synthetic Tester", role, active: true, companyId: "company-b" };
    const options = routeVoiceOptions(actor, [actor, dispatch, tester, unrelated], {
      scope: "test", simulatedUser: actor,
      availabilityOverride: [{ employeeId: dispatch.id, availability: "vacation" }]
    });
    const context = await buildCollectionRoutesSarlotaContext({}, tester, options);
    assert.equal(context.simulation.active, true);
    assert.deepEqual(context.directory.map(item => item.id).sort(), [actor.id, dispatch.id].sort());
    assert.equal(context.absentDispatchersVerified, true);
    assert.deepEqual(context.absentDispatchers.map(item => item.id), [dispatch.id]);
    assert.equal(JSON.stringify(context).includes(unrelated.id), false);
    await assert.rejects(() => buildCollectionRoutesSarlotaContext({}, tester, { ...options, scope: "production" }), error => error.status === 403);
    await assert.rejects(() => buildCollectionRoutesSarlotaContext({}, tester, { ...options, simulatedUser: null }), error => error.status === 403);
  }
  const deniedDriver = { ...actor, permissions: [{ moduleId: "collection-routes", action: "view", allowed: false }] };
  await assert.rejects(() => buildCollectionRoutesSarlotaContext({}, deniedDriver, routeVoiceOptions(deniedDriver, [deniedDriver, dispatch])), error => error.status === 403);
  const deniedTester = { id: "denied-tester", name: "Denied Tester", role: "management", active: true, permissions: [{ moduleId: "collection-routes", action: "manage", allowed: false }] };
  await assert.rejects(() => buildCollectionRoutesSarlotaContext({}, deniedTester, routeVoiceOptions(actor, [actor, dispatch], {
    scope: "test", simulatedUser: actor
  })), error => error.status === 403);
});
