const configuredRelease = globalThis.NOTES_CONFIG?.release;
export const RELEASE =
  typeof configuredRelease === "string" && configuredRelease
    ? configuredRelease
    : "development";
const EVENTS = new Set([
  "request.started",
  "request.finished",
  "request.failed",
  "request.recovered",
  "transport.finished",
  "transport.failed",
  "save.error",
  "sync.status_error",
  "sync.error",
  "sync.updated",
  "sync.recovered",
  "auth.signout",
  "app.error",
  "app.rejection",
  "app.ready",
  "connection.online",
  "connection.offline",
]);
const OPERATIONS = new Set([
  "notes_storage_status",
  "notes_initialize",
  "notes_get_changes",
  "notes_apply",
  "notes_search",
  "note.load",
  "auth.session",
  "auth.user",
  "auth.google",
  "auth.email",
  "auth.signout",
  "auth.refresh",
  "auth.request",
  "database.request",
]);
const CODES = new Set([
  "TIMEOUT",
  "NETWORK",
  "ABORTED",
  "UNKNOWN",
  "SCHEMA",
  "SESSION",
  "STORAGE",
  "AUTH",
  "CONTENT",
  "PROTOCOL",
  "NOT_FOUND",
  "STALE_NOTE",
  "CONFLICT",
  "VALIDATION",
  "PT409",
  "P0001",
  "40001",
  "23505",
  "23503",
  "23514",
  "22023",
  "42501",
  "55000",
  "57014",
  "PGRST301",
  "PGRST302",
  "TypeError",
  "Error",
  "TimeoutError",
  "AbortError",
]);
const COMPONENTS = new Set([
  "app.js",
  "auth.js",
  "login.js",
  "guard.js",
  "sql-repo.js",
  "device-repo.js",
  "notes-manager.js",
  "sync-coordinator.js",
  "content.js",
  "reorder.js",
  "organization.js",
]);

export function sanitizeDiagnostic(event, metadata = {}) {
  if (!EVENTS.has(event)) return null;
  const entry = {
    time: /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(metadata.time || "")
      ? metadata.time
      : new Date().toISOString(),
    event,
    release: /^\d{8}-\d{1,4}$/.test(metadata.release || "")
      ? metadata.release
      : RELEASE,
  };
  if (OPERATIONS.has(metadata.operation)) entry.operation = metadata.operation;
  if (metadata.code)
    entry.code = CODES.has(metadata.code) ? metadata.code : "UNKNOWN";
  for (const name of [
    "durationMs",
    "timeoutMs",
    "dnsMs",
    "connectMs",
    "ttfbMs",
    "transferMs",
  ]) {
    if (Number.isFinite(metadata[name]) && metadata[name] >= 0)
      entry[name] = Math.min(3600000, Math.round(metadata[name]));
  }
  if (
    Number.isInteger(metadata.status) &&
    metadata.status >= 100 &&
    metadata.status <= 599
  )
    entry.status = metadata.status;
  if (typeof metadata.online === "boolean") entry.online = metadata.online;
  if (
    ["Edge", "Chrome", "Firefox", "Safari", "Other"].includes(metadata.browser)
  )
    entry.browser = metadata.browser;
  if (["visible", "hidden"].includes(metadata.visibility))
    entry.visibility = metadata.visibility;
  if (["available", "unavailable"].includes(metadata.timing))
    entry.timing = metadata.timing;
  if (/^[a-f0-9-]{36}$/i.test(metadata.requestId || ""))
    entry.requestId = metadata.requestId;
  if (["local", "global"].includes(metadata.scope))
    entry.scope = metadata.scope;
  if (COMPONENTS.has(metadata.component)) entry.component = metadata.component;
  for (const name of ["line", "column"])
    if (
      Number.isSafeInteger(metadata[name]) &&
      metadata[name] > 0 &&
      metadata[name] < 1000000
    )
      entry[name] = metadata[name];
  return entry;
}

export function diagnosticCode(error) {
  const source = error?.cause || error;
  const status = error?.status || source?.status;
  if (status === 401) return "AUTH";
  const name = source?.name || "";
  const message = String(source?.message || "");
  if (source?.code && CODES.has(source.code) && source.code !== "NETWORK")
    return source.code;
  if (
    name === "TimeoutError" ||
    /signal timed out|timeout|timed out/i.test(message)
  )
    return "TIMEOUT";
  if (name === "AbortError") return "ABORTED";
  if (error?.code && CODES.has(error.code)) return error.code;
  if (name === "TypeError" || /failed to fetch|network|offline/i.test(message))
    return "NETWORK";
  return "UNKNOWN";
}

export function diagnosticError(error) {
  const source = error?.cause || error;
  const frames = String(source?.stack || "")
    .split("\n")
    .slice(1);
  for (const frame of frames) {
    const match = frame.match(/\/([\w-]+\.js)(?:\?[^:\s)]*)?:(\d+):(\d+)/);
    if (match && COMPONENTS.has(match[1]))
      return {
        code: diagnosticCode(error),
        component: match[1],
        line: Number(match[2]),
        column: Number(match[3]),
      };
  }
  return { code: diagnosticCode(error) };
}
