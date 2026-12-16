import { createHash } from "node:crypto";

// Apply only the reviewed NAN-22 employee-card serializer correction after
// finance source materialization. A different input or repeat application fails.
export const EMPLOYEE_EDITOR_UI_SOURCE_VERSION = "nan22-employee-editor-20261216-v1";
export const EMPLOYEE_EDITOR_UI_BASE_SHA256 = "b6c91f8fc5f88ad979e7adc62e8510ecec426bc9016ea3ca51ab3721f02514b5";
export const EMPLOYEE_EDITOR_UI_TARGET_SHA256 = "7b8914b95da35a585a4270bc66b67c6ed23ed63fb83bc7cf9f15bfbc92e7dcff";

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
