// Builds a reviewable, self-contained Cloudflare Browser Run request. This file
// never deploys code, creates a Worker, calls Cloudflare or reads credentials.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadEmployeeEventsBrowserAssets } from "./employee-events-browser-assets.mjs";
import { runEmployeeEventsAppBrowser } from "./employee-events-app-browser.mjs";

export async function buildEmployeeEventsBrowserPackage(rootDist, options = {}) {
  const assets = await loadEmployeeEventsBrowserAssets(rootDist);
  const serialized = JSON.stringify(assets);
  const compressed = gzipSync(serialized, { level: 9 }).toString("base64");
  const code = `async ({ browser }) => {
    try {
      const packed = Uint8Array.from(atob(${JSON.stringify(compressed)}), c => c.charCodeAt(0));
      const unpacked = new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
      const assets = JSON.parse(await new Response(unpacked).text());
      const run = (${runEmployeeEventsAppBrowser.toString()});
      return await run(browser, assets, ${JSON.stringify(options)});
    } finally { await browser.close(); }
  }`;
  const payload = { library: "playwright", timeout: 115_000, code };
  const requestBytes = Buffer.byteLength(JSON.stringify(payload));
  if (requestBytes >= 10 * 1024 * 1024) throw new Error("Browser Run payload exceeds the 10 MiB limit");
  return {
    payload,
    manifest: {
      kind: "isolated-full-application-browser-test",
      deploy: false,
      assetCount: Object.keys(assets).length,
      assetMapSha256: createHash("sha256").update(serialized).digest("hex"),
      requestBytes,
      files: Object.fromEntries(Object.entries(assets).map(([name, asset]) => [name, {
        sha256: createHash("sha256").update(asset.body, asset.base64 ? "base64" : "utf8").digest("hex"),
        bytes: Buffer.byteLength(asset.body, asset.base64 ? "base64" : "utf8")
      }]))
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rootDist = path.resolve(process.env.KAI25_APP_ROOT || "dist");
  const options = process.env.KAI25_BROWSER_OPTIONS ? JSON.parse(process.env.KAI25_BROWSER_OPTIONS) : {};
  process.stdout.write(JSON.stringify(await buildEmployeeEventsBrowserPackage(rootDist, options)));
}
