// Run the same full-HP fixture used by the cloud proof with an already installed
// Playwright engine. This entrypoint never downloads or deploys anything.
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadEmployeeEventsBrowserAssets } from "./employee-events-browser-assets.mjs";
import { runEmployeeEventsAppBrowser } from "./employee-events-app-browser.mjs";

const require = createRequire(import.meta.url);
const output = process.env.KAI25_PROOF_OUTPUT ? path.resolve(process.env.KAI25_PROOF_OUTPUT) : null;
const engine = process.env.BROWSER_ENGINE || "chromium";
const testOptions = {
  widths: [320, 375, 768, 1440], roles: ["management", "dispecer", "pracovnik"],
  screenshots: Boolean(output), screenshotWidths: [375, 1440], screenshotRoles: ["management"]
};
const failures = [];
const savedScreenshots = [];
let phase = "setup";
let browser;
let result;

function failed(stage, error) {
  failures.push({ phase: stage, error: error instanceof Error ? error : new Error(String(error)) });
}

function report() {
  return {
    ...(result || {
      scope: "Actual application HP with synthetic HTTP fixtures; execution did not complete",
      productionVerified: false, deployed: false, externalTrafficAllowed: false,
      plannedCases: testOptions.widths.length * testOptions.roles.length, completedCases: 0, cases: []
    }),
    passed: result?.passed === true && failures.length === 0,
    validationPassed: result?.passed === true,
    browserEngine: engine,
    screenshots: savedScreenshots,
    failures: failures.map(({ phase, error }) => ({ phase, name: error.name, message: error.message, stack: error.stack }))
  };
}

try {
  if (!["chromium", "webkit"].includes(engine)) throw new Error("Use chromium or webkit for the isolated HP test");
  const runtime = process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES;
  const candidates = [process.env.PLAYWRIGHT_MODULE_PATH, "playwright", "@playwright/test",
    ...(runtime ? [path.join(runtime, "playwright"), path.join(runtime, "playwright-core")] : [])].filter(Boolean);
  let playwright;
  for (const candidate of candidates) {
    try { const library = require(candidate); if (library[engine]) { playwright = library; break; } } catch { /* Try the next installed runtime. */ }
  }
  if (!playwright) throw new Error("An installed Playwright runtime is required; this test does not download one");
  const assets = await loadEmployeeEventsBrowserAssets(path.resolve(process.env.KAI25_APP_ROOT || "dist"));
  phase = "launch";
  browser = await playwright[engine].launch({ headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
  phase = "validation";
  result = await runEmployeeEventsAppBrowser(browser, assets, testOptions);
  for (const item of result.cases) console.log(`${item.status.toUpperCase()} ${item.role} ${item.width}px (${item.checks.length} checks)${item.error ? `: ${item.error}` : ""}`);
  if (!result.passed) throw new Error(`HP browser validation failed: ${result.completedCases}/${result.plannedCases} cases completed`);
} catch (error) {
  failed(phase, error);
} finally {
  try { await browser?.close(); }
  catch (error) { failed("cleanup", error); }
}

if (output) {
  try {
    await mkdir(output, { recursive: true });
    for (const shot of result?.screenshots || []) {
      try {
        await writeFile(path.join(output, shot.name), Buffer.from(shot.base64, "base64"));
        savedScreenshots.push({ name: shot.name, mimeType: shot.mimeType });
      } catch (error) { failed("screenshot-artifact", error); }
    }
    await writeFile(path.join(output, "kai25-app-browser-results.json"), JSON.stringify(report(), null, 2));
  } catch (error) {
    failed("report-artifact", error);
  }
}

if (failures.length) {
  process.exitCode = 1;
  for (const { phase, error } of failures) console.error(`[KAI-25 ${phase}] ${error.stack || error.message}`);
} else {
  console.log(`PASS ${result.completedCases} full-HP cases with synthetic API fixtures (${engine})`);
}
