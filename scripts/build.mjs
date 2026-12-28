import { access, mkdir, readdir, rm, stat, copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMetaModuleSource, resolveBuildMeta } from "./build-meta.mjs";
import { versionModuleImports } from "./version-module-imports.mjs";
import { materializeReceivablesUiSource, RECEIVABLES_UI_PATCH_URL } from "./receivables-ui-source.mjs";
import { materializeEmployeeEditorUiSource } from "./employee-editor-ui-source.mjs";
import { modules } from "../src/data/modules.js";
import { CUSTOMER_DIRECTORY_ROUTE, CUSTOMER_COMPANIES_ROUTE, CUSTOMER_CONTACTS_ROUTE, CUSTOMER_DIRECTORY_LEGACY_ROUTES } from "../src/data/customerDirectoryRoutes.js";
import { selfRepairMonitorRouteCapacity, selfRepairMonitorBatch } from "../functions/_lib/self-repair-monitor-config.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const src = path.join(root, "src");
const publicDir = path.join(root, "public");
const template = await readFile(path.join(root, "index.html"), "utf8");
const buildMeta = await resolveBuildMeta(root);
const buildVersion = buildMeta.version || buildMeta.commit || buildMeta.backupDate || String(Date.now());
const assetVersion = encodeURIComponent(buildVersion);

function runtimeConfigModuleSource(env = process.env) {
  return `export const runtimeConfig = ${JSON.stringify({
    googleMapsApiKey: env.VITE_GOOGLE_MAPS_API_KEY || ""
  }, null, 2)};\n`;
}

function versionedTemplate() {
  return template
    .replace('href="src/styles.css"', `href="src/styles.css?v=${assetVersion}"`)
    .replace('href="src/vistos-workspace.css"', `href="src/vistos-workspace.css?v=${assetVersion}"`)
    .replace('href="src/customer-directory.css"', `href="src/customer-directory.css?v=${assetVersion}"`)
    .replace('href="src/vistos-module.css"', `href="src/vistos-module.css?v=${assetVersion}"`)
    .replace('href="src/employee-editor.css"', `href="src/employee-editor.css?v=${assetVersion}"`)
    .replace('href="src/ui-system-pilot.css"', `href="src/ui-system-pilot.css?v=${assetVersion}"`)
    .replace('href="src/icon-system.css"', `href="src/icon-system.css?v=${assetVersion}"`)
    .replace('href="src/mobile-workspace.css"', `href="src/mobile-workspace.css?v=${assetVersion}"`)
    .replace('src="src/app.js"', `src="src/app.js?v=${assetVersion}"`)
    .replace('src="src/components/CollectionRoutesRecovery.js"', `src="src/components/CollectionRoutesRecovery.js?v=${assetVersion}"`);
}

async function copyDir(from, to) {
  await mkdir(to, { recursive: true });
  const entries = await readdir(from);

  for (const entry of entries) {
    const source = path.join(from, entry);
    const target = path.join(to, entry);
    const info = await stat(source);

    if (info.isDirectory()) {
      await copyDir(source, target);
    } else {
      await copyFile(source, target);
    }
  }
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function versionCopiedModuleImports(directory) {
  const entries = await readdir(directory);

  for (const entry of entries) {
    const filePath = path.join(directory, entry);
    const info = await stat(filePath);

    if (info.isDirectory()) {
      await versionCopiedModuleImports(filePath);
      continue;
    }

    if (!entry.endsWith(".js")) {
      continue;
    }

    const sourceText = await readFile(filePath, "utf8");
    const versionedText = versionModuleImports(sourceText, buildVersion);

    if (versionedText !== sourceText) {
      await writeFile(filePath, versionedText);
    }
  }
}

const fixedRouteEntries = [
  { path: CUSTOMER_DIRECTORY_ROUTE, moduleKey: "vistos", label: "Zákazníci – adresář" },
  { path: CUSTOMER_COMPANIES_ROUTE, moduleKey: "vistos", label: "Zákazníci – seznam firem" },
  { path: CUSTOMER_CONTACTS_ROUTE, moduleKey: "vistos", label: "Zákazníci – seznam kontaktů" },
  { path: "/opravit", moduleKey: "feedback", label: "Opravit" },
  { path: "/pohledavky/uhrady", moduleKey: "receivables", label: "Úhrady" },
  { path: "/vistos/propojeni", moduleKey: "integrations", label: "Propojení Vistos" },
  { path: "/", moduleKey: "dashboard", label: "Hlavní stránka" },
  { path: "/sarlota", moduleKey: "dashboard", label: "Šarlota" },
  { path: "/pripominky", moduleKey: "feedback", label: "Připomínky a chyby" },
  { path: "/dovolena-nemoc/rychle-zadani", moduleKey: "absence", label: "Nepřítomnost" },
  { path: "/dovolena-nemoc/moje-zadosti", moduleKey: "absence", label: "Nepřítomnosti – moje žádosti" },
  { path: "/dovolena-nemoc/nova-zadost", moduleKey: "absence", label: "Nepřítomnosti – nová žádost" },
  { path: "/dovolena-nemoc/ke-schvaleni", moduleKey: "absence", label: "Nepřítomnosti – ke schválení" },
  { path: "/dovolena-nemoc/kalendar", moduleKey: "absence", label: "Nepřítomnosti – kalendář" },
  { path: "/dovolena-nemoc/notifikace", moduleKey: "absence", label: "Nepřítomnosti – notifikace" },
  { path: "/dovolena-nemoc/reporty", moduleKey: "absence", label: "Nepřítomnosti – reporty" },
  { path: "/dovolena-nemoc/pravidla-automatizace", moduleKey: "absence", label: "Nepřítomnosti – pravidla" },
  { path: "/dovolena-nemoc/nastaveni", moduleKey: "absence", label: "Nepřítomnosti – nastavení" },
  { path: "/trasy-svozu/test", moduleKey: "collection-routes", label: "Svozové trasy – TEST řidiče" },
  { path: "/pohledavky/settings", moduleKey: "receivables", label: "Pohledávky – nastavení" },
  { path: "/pohledavky/import", moduleKey: "receivables", label: "Pohledávky – import" },
  { path: "/pohledavky/directory-audit", moduleKey: "receivables", label: "Pohledávky – Vistos Directory audit" },
  // /receivables/* dál obsluhuje wildcard redirect; do 49 route fetchů patří kanonická /pohledavky/settings.
  { path: "/receivables", moduleKey: "receivables", label: "Pohledávky – kompatibilní adresa" }
];
const routeEntryByPath = new Map();

for (const entry of [
  ...fixedRouteEntries,
  ...modules.map((moduleItem) => ({
    path: moduleItem.route,
    moduleKey: moduleItem.id,
    label: moduleItem.title
  })),
  ...modules.filter((moduleItem) => Boolean(moduleItem.dashboardRoute)).map((moduleItem) => ({
    path: moduleItem.dashboardRoute,
    moduleKey: moduleItem.id,
    label: `${moduleItem.title} – dashboard`
  }))
]) {
  if (!routeEntryByPath.has(entry.path)) {
    routeEntryByPath.set(entry.path, entry);
  }
}

const routeEntries = [...routeEntryByPath.values()];
// Keep old bookmarks directly loadable on every static host. Compatibility
// pages are not independent routes for the production health monitor.
const routes = new Set([
  ...routeEntries.map((entry) => entry.path),
  ...Object.keys(CUSTOMER_DIRECTORY_LEGACY_ROUTES)
]);
const monitorBatch = selfRepairMonitorBatch(routeEntries, new Date());
const monitorCapacity = selfRepairMonitorRouteCapacity(Math.min(routeEntries.length,49));

if (!monitorCapacity.ok) {
  throw new Error(
    `Build zastaven: route manifest obsahuje ${monitorCapacity.routeCount} cest, ` +
    `ale hodinový monitor bezpečně podporuje nejvýše ${monitorCapacity.maxRoutes}.`
  );
}

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await copyDir(src, path.join(dist, "src"));
const appOutput = path.join(dist, "src/app.js");
await writeFile(appOutput, materializeEmployeeEditorUiSource(materializeReceivablesUiSource(
  await readFile(appOutput, "utf8"),
  await readFile(RECEIVABLES_UI_PATCH_URL, "utf8")
)));
await writeFile(
  path.join(dist, "src/data/buildMeta.js"),
  buildMetaModuleSource(buildMeta)
);
await writeFile(
  path.join(dist, "src/data/runtimeConfig.js"),
  runtimeConfigModuleSource()
);
await versionCopiedModuleImports(path.join(dist, "src"));
await writeFile(
  path.join(dist, "route-manifest.json"),
  `${JSON.stringify({
    schemaVersion: 2,
    monitor: { batchSize:49, batchCount:monitorBatch.count },
    build: {
      version: buildMeta.version,
      branch: buildMeta.branch,
      commit: buildMeta.commit,
      backupDate: buildMeta.backupDate
    },
    routes: routeEntries
  }, null, 2)}\n`
);
if (await fileExists(publicDir)) {
  await copyDir(publicDir, dist);
}
await writeFile(path.join(dist, "index.html"), versionedTemplate());
await writeFile(path.join(dist, "404.html"), versionedTemplate());
await writeFile(path.join(dist, "_redirects"), [
  // Exact rewrites retain the original URL until the app replaces its pathname,
  // preserving search/hash without capturing /vistos/propojeni or API routes.
  ...Object.entries(CUSTOMER_DIRECTORY_LEGACY_ROUTES).flatMap(([legacy, canonical]) => [
    `${legacy} ${canonical}/index.html 200`,
    `${legacy}/ ${canonical}/index.html 200`
  ]),
  "/sarlota /sarlota/index.html 200",
  "/pripominky/* /index.html 200",
  "/dovolena-nemoc/* /index.html 200",
  "/zamestnanci/* /index.html 200",
  "/vozovy-park/* /index.html 200",
  "/sledovani-vozidel/* /index.html 200",
  "/pohledavky/* /pohledavky/index.html 200",
  "/receivables /pohledavky/index.html 200",
  "/receivables/* /pohledavky/index.html 200"
].join("\n") + "\n");
await writeFile(path.join(dist, "_headers"), [
  "/*",
  "  Cache-Control: no-cache",
  "/manifest.webmanifest",
  "  Content-Type: application/manifest+json; charset=utf-8",
  "  Cache-Control: no-store"
].join("\n") + "\n");

for (const route of routes) {
  if (route === "/") {
    continue;
  }

  const routeDir = path.join(dist, route.replace(/^\/+/, ""));
  await mkdir(routeDir, { recursive: true });
  await writeFile(path.join(routeDir, "index.html"), versionedTemplate());
}

console.log(`Build hotov: ${routes.size} rout, vystup ve slozce dist.`);
