import test from "node:test";
import assert from "node:assert/strict";
import { databaseError, friendlyError, isTimeoutError } from "./errors.js";

test("HTTP conflict SQLSTATE becomes an actionable application conflict without losing the source", () => {
  const source = { code: "PT409", message: "Note changed on another device" };
  const error = databaseError(source);
  assert.equal(error.code, "P0001");
  assert.equal(error.message, source.message);
  assert.equal(error.cause, source);
});

test("TimeoutError is normalized into a calm retryable network message", () => {
  const timeout = Object.assign(new Error("signal timed out"), {
    name: "TimeoutError",
  });
  assert.equal(isTimeoutError(timeout), true);
  const error = databaseError(timeout);
  assert.equal(error.code, "NETWORK");
  assert.match(error.message, /timed out/i);
  assert.match(error.message, /not been discarded/i);
  assert.match(friendlyError(timeout), /sync will also retry/i);
  assert(!friendlyError(timeout).includes("saved on this device"));
  assert.match(
    friendlyError(
      Object.assign(new Error("network wrapper"), { cause: timeout })
    ),
    /timed out/i
  );
});
