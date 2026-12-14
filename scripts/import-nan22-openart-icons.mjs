// Deterministic import of the three OpenArt vector originals supplied for NAN-22.
// Original paths stay unchanged. Remove the canvas/tile, make white holes
// transparent, normalize the two theme colours and uniformly frame at 24 px.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { iconDefinitions } from "../src/components/icons/definitions.js";

const root = new URL("../", import.meta.url);
const sha = value => createHash("sha256").update(value).digest("hex");
const manifest = JSON.parse(await readFile(new URL("docs/nan22-openart-icons.json", root), "utf8"));
const definitions = { ...iconDefinitions };
const replacements = new Map();
for (const item of manifest.icons) {
  const source = await readFile(new URL(item.sourceFile, root), "utf8");
  assert.equal(sha(source), item.sourceSha256, `Changed OpenArt original: ${item.name}`);
  assert.match(source, /viewBox="0 0 2048 2048"/);
  assert.ok(!/<(?:image|script|foreignObject|filter|text)\b|\bon\w+=|href=/i.test(source));
  const paths = [...source.matchAll(/<path\b([^>]*)\/?>(?:<\/path>)?/g)].map(([, attrs]) => {
    assert.match(attrs, /transform="translate\(0,0\)"/);
    const data = attrs.match(/\bd="([^"]+)"/)?.[1];
    assert.ok(data && /^[\d\s.,+\-MC Lz]+$/.test(data), "Only recorded absolute path geometry is supported");
    return data;
  });
  const { bounds: [x, y, width, height], outline, accent, removed } = item.integration;
  assert.deepEqual([...outline, ...accent, ...removed].sort((a, b) => a - b), paths.map((_, i) => i));
  const scale = 20 / Math.max(width, height);
  const number = value => Number(value.toFixed(8));
  const transform = `matrix(${number(scale)} 0 0 ${number(scale)} ${number(12 - (x + width / 2) * scale)} ${number(12 - (y + height / 2) * scale)})`;
  const layer = indices => `<g transform="${transform}"><path fill-rule="evenodd" d="${indices.map(i => paths[i]).join(" ")}"/></g>`;
  definitions[item.name] = [layer(outline), layer(accent)];
  replacements.set(item.name, {
    name: item.name, sourceType: "openart-generation", historyId: item.historyId,
    resourceId: item.resourceId, projectId: manifest.projectId, sourceUrl: item.sourceUrl,
    sourceFile: item.sourceFile, sourceSha256: item.sourceSha256,
    svgFile: item.integration.svgFile, transform, foregroundBounds: [x, y, x + width, y + height],
    userApprovedExact: false, approvalStatus: "generation-authorized",
    conversion: "Original SVG paths retained; source canvas and optional key tile removed; white holes use evenodd transparency; theme palette and uniform 20px optical framing. No hand-authored geometry.",
    sourcePathIndices: { outline, accent, removed }, delivery: manifest.delivery
  });
}
await writeFile(new URL("src/components/icons/definitions.js", root),
  "// Generated from recorded OpenArt sources by scripts/trace-openart-icons.mjs and scripts/import-nan22-openart-icons.mjs.\n"
  + "// Sources and explicit vector adjustments: docs/icon-provenance.json. Do not hand-edit.\n"
  + "export const iconDefinitions = Object.freeze(" + JSON.stringify(definitions) + ");\n");
execFileSync(process.execPath, [new URL("scripts/export-icons.mjs", root).pathname], { stdio: "inherit" });
const provenance = JSON.parse(await readFile(new URL("docs/icon-provenance.json", root), "utf8"))
  .filter(item => !replacements.has(item.name));
for (const item of replacements.values()) {
  item.svgSha256 = sha(await readFile(new URL(item.svgFile, root)));
  provenance.push(item);
}
await writeFile(new URL("docs/icon-provenance.json", root), JSON.stringify(provenance, null, 2) + "\n");
console.log(`Imported ${replacements.size} OpenArt vectors with verified source hashes.`);
