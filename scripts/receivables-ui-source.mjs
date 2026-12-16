import { createHash } from "node:crypto";

// Reviewable source transport for the tested receivables UI and customer directory.
// Keep both whole-file hashes pinned. Any unrelated app edit requires an
// explicitly reviewed rebase of this patch, never fuzzy or partial application.
export const RECEIVABLES_UI_SOURCE_VERSION = "receivables-finance-vistos-nan22-kai25-ui-20261215-v10";
export const RECEIVABLES_UI_BASE_SHA256 = "2bcd97d921c673637926258a435249bc1155aff0daaeb5b6c407c5e8473bc929";
export const RECEIVABLES_UI_TARGET_SHA256 = "f710fe76aa7688c3b00f792e22d187e2b51523ca0744350a550cb22bf351d059";
export const RECEIVABLES_UI_PATCH_URL = new URL("../patches/receivables-current-finance.patch", import.meta.url);

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fail(message) {
  throw new Error(`${RECEIVABLES_UI_SOURCE_VERSION}: ${message}`);
}

function applyExactHunks(source, patch) {
  if (typeof patch !== "string" || !patch.endsWith("\n")) fail("missing or incomplete unified patch");
  const lines = patch.split("\n");
  lines.pop();
  if (lines[0] !== "diff --git a/src/app.js b/src/app.js"
    || !/^index [a-f0-9]+\.\.[a-f0-9]+ 100644$/.test(lines[1] || "")
    || lines[2] !== "--- a/src/app.js" || lines[3] !== "+++ b/src/app.js") {
    fail("patch must contain only the expected src/app.js file");
  }
  const original = source.split("\n");
  const output = [];
  let cursor = 0;
  let index = 4;
  let hunks = 0;
  while (index < lines.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*$/.exec(lines[index++]);
    if (!header) fail("invalid hunk header");
    const oldCount = Number(header[2] ?? 1);
    const newCount = Number(header[4] ?? 1);
    const start = Number(header[1]) - (oldCount ? 1 : 0);
    const newStart = Number(header[3]) - (newCount ? 1 : 0);
    if (start < cursor || start > original.length) fail("overlapping or out-of-range hunk");
    output.push(...original.slice(cursor, start));
    cursor = start;
    if (newStart !== output.length) fail("new hunk position does not match exact source");
    let consumed = 0;
    let produced = 0;
    while (index < lines.length && !lines[index].startsWith("@@ ")) {
      const line = lines[index++];
      const kind = line[0];
      const value = line.slice(1);
      if (![" ", "-", "+"].includes(kind)) fail("unsupported or malformed hunk line");
      if (kind !== "+") {
        if (cursor >= original.length || original[cursor] !== value) fail(`source context mismatch at line ${cursor + 1}`);
        cursor += 1;
        consumed += 1;
      }
      if (kind !== "-") {
        output.push(value);
        produced += 1;
      }
    }
    if (consumed !== oldCount || produced !== newCount) fail("hunk line counts do not match its header");
    hunks += 1;
  }
  if (!hunks) fail("empty source patch");
  output.push(...original.slice(cursor));
  return output.join("\n");
}

// Pure deterministic transformation: no filesystem, network, eval or DOM access.
// Both build and dev server pass the same checked-in source and readable patch.
export function materializeReceivablesUiSource(source, patch) {
  if (typeof source !== "string") fail("source must be UTF-8 text");
  const current = sha256(source);
  if (current === RECEIVABLES_UI_TARGET_SHA256) return source;
  if (current !== RECEIVABLES_UI_BASE_SHA256) fail(`unsupported source SHA-256 ${current}; expected the pinned original or target`);
  const materialized = applyExactHunks(source, patch);
  const actual = sha256(materialized);
  if (actual !== RECEIVABLES_UI_TARGET_SHA256) fail(`materialized source SHA-256 mismatch: ${actual}`);
  return materialized;
}
