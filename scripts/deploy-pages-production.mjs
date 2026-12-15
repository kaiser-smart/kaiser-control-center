import { checkCloudflare, cloudflareClient, wranglerCommand } from "./pwa-cloudflare.mjs";
import { target, loadRelease, validateLocalRelease, assertLiveBaseline, assertBuildFiles, needsGitFetch, assertSuccessfulDeployment } from "./pwa-release.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PROJECT_NAME = "kaiser-control-center-legacy";
const REQUIRED_BRANCH = "main";
const PROTECTED_COMMITS = [
  {
    sha: "16074246",
    label: "Trasy svozu: automaticky read-only Vistos snapshot"
  },
  {
    sha: "322469e3",
    label: "Trasy svozu: ochrana posledniho platneho snapshotu"
  },
  {
    sha: "1c309113",
    label: "Trasy svozu: internal Pages runner pres token"
  }
];

const args = new Set(process.argv.slice(2));
const checkOnly = args.has("--check-only");
const skipFetch = args.has("--skip-fetch");
const releasePath = process.argv.find(arg => arg.startsWith("--local-release="))?.split("=").slice(1).join("=");
const localRelease = releasePath ? loadRelease(releasePath) : null;
if (localRelease && !checkOnly && !args.has(`--approve-release=${localRelease.head}`)) fail("local release requires explicit approval of the exact commit.");

function run(command, args = [], options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: options.stdio || "pipe",
    env: options.env || process.env
  }).trim();
}

function runVisible(command, args = [], options = {}) {
  execFileSync(command, args, {
    stdio: "inherit",
    env: options.env || process.env
  });
}

function fail(message) {
  console.error(`\nDEPLOY ZASTAVEN: ${message}`);
  process.exit(1);
}

function git(args, options = {}) {
  return run("git", args, options);
}

function assertCleanWorktree() {
  const status = git(["status", "--porcelain"]);
  if (status) {
    fail([
      "repo neni ciste pred produkcnim deployem.",
      "Nejdriv commitni nebo odloz rozpracovane zmeny mimo tento deploy.",
      status
    ].join("\n"));
  }
}

function assertProductionHead() {
  if (needsGitFetch({ localRelease, skipFetch })) {
    runVisible("git", ["fetch", "origin", REQUIRED_BRANCH]);
  }

  const head = git(["rev-parse", "HEAD"]);
  const originMain = localRelease ? null : git(["rev-parse", `origin/${REQUIRED_BRANCH}`]);
  const branch = git(["branch", "--show-current"]);

  if (localRelease) {
    validateLocalRelease(localRelease, {
      head, originMain, branch, version: packageVersion(), clean: true,
      configChanged: Boolean(git(["diff", localRelease.base, "HEAD", "--", "wrangler.toml"]))
    });
    git(["merge-base", "--is-ancestor", localRelease.base, "HEAD"]);
  }
  if (!localRelease && branch !== REQUIRED_BRANCH) {
    fail(`produkce se smi nasazovat jen z vetve ${REQUIRED_BRANCH}; aktualni vetev je ${branch || "detached HEAD"}.`);
  }

  if (!localRelease && head !== originMain) {
    fail([
      `HEAD musi presne odpovidat origin/${REQUIRED_BRANCH}.`,
      `HEAD: ${head}`,
      `origin/${REQUIRED_BRANCH}: ${originMain}`
    ].join("\n"));
  }

  for (const protectedCommit of PROTECTED_COMMITS) {
    try {
      git(["merge-base", "--is-ancestor", protectedCommit.sha, "HEAD"]);
    } catch {
      fail(`nasazovany commit neobsahuje chraneny commit ${protectedCommit.sha} (${protectedCommit.label}).`);
    }
  }

  return { head };
}

function buildDate() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Prague",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date());
}

function packageVersion() {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  return pkg.version;
}

function assertBuiltMeta(head, version) {
  const metaSource = readFileSync("dist/src/data/buildMeta.js", "utf8");
  const routeHtml = readFileSync("dist/trasy-svozu/index.html", "utf8");
  const appSource = readFileSync("dist/src/app.js", "utf8");
  const versionNewsSource = readFileSync("dist/src/components/VersionNewsInfo.js", "utf8");
  const versionInfoSource = readFileSync("dist/src/data/versionInfo.js", "utf8");
  const runtimeConfigSource = readFileSync("dist/src/data/runtimeConfig.js", "utf8");
  const shortHead = head.slice(0, 7);

  if (!metaSource.includes(`"version": "${version}"`)) {
    fail(`buildMeta nema verzi ${version}.`);
  }
  if (!metaSource.includes(`"branch": "${localRelease ? target.branch : REQUIRED_BRANCH}"`)) {
    fail("buildMeta nema branch main.");
  }
  if (!metaSource.includes(`"commit": "${shortHead}"`)) {
    fail(`buildMeta nema commit ${shortHead}.`);
  }
  if (!routeHtml.includes(`src/app.js?v=${version}`) || !routeHtml.includes(`src/styles.css?v=${version}`)) {
    fail(`HTML /trasy-svozu nema asset cache-buster ${version}.`);
  }
  if (!appSource.includes(`./components/VersionNewsInfo.js?v=${version}`)) {
    fail(`app.js nema vnoreny cache-buster ${version} pro novinky.`);
  }
  if (!versionNewsSource.includes(`../data/versionInfo.js?v=${version}`)) {
    fail(`VersionNewsInfo.js nema vnoreny cache-buster ${version}.`);
  }
  if (!versionInfoSource.includes(`./buildMeta.js?v=${version}`)) {
    fail(`versionInfo.js nema vnoreny cache-buster ${version} pro buildMeta.`);
  }
  if (runtimeConfigSource.includes("dataBoxPlusTriagePreview")) {
    fail("produkční runtime stále obsahuje starý pilotní přepínač Datových schránek Plus.");
  }
}

assertCleanWorktree();
const { head } = assertProductionHead();
const version = packageVersion();
const backupDate = localRelease?.buildDate || buildDate();

runVisible("node", ["scripts/check-syntax.mjs"]);
runVisible("npm", ["run", "test:smart-connector"]);
runVisible("node", ["--test", "scripts/theme-settings.test.mjs"]);
runVisible("node", ["scripts/global-search.test.mjs"]);
runVisible("node", ["scripts/version-module-imports.test.mjs"]);
runVisible("node", ["scripts/sarlota-mandatory-reading.test.mjs"]);
runVisible("node", ["scripts/kso-test-mode-contract.test.mjs"]);
runVisible("node", ["scripts/collection-route-source-parser.test.mjs"]);
runVisible("node", ["scripts/collection-daily-routes.test.mjs"]);
runVisible("node", ["scripts/collection-routes-driver-outputs.test.mjs"]);
runVisible("node", ["scripts/collection-routes-admin-tablet-test.test.mjs"]);
runVisible("node", ["scripts/driver-tablet-audio.test.mjs"]);
runVisible("node", ["scripts/driver-tablet-audio-store.test.mjs"]);
runVisible("node", ["scripts/collection-daily-routes-scale.test.mjs"]);
runVisible("node", ["scripts/collection-routes-test-data.test.mjs"]);
runVisible("node", ["scripts/collection-routes-test-store.test.mjs"]);
runVisible("node", ["scripts/collection-routes-readonly-calculator.test.mjs"]);
runVisible("node", ["scripts/collection-routes-here-map-image.test.mjs"]);
runVisible("node", ["scripts/collection-routes-test-incidents.test.mjs"]);
runVisible("node", ["scripts/collection-routes-incident-reminder-runner.test.mjs"]);
runVisible("node", ["scripts/collection-routes-test-ui.test.mjs"]);
runVisible("node", ["scripts/elevenlabs-signed-url-options.test.mjs"]);
runVisible("node", ["scripts/sarlota-collection-route-gps.test.mjs"]);
runVisible("node", ["scripts/collection-routes-sarlota-context.test.mjs"]);
runVisible("node", ["scripts/sarlota-tools-sync-plan.test.mjs"]);
runVisible("node", ["scripts/sarlota-prompt-sync-plan.test.mjs"]);
runVisible("node", ["scripts/sarlota-voice-smoke.test.mjs"]);
runVisible("node", ["scripts/customer-messaging.test.mjs"]);
runVisible("node", ["scripts/vistos-contacts-audit.test.mjs"]);
runVisible("node", ["scripts/vistos-leadhub-profile-sync.test.mjs"]);
runVisible("node", ["scripts/vistos-leadhub-csv.test.mjs"]);
runVisible("node", ["scripts/vistos-leadhub-status-readback.test.mjs"]);
runVisible("node", ["scripts/vistos-leadhub-reliability.test.mjs"]);
runVisible("node", ["scripts/rcs-consent.test.mjs"]);
runVisible("node", ["scripts/rcs-template-assets.test.mjs"]);
runVisible("node", ["scripts/rcs-template-center.test.mjs"]);
runVisible("node", ["scripts/data-box-plus-triage.test.mjs"]);
runVisible("node", ["scripts/data-box-plus-triage-ui.test.mjs"]);
runVisible("node", ["scripts/data-box-plus-compose-save-race.test.mjs"]);
runVisible("node", ["scripts/data-box-plus-workflows.test.mjs"]);
runVisible("node", ["scripts/data-box-plus-sync-runner.test.mjs"]);
// Preserve the existing public browser Maps key in a local production build.
if (localRelease && !process.env.VITE_GOOGLE_MAPS_API_KEY) {
  const config = readFileSync("wrangler.toml", "utf8");
  const value = config.match(/^VITE_GOOGLE_MAPS_API_KEY\s*=\s*"([^"\r\n]+)"/m)?.[1];
  if (!value) fail("Public Maps configuration missing; do not publish a degraded build.");
  process.env.VITE_GOOGLE_MAPS_API_KEY = value;
}
runVisible("node", ["scripts/pwa-release.test.mjs"]);
runVisible("node", ["scripts/pwa-package-integrity.test.mjs"]);
runVisible("node", ["scripts/auth-session.test.mjs"]);
runVisible("npm", ["run", "test:simple-access"]);
runVisible("node", ["scripts/employees-module.test.mjs"]);
runVisible("node", ["scripts/employees-routes.test.mjs"]);
runVisible("node", ["scripts/employee-detail-ui.test.mjs"]);
runVisible("node", ["scripts/absence-modular-databases.test.mjs"]);
runVisible("node", ["scripts/driver-parts-vin-pilot.test.mjs"]);
runVisible("node", ["scripts/build.mjs"], {
  env: {
    ...process.env,
    VITE_APP_BRANCH: localRelease ? target.branch : REQUIRED_BRANCH,
    VITE_APP_COMMIT: head,
    VITE_BACKUP_DATE: backupDate
  }
});
assertBuiltMeta(head, version);
runVisible("node", ["scripts/pwa.test.mjs"]);
if (localRelease) assertBuildFiles(localRelease, "dist");

if (checkOnly) {
  console.log(`Deploy guard OK: ${version} / ${REQUIRED_BRANCH} / ${head.slice(0, 7)} / ${backupDate}`);
  process.exit(0);
}

let productionApi;
if (localRelease) {
  await assertLiveBaseline(localRelease);
  if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_ACCOUNT_ID !== target.account) fail("Wrong Cloudflare account in environment.");
  process.env.CLOUDFLARE_ACCOUNT_ID = target.account;
  productionApi = cloudflareClient();
  await checkCloudflare(localRelease, productionApi);
  await assertLiveBaseline(localRelease);
  assertCleanWorktree();
  if (git(["rev-parse", "HEAD"]) !== head) fail("Source changed during checks.");
}
const [deployCommand, deployArgs] = wranglerCommand([
  "pages",
  "deploy",
  "dist",
  "--project-name",
  PROJECT_NAME,
  "--branch",
  REQUIRED_BRANCH,
  "--commit-dirty=false",
  "--commit-hash", head
]);
if (localRelease) assertBuildFiles(localRelease, "dist");
runVisible(deployCommand, deployArgs);

console.log(`Upload dokoncen, nasleduje overeni: ${version} / ${REQUIRED_BRANCH} / ${head.slice(0, 7)} / ${backupDate}`);

if (localRelease) {
  // Wrangler can refresh/rotate OAuth during upload. Re-read its supported
  // credential interface instead of reusing the pre-upload token.
  const project = await cloudflareClient()("/");
  assertSuccessfulDeployment(project.canonical_deployment, head);
  runVisible("node", ["scripts/pwa-postdeploy.mjs", releasePath]);
  console.log(`Production verified: ${version} / ${head}`);
}
