import { RELEASE, sanitizeDiagnostic } from "./diagnostic-event.js";

const telemetryConfig = () => globalThis.NOTES_CONFIG || {};
const pending = [];
let sdk;
let loading = false;
let disabled = false;
let sent = 0;
let windowStart = 0;
const recent = new Map();
const anonymousId = () => globalThis.crypto?.randomUUID() || "anonymous";
let pageId = anonymousId();
let identity = null;
let identityEpoch = anonymousId();
let identifying = false;

function updateSDKIdentity() {
  if (!sdk) return;
  try {
    sdk.reset();
    if (identity) {
      identifying = true;
      sdk.identify(
        identity.id,
        identity.email ? { email: identity.email } : {}
      );
    }
  } catch {
    /* A profile update must never prevent access to the application. */
  } finally {
    identifying = false;
  }
}

// Call only after Supabase has verified the user, never from an email input.
export function setTelemetryUser(user) {
  const next = /^[a-f0-9-]{36}$/i.test(user?.id || "") ? { id: user.id } : null;
  if (
    next &&
    typeof user.email === "string" &&
    user.email.length <= 320 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.email)
  )
    next.email = user.email;
  if (next?.id === identity?.id && next?.email === identity?.email) return;
  identity = next;
  identityEpoch = anonymousId();
  pageId = anonymousId();
  // Do not attribute startup/previous-account telemetry to the new account.
  pending.length = 0;
  recent.clear();
  updateSDKIdentity();
}

// Rebuild the payload instead of trusting arbitrary SDK defaults or event data.
export function beforeSend(event) {
  const token = telemetryConfig().posthogToken;
  if (typeof token !== "string" || !token) return null;
  if (event?.event === "$identify") {
    if (
      !identifying ||
      !identity ||
      event.properties?.distinct_id !== identity.id
    )
      return null;
    return {
      event: "$identify",
      properties: {
        distinct_id: identity.id,
        token,
        $process_person_profile: true,
        $ip: "0.0.0.0",
        $geoip_disable: true,
        ...(identity.email ? { $set: { email: identity.email } } : {}),
      },
      ...(event.timestamp instanceof Date
        ? { timestamp: event.timestamp }
        : {}),
    };
  }
  const epoch = event?.properties?.__notes_epoch;
  if (epoch && epoch !== identityEpoch) return null;
  const user = epoch === identityEpoch ? identity : null;
  const exception = event?.event === "$exception";
  if (!exception && !event?.event?.startsWith("notes.")) return null;
  const entry = sanitizeDiagnostic(
    exception ? event.properties?.diagnostic_event : event.event.slice(6),
    event.properties
  );
  if (!entry) return null;
  const properties = {
    ...entry,
    distinct_id: user?.id || pageId,
    $process_person_profile: Boolean(user),
    $ip: "0.0.0.0",
    $geoip_disable: true,
    token,
  };
  if (exception) {
    properties.$exception_list = [
      {
        type: "NotesDiagnosticError",
        value: `${entry.code || entry.status || "UNKNOWN"}: ${
          entry.operation || entry.event
        }`,
        mechanism: { type: "generic", handled: true, synthetic: true },
      },
    ];
    properties.$exception_fingerprint = `notes:${
      entry.operation || entry.event
    }:${entry.code || entry.status || "UNKNOWN"}`;
  }
  return {
    event: event.event,
    properties,
    ...(/^[a-f0-9-]{36}$/i.test(event.uuid || "") ? { uuid: event.uuid } : {}),
    ...(event.timestamp instanceof Date ? { timestamp: event.timestamp } : {}),
  };
}

export const posthogConfig = {
  get api_host() {
    return telemetryConfig().posthogHost || "";
  },
  autocapture: false,
  capture_pageview: false,
  capture_pageleave: false,
  capture_exceptions: false,
  disable_session_recording: true,
  enable_recording_console_log: false,
  logs: {
    get serviceName() {
      return telemetryConfig().posthogServiceName || "";
    },
    environment:
      globalThis.location?.hostname === "localhost" ||
      globalThis.location?.hostname === "127.0.0.1"
        ? "development"
        : "production",
    serviceVersion: RELEASE,
    captureConsoleLogs: false,
    flushIntervalMs: 3000,
    maxBufferSize: 50,
    maxLogsPerInterval: 60,
  },
  enable_heatmaps: false,
  capture_dead_clicks: false,
  rageclick: false,
  disable_surveys: true,
  advanced_disable_flags: true,
  advanced_disable_feature_flags: true,
  persistence: "memory",
  person_profiles: "identified_only",
  ip: false,
  property_denylist: [
    "$current_url",
    "$pathname",
    "$referrer",
    "$initial_current_url",
    "$initial_referrer",
    "$title",
  ],
  before_send: beforeSend,
};

function transmit(entry) {
  try {
    const properties = { ...entry, __notes_epoch: identityEpoch };
    sdk.capture(`notes.${entry.event}`, properties);
    const level =
      entry.event.includes("failed") ||
      entry.event.includes("error") ||
      entry.event === "app.rejection"
        ? "error"
        : entry.event.includes("recovered")
        ? "info"
        : "debug";
    sdk.logger?.[level]?.(`notes.${entry.event}`, entry);
    if (
      [
        "request.failed",
        "transport.failed",
        "app.error",
        "app.rejection",
      ].includes(entry.event)
    ) {
      const error = new Error(
        `${entry.code || entry.status || "UNKNOWN"}: ${
          entry.operation || entry.event
        }`
      );
      error.name = "NotesDiagnosticError";
      sdk.captureException?.(error, {
        ...properties,
        diagnostic_event: entry.event,
      });
    }
  } catch {
    /* Optional telemetry must never interrupt saving. */
  }
}

export function publishDiagnostic(entry) {
  if (typeof window === "undefined" || disabled) return;
  const config = telemetryConfig();
  if (
    typeof config.posthogToken !== "string" ||
    !config.posthogToken ||
    typeof config.posthogHost !== "string" ||
    !config.posthogHost ||
    typeof config.posthogAssetUrl !== "string" ||
    !config.posthogAssetUrl
  )
    return;
  entry = sanitizeDiagnostic(entry.event, entry);
  if (!entry) return;
  const now = Date.now();
  if (now - windowStart >= 60000) {
    windowStart = now;
    sent = 0;
    recent.clear();
  }
  const fingerprint = `${entry.event}:${entry.operation || ""}:${
    entry.code || ""
  }`;
  if (sent >= 60 || now - (recent.get(fingerprint) || 0) < 5000) return;
  sent++;
  recent.set(fingerprint, now);
  if (sdk) {
    transmit(entry);
    return;
  }
  if (pending.length < 50) pending.push(entry);
  if (loading) return;
  loading = true;
  const script = document.createElement("script");
  script.src = config.posthogAssetUrl;
  script.async = true;
  script.crossOrigin = "anonymous";
  const timeout = setTimeout(() => {
    disabled = true;
    pending.length = 0;
  }, 8000);
  script.onload = () => {
    clearTimeout(timeout);
    if (disabled) return;
    try {
      if (!window.posthog?.init) throw new Error("SDK unavailable");
      window.posthog.init(config.posthogToken, {
        ...posthogConfig,
        loaded(instance) {
          queueMicrotask(() => {
            if (disabled) return;
            sdk = instance;
            updateSDKIdentity();
            for (const queued of pending.splice(0)) transmit(queued);
          });
        },
      });
    } catch {
      disabled = true;
      pending.length = 0;
    }
  };
  script.onerror = () => {
    clearTimeout(timeout);
    disabled = true;
    pending.length = 0;
  };
  document.head.append(script);
}
