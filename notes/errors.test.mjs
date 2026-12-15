import test from "node:test";
import assert from "node:assert/strict";
import { databaseError } from "./errors.js";

test("HTTP conflict SQLSTATE becomes an actionable application conflict without losing the source", () => {
  const source = { code: "PT409", message: "Note changed on another device" };
  const error = databaseError(source);
  assert.equal(error.code, "P0001");
  assert.equal(error.message, source.message);
  assert.equal(error.cause, source);
});
