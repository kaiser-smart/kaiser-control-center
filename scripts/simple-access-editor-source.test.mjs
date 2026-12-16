import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  materializeReceivablesUiSource, RECEIVABLES_UI_PATCH_URL,
  RECEIVABLES_UI_TARGET_SHA256
} from "./receivables-ui-source.mjs";
import {
  materializeEmployeeEditorUiSource, EMPLOYEE_EDITOR_UI_BASE_SHA256,
  EMPLOYEE_EDITOR_UI_TARGET_SHA256
} from "./employee-editor-ui-source.mjs";

const original = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const patch = readFileSync(RECEIVABLES_UI_PATCH_URL, "utf8");
const financeSource = materializeReceivablesUiSource(original, patch);
const hash = value => createHash("sha256").update(value, "utf8").digest("hex");

test("the employee correction follows the unchanged finance step and produces the exact reviewed app", () => {
  assert.equal(EMPLOYEE_EDITOR_UI_BASE_SHA256, RECEIVABLES_UI_TARGET_SHA256);
  assert.equal(hash(financeSource), EMPLOYEE_EDITOR_UI_BASE_SHA256);
  const target = materializeEmployeeEditorUiSource(financeSource);
  assert.equal(hash(target), "7b8914b95da35a585a4270bc66b67c6ed23ed63fb83bc7cf9f15bfbc92e7dcff");
  assert.equal(hash(target), EMPLOYEE_EDITOR_UI_TARGET_SHA256);
  const oldLines = financeSource.split("\n");
  const newLines = target.split("\n");
  const line = oldLines.indexOf('    profile[field.key] = employeeCardFormValue(form, `hrProfile.${field.key}`);');
  assert.notEqual(line, -1);
  assert.deepEqual(newLines.slice(0, line), oldLines.slice(0, line));
  assert.deepEqual(newLines.slice(line, line + 2), [
    '    const input = employeeCardFormField(form, `hrProfile.${field.key}`);',
    '    if (input) profile[field.key] = input.value;'
  ]);
  assert.deepEqual(newLines.slice(line + 2), oldLines.slice(line + 1));
});

test("the employee correction rejects a raw, unrelated, incomplete or duplicated input", () => {
  for (const source of [original, `${financeSource}\n// unrelated change\n`, financeSource.slice(0, -1), financeSource + financeSource]) {
    assert.throws(() => materializeEmployeeEditorUiSource(source), /unsupported source SHA-256/);
  }
  assert.throws(() => materializeEmployeeEditorUiSource(null), /source must be UTF-8 text/);
});

test("a repeated employee correction is rejected rather than silently applied twice", () => {
  const target = materializeEmployeeEditorUiSource(financeSource);
  assert.throws(() => materializeEmployeeEditorUiSource(target), /unsupported source SHA-256/);
});
