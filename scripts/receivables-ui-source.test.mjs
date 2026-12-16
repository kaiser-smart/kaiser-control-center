import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  materializeReceivablesUiSource, RECEIVABLES_UI_PATCH_URL,
  RECEIVABLES_UI_BASE_SHA256, RECEIVABLES_UI_TARGET_SHA256
} from "./receivables-ui-source.mjs";

const original = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const patch = readFileSync(RECEIVABLES_UI_PATCH_URL, "utf8");
const hash = value => createHash("sha256").update(value, "utf8").digest("hex");

test("the reviewed unified patch materializes the tested finance and customer directory app", () => {
  assert.ok([RECEIVABLES_UI_BASE_SHA256, RECEIVABLES_UI_TARGET_SHA256].includes(hash(original)));
  const target = materializeReceivablesUiSource(original, patch);
  assert.equal(hash(target), RECEIVABLES_UI_TARGET_SHA256);
  assert.match(target, /function formatReceivableCurrencyTotals\(/);
  assert.match(target, /function customerDirectoryPage\(/);
  assert.match(target, /getCustomerDirectoryLegacyUrl\(window.location, basePath\)/);
  if (hash(original) === RECEIVABLES_UI_BASE_SHA256) {
    assert.throws(() => materializeReceivablesUiSource(original, patch.replace('currency = "UNKNOWN"', 'currency = "WRONG"')), /SHA-256 mismatch/);
    assert.throws(() => materializeReceivablesUiSource(original, patch.replace('+function customerDirectoryPage(', '+function changedCustomerDirectoryPage(')), /SHA-256 mismatch/);
  }
});

test("an unrelated or stale source edit is rejected rather than fuzzily patched", () => {
  assert.throws(() => materializeReceivablesUiSource(`${original}\n// unrelated change\n`, patch), /unsupported source SHA-256/);
});

test("the rebased finance source retains the authorized employee-events homepage and lifecycle", () => {
  const target = materializeReceivablesUiSource(original, patch);
  assert.match(target, /import \{ createEmployeeEvents \} from "\.\/components\/EmployeeEvents\.js";/);
  assert.match(target, /\$\{employeeHomeSummary\.markup\(user\)\}\s+\$\{employeeEvents\.markup\(user\)\}\s+<h1 id="module-launcher-title"/);
  assert.match(target, /employeeEvents\.ensure\(user\)/);
  assert.match(target, /employeeEvents\.invalidate\(authState\.user\)/);
  assert.match(target, /if \(path !== "\/"\) employeeEvents\.suspend\(\)/);
  assert.equal((target.match(/employeeEvents\.clear\(\)/g) || []).length, 2);
});

test("an already materialized app is unchanged after a delayed direct source update", () => {
  const target = materializeReceivablesUiSource(original, patch);
  assert.equal(materializeReceivablesUiSource(target, patch), target);
  assert.equal(hash(materializeReceivablesUiSource(target, patch)), RECEIVABLES_UI_TARGET_SHA256);
});
