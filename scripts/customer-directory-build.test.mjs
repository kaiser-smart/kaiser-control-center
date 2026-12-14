import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const manifest = JSON.parse(await readFile(path.join(dist, "route-manifest.json"), "utf8"));
const routes = new Map(manifest.routes.map((entry) => [entry.path, entry]));
const customerPaths = ["/zakaznici", "/zakaznici/firmy", "/zakaznici/kontakty", "/vistos", "/vistos/dashboard"];
const legacyPairs = [["/zakaznici/dashboard", "/vistos/dashboard"]];

for (const route of customerPaths) assert.equal(routes.get(route)?.moduleKey, "vistos", route);
for (const [legacy] of legacyPairs) {
  assert.equal(routes.has(legacy), false, "Compatibility URLs must not become separate monitor targets");
}
assert.equal(routes.get("/vistos/propojeni")?.moduleKey, "integrations");

const rewrites = (await readFile(path.join(dist, "_redirects"), "utf8"))
  .trim().split("\n").map((line) => line.trim().split(/\s+/));
for (const [legacy, canonical] of legacyPairs) {
  for (const source of [legacy, `${legacy}/`]) {
    assert.deepEqual(rewrites.find(([from]) => from === source), [source, `${canonical}/index.html`, "200"]);
  }
}
assert.equal(rewrites.some(([from]) => from.startsWith("/vistos") && from.includes("*")), false,
  "Legacy rewrites must not capture the separate Vistos integration");

for (const route of [...customerPaths, ...legacyPairs.map(([legacy]) => legacy), "/vistos/propojeni"]) {
  const html = await readFile(path.join(dist, route.slice(1), "index.html"), "utf8");
  assert.match(html, /src="src\/app\.js\?v=[^"]+"/, route);
  assert.match(html, /href="src\/customer-directory\.css\?v=[^"]+"/, route);
  assert.match(html, /href="src\/vistos-module\.css\?v=[^"]+"/, route);
  assert.match(html, /rel="manifest"/, route);
}
await readFile(path.join(dist, "src/customer-directory.css"), "utf8");
await readFile(path.join(dist, "src/data/customerDirectoryRoutes.js"), "utf8");

console.log("Customer build: canonical monitor routes, directly loadable legacy pages, exact 200 rewrites, integration separation and versioned stylesheet passed.");
