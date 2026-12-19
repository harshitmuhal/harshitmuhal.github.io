import test from "node:test";
import assert from "node:assert/strict";
import {
  recordDiagnostic,
  getDiagnostics,
  formatDiagnostics,
  clearDiagnostics,
} from "../../src/observability/diagnostics.js";
import {
  sanitizeDiagnostic,
  diagnosticError,
} from "../../src/observability/diagnostic-event.js";
import {
  beforeSend,
  posthogConfig,
  publishDiagnostic,
  setTelemetryUser,
} from "../../src/observability/posthog.js";
import {
  traceRequest,
  tracedFetch,
} from "../../src/observability/request-diagnostics.js";

globalThis.NOTES_CONFIG = {
  release: "test",
  posthogToken: "phc_test",
  posthogHost: "https://example.test",
  posthogAssetUrl: "https://example.test/array.js",
  posthogServiceName: "notes-web",
};

const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  },
});

test("diagnostics keeps a bounded ring buffer and formats/clears safely", () => {
  clearDiagnostics();
  assert.equal(getDiagnostics().length, 0);
  assert.match(formatDiagnostics(), /No diagnostic events/);
  for (let index = 0; index < 60; index++) {
    recordDiagnostic("sync.error", {
      code: "NETWORK",
      durationMs: index + 0.6,
      detail: "private title access_token=secret person@example.test",
    });
  }
  const entries = getDiagnostics();
  assert.equal(entries.length, 50);
  assert.equal(entries[0].durationMs, 11);
  assert.equal(entries.at(-1).durationMs, 60);
  assert(!formatDiagnostics().includes("private"));
  assert(!formatDiagnostics().includes("secret"));
  assert(!formatDiagnostics().includes("@"));
  clearDiagnostics();
  assert.equal(getDiagnostics().length, 0);
});

test("strict privacy boundary drops arbitrary payloads, SDK defaults, identities and replay", () => {
  const raw = {
    code: "TIMEOUT",
    operation: "note.load",
    durationMs: 31000,
    title: "Private title",
    detail: "private note",
    email: "private@example.test",
    access_token: "secret",
    $current_url: "https://example.test/admin/#access_token=secret",
    $set: { email: "private@example.test" },
    distinct_id: "supabase-user-id",
  };
  const safe = sanitizeDiagnostic("request.failed", raw);
  assert.equal(safe.operation, "note.load");
  assert.equal(sanitizeDiagnostic("Private user text", raw), null);
  const outgoing = beforeSend({
    event: "notes.request.failed",
    properties: raw,
  });
  assert(!JSON.stringify(outgoing).includes("Private"));
  assert(!JSON.stringify(outgoing).includes("secret"));
  assert(!JSON.stringify(outgoing).includes("supabase-user-id"));
  assert.equal(beforeSend({ event: "$pageview", properties: raw }), null);
  const exception = beforeSend({
    event: "$exception",
    properties: {
      ...raw,
      diagnostic_event: "request.failed",
      $exception_list: [
        {
          value: "private",
          stacktrace: { frames: [{ filename: raw.$current_url }] },
        },
      ],
    },
  });
  assert(!JSON.stringify(exception).includes("private"));
  assert.equal(
    exception.properties.$exception_list[0].value,
    "TIMEOUT: note.load"
  );
  assert.equal(posthogConfig.autocapture, false);
  assert.equal(posthogConfig.disable_session_recording, true);
  assert.equal(posthogConfig.capture_exceptions, false);
  assert.equal(posthogConfig.person_profiles, "identified_only");
  assert.equal(posthogConfig.logs.serviceName, "notes-web");
  assert.equal(posthogConfig.logs.captureConsoleLogs, false);
  const timestamp = new Date();
  const actualShape = beforeSend({
    event: "notes.request.finished",
    properties: raw,
    timestamp,
    uuid: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(actualShape.timestamp, timestamp);
  assert.match(actualShape.properties.token, /^phc_/);
  const error = new Error("private@example.test token=secret");
  error.stack =
    "Error: secret\n at work (https://example.test/notes/src/app.js?access_token=secret:321:4)";
  assert.deepEqual(diagnosticError(error), {
    code: "UNKNOWN",
    component: "app.js",
    line: 321,
    column: 4,
  });
});

test("missing optional telemetry configuration fails closed", () => {
  const configured = globalThis.NOTES_CONFIG;
  globalThis.NOTES_CONFIG = {
    release: configured.release,
    posthogServiceName: configured.posthogServiceName,
  };
  try {
    assert.equal(
      beforeSend({
        event: "notes.request.failed",
        properties: { code: "TIMEOUT", operation: "note.load" },
      }),
      null
    );
  } finally {
    globalThis.NOTES_CONFIG = configured;
  }
});

test("handled request timeouts have endpoint, duration, request correlation and recovery", async () => {
  clearDiagnostics();
  const timeout = Object.assign(new Error("signal timed out: private title"), {
    name: "TimeoutError",
  });

  await assert.rejects(
    traceRequest("note.load", () => {
      throw timeout;
    }),
    /signal timed out/
  );
  let entries = getDiagnostics();
  const started = entries.find((entry) => entry.event === "request.started");
  const failed = entries.find((entry) => entry.event === "request.failed");
  assert.equal(failed.code, "TIMEOUT");
  assert.equal(failed.operation, "note.load");
  assert.equal(failed.timeoutMs, 30000);
  assert.equal(failed.requestId, started.requestId);
  assert(!JSON.stringify(entries).includes("private"));
  await traceRequest("note.load", async () => ({ data: {} }));
  assert(getDiagnostics().some((entry) => entry.event === "request.recovered"));
  await assert.rejects(
    traceRequest("notes_apply", async () => ({
      error: { code: "PT409", message: "private" },
    }))
  );
  assert.equal(getDiagnostics().at(-1).code, "PT409");
});

test("request diagnostics preserve HTTP status so 401 is classified as Auth", async () => {
  clearDiagnostics();
  await assert.rejects(
    traceRequest("notes_get_changes", async () => ({
      data: null,
      status: 401,
      error: {
        code: "42501",
        message: "permission denied for function notes_get_changes",
      },
    }))
  );
  const failed = getDiagnostics().findLast(
    (entry) => entry.event === "request.failed"
  );
  assert.equal(failed.status, 401);
  assert.equal(failed.code, "AUTH");
});

test("transport diagnostics retain status but exclude complete URLs, headers and bodies", async () => {
  clearDiagnostics();
  await tracedFetch(
    "https://example.test/auth/v1/token?refresh_token=secret",
    { body: "private", headers: { authorization: "secret" } },
    async () => ({ ok: false, status: 503 })
  );
  const entry = getDiagnostics().at(-1);
  assert.equal(entry.operation, "auth.refresh");
  assert.equal(entry.status, 503);
  assert.equal(entry.timing, "unavailable");
  assert(!JSON.stringify(entry).includes("secret"));
  assert(!JSON.stringify(entry).includes("example.test"));
});

test("legacy raw descriptions are stripped and persisted diagnostics retain their original release", () => {
  storage.set(
    "hm-notes-diagnostics",
    JSON.stringify([
      {
        event: "sync.error",
        time: "2026-12-17T01:00:00.000Z",
        release: "20261217-1",
        code: "NETWORK",
        detail: "private@example.test access_token=secret",
      },
    ])
  );
  const [entry] = getDiagnostics();
  assert.equal(entry.release, "20261217-1");
  assert.equal(entry.time, "2026-12-17T01:00:00.000Z");
  assert(!JSON.stringify(entry).includes("private"));
  recordDiagnostic("sync.recovered");
  assert(!storage.get("hm-notes-diagnostics").includes("secret"));
  clearDiagnostics();
});

test("telemetry bounds repeated failures and never propagates SDK failures into Notes", async () => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const captured = [];
  const logged = [];
  const rawEvents = [];
  let resets = 0;
  const instance = {
    capture(event, properties) {
      rawEvents.push({ event, properties });
      const clean = beforeSend({ event, properties });
      if (clean) captured.push(clean);
    },
    captureException() {},
    logger: {
      debug(message, attributes) {
        logged.push({ level: "debug", message, attributes });
      },
      info(message, attributes) {
        logged.push({ level: "info", message, attributes });
      },
      error(message, attributes) {
        logged.push({ level: "error", message, attributes });
      },
    },
    reset() {
      resets++;
    },
    identify(id, properties) {
      const clean = beforeSend({
        event: "$identify",
        properties: { distinct_id: id, $set: properties },
      });
      if (clean) captured.push(clean);
    },
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      posthog: {
        init(_token, config) {
          config.loaded(instance);
        },
      },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement() {
        return {};
      },
      head: {
        append(script) {
          script.onload();
        },
      },
    },
  });
  try {
    for (let count = 0; count < 100; count++)
      publishDiagnostic(
        sanitizeDiagnostic("request.failed", {
          operation: "note.load",
          code: "TIMEOUT",
        })
      );
    await Promise.resolve();
    assert.equal(captured.length, 1);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].level, "error");
    assert.equal(logged[0].message, "notes.request.failed");
    assert(!JSON.stringify(logged[0]).includes("private"));
    const first = {
      id: "11111111-1111-4111-8111-111111111111",
      email: "first@example.test",
    };
    const second = {
      id: "22222222-2222-4222-8222-222222222222",
      email: "second@example.test",
    };
    setTelemetryUser(first);
    assert.equal(captured.at(-1).event, "$identify");
    assert.deepEqual(captured.at(-1).properties.$set, { email: first.email });
    const initialResets = resets;
    setTelemetryUser(first);
    assert.equal(resets, initialResets);
    publishDiagnostic(
      sanitizeDiagnostic("request.failed", {
        operation: "note.load",
        code: "TIMEOUT",
      })
    );
    assert.equal(captured.at(-1).properties.distinct_id, first.id);
    assert(!JSON.stringify(captured.at(-1)).includes(first.email));
    const stale = rawEvents.at(-1);
    setTelemetryUser(second);
    assert.deepEqual(captured.at(-1).properties.$set, { email: second.email });
    assert.equal(beforeSend(stale), null);
    assert.equal(
      beforeSend({
        event: "$identify",
        properties: { distinct_id: first.id, $set: { email: first.email } },
      }),
      null
    );
    publishDiagnostic(
      sanitizeDiagnostic("request.finished", { operation: "notes_get_changes" })
    );
    assert.equal(captured.at(-1).properties.distinct_id, second.id);
    setTelemetryUser(null);
    publishDiagnostic(sanitizeDiagnostic("app.ready"));
    assert.notEqual(captured.at(-1).properties.distinct_id, second.id);
    assert.equal(captured.at(-1).properties.$process_person_profile, false);
    instance.capture = () => {
      throw new Error("SDK failure");
    };
    assert.doesNotThrow(() =>
      publishDiagnostic(
        sanitizeDiagnostic("request.failed", {
          operation: "notes_apply",
          code: "NETWORK",
        })
      )
    );
  } finally {
    if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
    else delete globalThis.window;
    if (savedDocument)
      Object.defineProperty(globalThis, "document", savedDocument);
    else delete globalThis.document;
  }
});
