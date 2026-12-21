import { createHash } from "node:crypto";

// Apply only the reviewed NAN-22 employee-card serializer correction after
// finance source materialization. A different input or repeat application fails.
export const EMPLOYEE_EDITOR_UI_SOURCE_VERSION = "nan22-employee-editor-20261216-v1";
export const EMPLOYEE_EDITOR_UI_BASE_SHA256 = "29cb88146123f4b2efe2d453fcf97cf147418d6544b4ceb1667d46843a255b49";
export const EMPLOYEE_EDITOR_UI_TARGET_SHA256 = "f6bedbf3737bee4975d2debfd56a7438942d4912015c7cb40a86c8c0d9c55210";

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
