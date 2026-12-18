import {
  sanitizeDiagnostic,
  diagnosticError,
} from "./diagnostic-event.js?v=20261218-2";
import { publishDiagnostic } from "./posthog.js?v=20261218-2";

const STORAGE_KEY = "hm-notes-diagnostics";
let memoryLog = [];

function loadEntries() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (Array.isArray(raw))
      memoryLog = raw
        .slice(-50)
        .map((entry) => {
          const clean = sanitizeDiagnostic(entry.event, entry);
          if (clean && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(entry.time))
            clean.time = entry.time;
          return clean;
        })
        .filter(Boolean);
  } catch {
    /* Diagnostics remain available in memory if storage is blocked. */
  }
  return memoryLog;
}

export function recordDiagnostic(event, metadata = {}) {
  const agent = globalThis.navigator?.userAgent || "";
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /Firefox\//.test(agent)
    ? "Firefox"
    : /Chrome\//.test(agent)
    ? "Chrome"
    : /Safari\//.test(agent)
    ? "Safari"
    : "Other";
  const entry = sanitizeDiagnostic(event, {
    online: globalThis.navigator?.onLine,
    visibility: globalThis.document?.visibilityState,
    browser,
    ...metadata,
  });
  if (!entry) return null;
  memoryLog = [...loadEntries(), entry].slice(-50);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(memoryLog));
  } catch {
    /* Logging must not turn a storage failure into a recursive error. */
  }
  publishDiagnostic(entry);
  return entry;
}

export function getDiagnostics() {
  return structuredClone(loadEntries());
}
export function clearDiagnostics() {
  memoryLog = [];
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* Optional storage. */
  }
}
export function formatDiagnostics() {
  const entries = getDiagnostics();
  return entries.length
    ? entries.map((entry) => JSON.stringify(entry)).join("\n")
    : "No diagnostic events recorded yet.";
}

let installed = false;
export function installDiagnostics() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", (event) =>
    recordDiagnostic("app.error", diagnosticError(event.error))
  );
  window.addEventListener("unhandledrejection", (event) =>
    recordDiagnostic("app.rejection", diagnosticError(event.reason))
  );
  window.addEventListener("online", () =>
    recordDiagnostic("connection.online")
  );
  window.addEventListener("offline", () =>
    recordDiagnostic("connection.offline")
  );
}
