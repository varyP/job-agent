import test from "node:test";
import assert from "node:assert/strict";
import { parseAriaSnapshot } from "./a11y.js";

const LEVER_LIKE_SNAPSHOT = `
- region "Application form":
  - heading "Submit your application" [level=4]
  - textbox "Full name✱"
  - textbox "Email✱"
  - combobox "Current location"
  - radio "Yes" [checked]
  - radio "No"
  - checkbox "I agree" [disabled]
  - button "Submit application"
  - text: Some helper copy
`;

test("parseAriaSnapshot extracts form roles with names", () => {
  const fields = parseAriaSnapshot(LEVER_LIKE_SNAPSHOT);
  const byRole = (role: string) => fields.filter((f) => f.role === role);

  assert.equal(byRole("textbox").length, 2);
  assert.equal(byRole("combobox").length, 1);
  assert.equal(byRole("radio").length, 2);
  assert.equal(byRole("button").length, 1);
  assert.equal(byRole("checkbox").length, 1);
});

test("parseAriaSnapshot flags required, checked, and disabled state", () => {
  const fields = parseAriaSnapshot(LEVER_LIKE_SNAPSHOT);
  const fullName = fields.find((f) => f.name.startsWith("Full name"));
  assert.ok(fullName);
  assert.equal(fullName.required, true);

  const yes = fields.find((f) => f.role === "radio" && f.name === "Yes");
  assert.ok(yes);
  assert.equal(yes.checked, true);

  const agree = fields.find((f) => f.role === "checkbox");
  assert.ok(agree);
  assert.equal(agree.disabled, true);
});

test("parseAriaSnapshot ignores non-field roles and bad input", () => {
  const fields = parseAriaSnapshot(LEVER_LIKE_SNAPSHOT);
  assert.ok(!fields.some((f) => (f.role as string) === "heading"));
  assert.deepEqual(parseAriaSnapshot("not: [valid"), []);
  assert.deepEqual(parseAriaSnapshot(""), []);
});
