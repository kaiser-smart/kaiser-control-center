import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { CUSTOMER_DIRECTORY_LEGACY_ROUTES } from "../src/data/customerDirectoryRoutes.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");

function verifyDocumentBase(html, filename) {
  const bases = [...html.matchAll(/<base\b[^>]*>/gi)];
  assert.equal(bases.length, 1, `${filename}: exactly one static base element`);
  assert.match(bases[0][0], /\bhref="\/"/, `${filename}: root base is available to the preload scanner`);
  const bootstrap = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(bootstrap && bases[0].index < bootstrap.index, `${filename}: base precedes the first script`);
  assert.doesNotMatch(bootstrap[1], /document\s*\.\s*write\s*\(/, `${filename}: no parser-time base injection`);
  return bootstrap[1];
}

const baseBootstrap = verifyDocumentBase(await readFile(path.join(root, "index.html"), "utf8"), "index.html");
for (const [pageUrl, expectedBase] of [
  ["https://smart-odpady.ai/", "https://smart-odpady.ai/"],
  ["https://smart-odpady.ai/zakaznici/firmy?page=2#detail", "https://smart-odpady.ai/"],
  ["https://smart-odpady.ai/vistos/dashboard/", "https://smart-odpady.ai/"],
  ["https://kaiser-control-center.pages.dev/zakaznici/kontakty", "https://kaiser-control-center.pages.dev/"],
  ["https://example.github.io/", "https://example.github.io/"],
  ["https://example.github.io/kaiser-control-center/", "https://example.github.io/kaiser-control-center/"],
  ["https://example.github.io/kaiser-control-center/zakaznici/firmy?page=2#detail", "https://example.github.io/kaiser-control-center/"]
]) {
  const location = new URL(pageUrl);
  const base = { href: "/" };
  vm.runInNewContext(baseBootstrap, {
    location,
    document: { querySelector(selector) { assert.equal(selector, "base"); return base; } }
  }, { filename: "index.html base bootstrap", timeout: 1000 });
  const resolvedBase = new URL(base.href, pageUrl).href;
  assert.equal(resolvedBase, expectedBase, pageUrl);
  assert.equal(location.href, pageUrl, "Base selection must not change the page URL");
  for (const asset of ["src/app.js", "src/customer-directory.css", "src/employee-editor.css", "manifest.webmanifest", "icons/apple-touch-icon.png"]) {
    assert.equal(new URL(asset, resolvedBase).href, expectedBase + asset, `${pageUrl}: ${asset}`);
  }
}

const manifest = JSON.parse(await readFile(path.join(dist, "manifest.webmanifest"), "utf8"));
assert.equal(manifest.name, "SMART ODPADY");
assert.equal(manifest.short_name, "SMART ODPADY");
assert.equal(manifest.display, "standalone");

// Resolve the installed identity and every icon on both supported hosting bases.
for (const base of ["https://smart-odpady.ai/", "https://example.github.io/kaiser-control-center/"]) {
  const manifestUrl = new URL("manifest.webmanifest", base);
  for (const key of ["id", "start_url", "scope"]) {
    assert.equal(new URL(manifest[key], manifestUrl).href, base, key);
  }
  for (const icon of manifest.icons) {
    assert.ok(new URL(icon.src, manifestUrl).href.startsWith(base));
  }
}

for (const [filename, size] of [
  ["icons/apple-touch-icon.png", 180],
  ["icons/icon-192.png", 192],
  ["icons/icon-512.png", 512]
]) {
  const png = await readFile(path.join(dist, filename));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), size);
  assert.equal(png.readUInt32BE(20), size);
  assert.equal(png[25], 2, "Icon must be opaque RGB, not transparent RGBA");
}

const routeManifest = JSON.parse(await readFile(path.join(dist, "route-manifest.json"), "utf8"));
const routes = [...new Set([
  ...routeManifest.routes.map(route => route.path),
  ...Object.keys(CUSTOMER_DIRECTORY_LEGACY_ROUTES)
])];
const employeeEditorStylesHref = `src/employee-editor.css?v=${encodeURIComponent(routeManifest.build.version)}`;
assert.equal(
  await readFile(path.join(dist, "src/employee-editor.css"), "utf8"),
  await readFile(path.join(root, "src/employee-editor.css"), "utf8"),
  "The employee editor stylesheet must be copied into the production build without changes"
);
for (const route of [...routes, "/404.html"]) {
  const filename = route === "/404.html" ? "404.html" : path.join(route.slice(1), "index.html");
  const html = await readFile(path.join(dist, filename), "utf8");
  assert.equal(verifyDocumentBase(html, filename), baseBootstrap);
  assert.match(html, /rel="manifest" href="manifest\.webmanifest\?v=kaiser-original-2"/);
  assert.match(html, /rel="apple-touch-icon" sizes="180x180" href="icons\/apple-touch-icon\.png\?v=kaiser-original-2"/);
  assert.match(html, /name="apple-mobile-web-app-title" content="SMART ODPADY"/);
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /name="apple-mobile-web-app-status-bar-style" content="default"/);
  assert.ok(html.indexOf("<base href=") < html.indexOf('rel="manifest"'));
  assert.match(html, /src="src\/app\.js\?v=[^"]+"/);
  assert.match(html, /href="src\/styles\.css\?v=[^"]+"/);
  const stylesheetLinks = [...html.matchAll(/<link\b[^>]*href="(src\/employee-editor\.css[^"]*)"[^>]*>/g)];
  assert.equal(stylesheetLinks.length, 1, `${filename}: exactly one employee editor stylesheet`);
  assert.match(stylesheetLinks[0][0], /\brel="stylesheet"/, filename);
  assert.equal(stylesheetLinks[0][1], employeeEditorStylesHref, `${filename}: employee editor CSS uses the current build version`);
}
const headers = await readFile(path.join(dist, "_headers"), "utf8");
assert.match(headers, /\/\*\n  Cache-Control: no-cache/);
assert.match(headers, /\/manifest\.webmanifest\n  Content-Type: application\/manifest\+json/);

async function checkNoOfflineCache(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, item.name);
    if (item.isDirectory()) await checkNoOfflineCache(filename);
    else if (/\.(?:js|html)$/.test(item.name)) {
      assert.doesNotMatch(await readFile(filename, "utf8"), /serviceWorker\s*\.\s*register\s*\(|caches\s*\.\s*open\s*\(/, filename);
    }
  }
}
await checkNoOfflineCache(dist);
console.log(`PWA contract passed: ${routes.length} routes + 404, static document base, deep links and GitHub prefix, same-origin identity, 3 opaque PNGs, metadata, versioned employee editor CSS, revalidation and no offline cache.`);
