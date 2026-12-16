// Public build assets for the isolated KAI-25 browser proof. No environment
// files, server modules, API data, network requests or placeholder assets.
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

const ORIGIN = "https://kai25-test.invalid";
const TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png", ".ico": "image/x-icon", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".avif": "image/avif", ".gif": "image/gif",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject"
});
const TEXT_TYPES = new Set([".html", ".js", ".css", ".webmanifest", ".svg"]);

function localReference(reference, from) {
  const value = reference.trim().replaceAll("&amp;", "&");
  if (!value || value.startsWith("#") || value.startsWith("data:")) return null;
  if (/[\u0000-\u001f\\]/.test(value)) throw new Error(`Unsafe asset reference in ${from}`);
  const url = new URL(value, new URL(from, ORIGIN));
  // External Google Fonts stay external in the original HTML. The browser
  // harness blocks and reports them; the loader never downloads or substitutes.
  return url.origin === ORIGIN ? url.pathname : null;
}

function resourceReferences(source, extension) {
  const references = [];
  if (extension === ".html") {
    for (const tag of source.matchAll(/<(?:script|link|img|source|video)\b[^>]*>/gi)) {
      for (const attribute of tag[0].matchAll(/\b(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
        references.push(attribute[1] ?? attribute[2]);
      }
    }
  }
  if (extension === ".css") {
    for (const match of source.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi)) {
      references.push(match[1] ?? match[2] ?? match[3]);
    }
    for (const match of source.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) {
      references.push(match[1] ?? match[2]);
    }
  }
  if (extension === ".webmanifest") {
    const manifest = JSON.parse(source);
    for (const icon of manifest.icons || []) {
      if (typeof icon.src !== "string") throw new Error("Invalid icon in the built web manifest");
      references.push(icon.src);
    }
  }
  return references;
}

/**
 * Return a plain JSON-serializable map of URL paths to real dist bytes.
 * Text entries: { body, contentType }; binary entries add { base64: true }.
 * Paths exclude query strings. Both "/" and "/index.html" serve the unchanged
 * built index. Missing referenced files and paths escaping dist are errors.
 *
 * The homepage/sidebar's ModuleIcon/SmartIcon render SVG inline from the JS
 * modules, so their artwork is already included. The index supplies the actual
 * Kaiser logo, favicon and manifest references; CSS supplies its small UI SVGs
 * and any referenced local fonts. Unrelated photos, videos and server assets
 * are deliberately outside this asset map. The browser proof reports any
 * additional requested asset as missing instead of returning a fake image.
 */
export async function loadEmployeeEventsBrowserAssets(rootDist) {
  if (typeof rootDist !== "string" || !rootDist.trim()) throw new TypeError("A built dist directory is required");
  const root = await realpath(path.resolve(rootDist));
  if (!(await lstat(root)).isDirectory()) throw new Error("The dist path must be a directory");
  const assets = Object.create(null);

  async function checkedFile(urlPath) {
    const decoded = decodeURIComponent(urlPath);
    if (!decoded.startsWith("/") || /[\u0000-\u001f\\?#]/.test(decoded)
      || decoded.split("/").some(segment => segment === "." || segment === "..")) {
      throw new Error(`Unsafe dist asset path: ${urlPath}`);
    }
    const candidate = path.resolve(root, "." + decoded);
    const actual = await realpath(candidate).catch(error => {
      if (error.code === "ENOENT") throw new Error(`Missing built browser asset: ${urlPath}`);
      throw error;
    });
    const relative = path.relative(root, actual);
    if (relative === "" || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
      throw new Error(`Browser asset escapes dist: ${urlPath}`);
    }
    if (!(await lstat(actual)).isFile()) throw new Error(`Browser asset is not a regular file: ${urlPath}`);
    return actual;
  }

  // A build made with production runtime values must not silently enter the
  // portable fixture. Check JSON without evaluating any frontend module, and
  // never print the rejected values. Rebuild with empty test configuration.
  const runtimePath = "/src/data/runtimeConfig.js";
  const runtimeSource = await readFile(await checkedFile(runtimePath), "utf8");
  const runtimeMatch = runtimeSource.match(/^\s*export\s+const\s+runtimeConfig\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
  if (!runtimeMatch) throw new Error("The built runtime configuration is not the expected static JSON module");
  let runtime;
  try { runtime = JSON.parse(runtimeMatch[1]); }
  catch { throw new Error("The built runtime configuration is not valid static JSON"); }
  if (Object.keys(runtime).some(key => key !== "googleMapsApiKey") || runtime.googleMapsApiKey !== "") {
    throw new Error("The built runtime configuration is non-empty; rebuild the isolated proof without production runtime values");
  }

  async function add(urlPath) {
    if (Object.hasOwn(assets, urlPath)) return;
    const extension = path.posix.extname(urlPath).toLowerCase();
    const contentType = TYPES[extension];
    if (!contentType) throw new Error(`Unsupported browser asset type: ${urlPath}`);
    const bytes = await readFile(await checkedFile(urlPath));
    const text = TEXT_TYPES.has(extension);
    assets[urlPath] = text
      ? { body: bytes.toString("utf8"), contentType }
      : { body: bytes.toString("base64"), contentType, base64: true };
    if (text) {
      for (const reference of resourceReferences(assets[urlPath].body, extension)) {
        const resource = localReference(reference, urlPath);
        if (resource) await add(resource);
      }
    }
  }

  async function addClientSources(directory, urlDirectory) {
    if ((await lstat(directory)).isSymbolicLink()) throw new Error(`Symlinks are not allowed in browser source assets: ${urlDirectory}`);
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      const location = `${urlDirectory}/${encodeURIComponent(entry.name)}`;
      if (entry.isSymbolicLink()) throw new Error(`Symlinks are not allowed in browser source assets: ${location}`);
      if (entry.isDirectory()) await addClientSources(path.join(directory, entry.name), location);
      else if (entry.isFile() && /\.(?:js|css)$/.test(entry.name)) await add(location);
    }
  }

  await add("/index.html");
  await addClientSources(path.join(root, "src"), "/src");
  assets["/"] = assets["/index.html"];
  return assets;
}
