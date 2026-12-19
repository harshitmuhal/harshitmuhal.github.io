import { recordDiagnostic } from "./diagnostics.js?v=20261219-2";
import { diagnosticError } from "./diagnostic-event.js?v=20261219-2";

const failed = new Set();
export async function traceRequest(
  operation,
  work,
  { timeoutMs = 30000 } = {}
) {
  const requestId = crypto.randomUUID();
  const start = performance.now();
  recordDiagnostic("request.started", { operation, requestId, timeoutMs });
  try {
    const result = await work();
    if (result?.error) {
      const error = result.error;
      if (Number.isInteger(result.status) && !Number.isInteger(error.status))
        error.status = result.status;
      throw error;
    }
    recordDiagnostic("request.finished", {
      operation,
      requestId,
      durationMs: performance.now() - start,
    });
    if (failed.delete(operation))
      recordDiagnostic("request.recovered", { operation, requestId });
    return result;
  } catch (error) {
    failed.add(operation);
    recordDiagnostic("request.failed", {
      operation,
      requestId,
      ...diagnosticError(error),
      status: error?.status,
      timeoutMs,
      durationMs: performance.now() - start,
    });
    throw error;
  }
}

export async function tracedFetch(
  input,
  options = {},
  fetcher = globalThis.fetch
) {
  let url;
  try {
    url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url
    );
  } catch {
    return fetcher(input, options);
  }
  const operation = url.pathname.startsWith("/rest/v1/rpc/")
    ? url.pathname.slice("/rest/v1/rpc/".length)
    : url.pathname === "/rest/v1/notes"
    ? "note.load"
    : url.pathname === "/auth/v1/user"
    ? "auth.user"
    : url.pathname === "/auth/v1/token"
    ? "auth.refresh"
    : url.pathname === "/auth/v1/logout"
    ? "auth.signout"
    : "auth.request";
  const started = performance.now();
  try {
    const response = await fetcher(input, options);
    // Cross-origin DNS/connect timing is normally redacted unless TAO is enabled.
    const timing = performance
      .getEntriesByName?.(url.href, "resource")
      .findLast((entry) => entry.startTime >= started);
    recordDiagnostic(response.ok ? "transport.finished" : "transport.failed", {
      operation,
      status: response.status,
      durationMs: performance.now() - started,
      timing: timing?.requestStart > 0 ? "available" : "unavailable",
      ...(timing?.requestStart > 0
        ? {
            dnsMs: timing.domainLookupEnd - timing.domainLookupStart,
            connectMs: timing.connectEnd - timing.connectStart,
            ttfbMs: timing.responseStart - timing.requestStart,
          }
        : {}),
    });
    return response;
  } catch (error) {
    recordDiagnostic("transport.failed", {
      operation,
      durationMs: performance.now() - started,
      ...diagnosticError(error),
      timing: "unavailable",
    });
    throw error;
  }
}
