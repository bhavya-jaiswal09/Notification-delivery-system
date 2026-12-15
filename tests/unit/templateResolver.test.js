import { test } from "node:test";
import assert from "node:assert/strict";
import { renderTemplateString, validateTemplateVariables, TemplateVariableError } from "../../src/orchestration/templateResolver.js";

test("renderTemplateString substitutes known variables", () => {
  const result = renderTemplateString("Hello {{name}}, you have {{count}} leads", { name: "Rahul", count: 3 });
  assert.equal(result, "Hello Rahul, you have 3 leads");
});

test("renderTemplateString throws (never renders 'undefined') for a missing variable", () => {
  assert.throws(() => renderTemplateString("Hello {{name}}", {}), TemplateVariableError);
});

test("renderTemplateString returns falsy/empty templates unchanged", () => {
  assert.equal(renderTemplateString(null, {}), null);
  assert.equal(renderTemplateString(undefined, {}), undefined);
});

test("validateTemplateVariables passes when all required variables present with correct type", () => {
  assert.doesNotThrow(() =>
    validateTemplateVariables(
      { lead_name: { type: "string", required: true }, lead_id: { type: "string", required: true } },
      { lead_name: "Rahul", lead_id: "981" }
    )
  );
});

test("validateTemplateVariables throws explicitly when a required variable is missing", () => {
  assert.throws(
    () => validateTemplateVariables({ lead_name: { type: "string", required: true } }, {}),
    TemplateVariableError
  );
});

test("validateTemplateVariables throws when a variable has the wrong type", () => {
  assert.throws(
    () => validateTemplateVariables({ count: { type: "number", required: true } }, { count: "not-a-number" }),
    TemplateVariableError
  );
});

test("validateTemplateVariables allows optional variables to be absent", () => {
  assert.doesNotThrow(() =>
    validateTemplateVariables({ nickname: { type: "string", required: false } }, {})
  );
});
