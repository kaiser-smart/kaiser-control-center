import assert from "node:assert/strict";
import {
  CUSTOMER_DIRECTORY_ROUTE,
  CUSTOMER_COMPANIES_ROUTE,
  CUSTOMER_CONTACTS_ROUTE,
  CUSTOMER_DASHBOARD_ROUTE,
  getCustomerDirectoryLegacyUrl,
  resolveCustomerDirectoryPath
} from "../src/data/customerDirectoryRoutes.js";
import { VISTOS_MODULE_ROUTE, VISTOS_DASHBOARD_ROUTE } from "../src/data/vistosModuleRoutes.js";
import { modules } from "../src/data/modules.js";

const customerModule = modules.find((item) => item.id === "vistos");
assert.equal(customerModule.title, "Vistos");
assert.equal(customerModule.route, VISTOS_MODULE_ROUTE);
assert.equal(customerModule.dashboardRoute, VISTOS_DASHBOARD_ROUTE);
assert.equal(CUSTOMER_DIRECTORY_ROUTE, "/zakaznici");
assert.equal(CUSTOMER_DASHBOARD_ROUTE, "/zakaznici/dashboard");
assert.equal(CUSTOMER_COMPANIES_ROUTE, "/zakaznici/firmy");
assert.equal(CUSTOMER_CONTACTS_ROUTE, "/zakaznici/kontakty");

for (const [legacy, canonical] of [
  ["/zakaznici/dashboard", "/vistos/dashboard"],
  ["/zakaznici/dashboard/", "/vistos/dashboard"]
]) {
  assert.equal(resolveCustomerDirectoryPath(legacy), canonical);
  for (const basePath of ["", "/", "/kaiser-control-center", "/kaiser-control-center/"]) {
    const prefix = basePath.replace(/\/$/, "");
    const location = {
      pathname: `${prefix}${legacy}`,
      search: "?view=rules&q=Kaiser%20servis&filter=a%2Bb&filter=a+b",
      hash: "#detail%2Fkontakt"
    };
    assert.equal(
      getCustomerDirectoryLegacyUrl(location, basePath),
      `${prefix}${canonical}${location.search}${location.hash}`,
      "Legacy bookmarks must retain every query parameter, fragment and hosting prefix"
    );
  }
}

for (const path of [
  "/zakaznici",
  "/zakaznici/firmy",
  "/zakaznici/kontakty",
  "/vistos",
  "/vistos/dashboard",
  "/vistos/propojeni",
  "/vistos/propojeni/",
  "/vistos/dashboard/detail",
  "/vistos/firmy",
  "/vistos-extra",
  "/api/integrations/vistos/contacts-audit",
  "/api/receivables/vistos/customer-directory-audit"
]) {
  assert.equal(resolveCustomerDirectoryPath(path), path);
  assert.equal(getCustomerDirectoryLegacyUrl({ pathname: path, search: "?keep=1", hash: "#keep" }), null);
}

assert.equal(getCustomerDirectoryLegacyUrl({ pathname: "/vistos" }), null);
assert.equal(getCustomerDirectoryLegacyUrl({ pathname: "/another/vistos" }, "/kaiser-control-center"), null);
assert.equal(getCustomerDirectoryLegacyUrl({ pathname: "/kaiser-control-center-extra/vistos" }, "/kaiser-control-center"), null);
assert.equal(getCustomerDirectoryLegacyUrl({ pathname: "/kaiser-control-center" }, "/kaiser-control-center"), null);
assert.equal(getCustomerDirectoryLegacyUrl(null), null);

console.log("Customer routes: canonical pages, exact legacy aliases, unchanged integration/API paths, hosting prefixes and full query/hash preservation passed.");
