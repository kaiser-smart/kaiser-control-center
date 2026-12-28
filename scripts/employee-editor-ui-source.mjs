import { createHash } from "node:crypto";

// Apply only the reviewed NAN-22 employee-card serializer correction after
// finance source materialization. A different input or repeat application fails.
export const EMPLOYEE_EDITOR_UI_SOURCE_VERSION = "nan22-employee-editor-kai13-20261228-v2";
export const EMPLOYEE_EDITOR_UI_BASE_SHA256 = "83323b951231f00eaad3e5c1cc95e1d62addf16e3b7fcd1f8a0981540432a1cc";
export const EMPLOYEE_EDITOR_UI_TARGET_SHA256 = "9c6d3e47caf4c84fdc53e3bf6fbc2e32d7cdb205a5342d9be5ec78e09f153506";

const before = '    profile[field.key] = employeeCardFormValue(form, `hrProfile.${field.key}`);\n';
const after = '    const input = employeeCardFormField(form, `hrProfile.${field.key}`);\n'
  + '    if (input) profile[field.key] = input.value;\n';

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fail(message) {
  throw new Error(`${EMPLOYEE_EDITOR_UI_SOURCE_VERSION}: ${message}`);
}

export function materializeEmployeeEditorUiSource(source) {
  if (typeof source !== "string") fail("source must be UTF-8 text");
  const current = sha256(source);
  if (current !== EMPLOYEE_EDITOR_UI_BASE_SHA256) fail(`unsupported source SHA-256 ${current}; expected the pinned finance output`);
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + before.length) !== -1) fail("expected exactly one employee-card serializer line");
  const materialized = source.slice(0, start) + after + source.slice(start + before.length);
  const actual = sha256(materialized);
  if (actual !== EMPLOYEE_EDITOR_UI_TARGET_SHA256) fail(`materialized source SHA-256 mismatch: ${actual}`);
  return materialized;
}
