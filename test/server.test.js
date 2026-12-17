import assert from "node:assert/strict";
import test from "node:test";

test("meeting code normalization", () => {
  const normalize = (value) =>
    value.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();

  assert.equal(normalize(" ab-c12 3 "), "ABC123");
  assert.equal(normalize("123456789"), "12345678");
});
