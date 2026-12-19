import test from "node:test";
import assert from "node:assert/strict";
import {
  databaseError,
  friendlyError,
  isTimeoutError,
} from "../../src/domain/errors.js";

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

test("HTTP 401 is an authentication interruption while authenticated 42501 remains a grant error", () => {
  const anonymous = databaseError({
    code: "42501",
    status: 401,
    message: "permission denied for function notes_get_changes",
  });
  assert.equal(anonymous.code, "AUTH");
  assert.match(friendlyError(anonymous), /session could not be refreshed/i);

  const grant = databaseError({
    code: "42501",
    status: 403,
    message: "permission denied for function notes_get_changes",
  });
  assert.equal(grant.code, "SCHEMA");
  assert.match(grant.message, /SQL grants/i);
});
