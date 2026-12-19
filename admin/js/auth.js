import {
  traceRequest,
  tracedFetch,
} from "../../notes/src/observability/request-diagnostics.js";
import { installDiagnostics } from "../../notes/src/observability/diagnostics.js";
import { setTelemetryUser } from "../../notes/src/observability/posthog.js";

export const DEFAULT_PAGE = "/admin/notes/";

export function safeDestination(value, origin = globalThis.location?.origin) {
  if (typeof value !== "string" || !value.startsWith("/admin/"))
    return DEFAULT_PAGE;
  try {
    const url = new URL(value, origin);
    if (
      url.origin !== origin ||
      !url.pathname.startsWith("/admin/") ||
      ["/admin/", "/admin/index.html"].includes(url.pathname)
    )
      return DEFAULT_PAGE;
    const credentials = new Set([
      "access_token",
      "refresh_token",
      "id_token",
      "provider_token",
      "provider_refresh_token",
      "token_hash",
      "code",
    ]);
    for (const name of [...url.searchParams.keys()])
      if (credentials.has(name.toLowerCase())) url.searchParams.delete(name);
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (
      [...fragment.keys()].some((name) => credentials.has(name.toLowerCase()))
    )
      url.hash = "";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch (error) {
    if (error instanceof TypeError) return DEFAULT_PAGE;
    throw error;
  }
}

export function signInURL(destination = globalThis.location?.pathname, reason) {
  const url = new URL("/admin/", location.origin);
  url.searchParams.set("next", safeDestination(destination));
  if (reason) url.searchParams.set("reason", reason);
  return url.href;
}

export function rememberNotes() {
  try {
    return localStorage.getItem("hm-notes-remember") !== "false";
  } catch (error) {
    console.warn("Could not read the Notes device preference.", error);
    return true;
  }
}

export class AdminAuth {
  constructor(client) {
    this.client = client;
  }

  // Session presence is only a routing hint on the public login page. The
  // destination still verifies identity with Auth before revealing its UI.
  async hasSession() {
    const { data, error } = await traceRequest("auth.session", () =>
      this.client.auth.getSession()
    );
    if (error) throw error;
    return Boolean(data.session);
  }

  routeAfterSignIn(destination) {
    const path = safeDestination(destination);
    return this.client.auth.onAuthStateChange((event, session) => {
      if (event !== "INITIAL_SESSION" && session) location.replace(path);
    });
  }

  async session() {
    const { data, error } = await traceRequest("auth.session", () =>
      this.client.auth.getSession()
    );
    if (error) throw error;
    if (!data.session) return null;
    // Validate with Auth before revealing a protected page, rather than trusting
    // a user object restored from editable browser storage.
    const result = await traceRequest("auth.user", () =>
      this.client.auth.getUser()
    );
    if (result.error) throw result.error;
    if (!result.data.user || result.data.user.id !== data.session.user.id)
      throw new Error(
        "The signed-in account could not be verified. Sign in again."
      );
    return { ...data.session, user: result.data.user };
  }

  subscribe(listener) {
    let version = 0;
    return this.client.auth.onAuthStateChange((event, session) => {
      if (event === "INITIAL_SESSION") return;
      const current = ++version;
      setTimeout(async () => {
        if (current !== version) return;
        if (!session) {
          this.verified = null;
          setTelemetryUser(null);
          listener(null, null);
          return;
        }
        if (this.verified && session.user.id !== this.verified.user.id)
          setTelemetryUser(null);
        try {
          const verified = await this.session();
          if (current !== version) return;
          this.verified = verified;
          setTelemetryUser(verified?.user || null);
          listener(verified, null);
        } catch (error) {
          if (current !== version) return;
          const transient =
            error.name === "AuthRetryableFetchError" ||
            ["AbortError", "TimeoutError", "TypeError"].includes(error.name) ||
            error.code === "NETWORK" ||
            error.status === 0 ||
            error.status >= 500;
          const retained =
            transient && this.verified?.user.id === session.user.id
              ? this.verified
              : null;
          if (!retained) {
            this.verified = null;
            setTelemetryUser(null);
          }
          listener(retained, error);
        }
      }, 0);
    });
  }

  async requireSession(
    destination = `${location.pathname}${location.search}${location.hash}`
  ) {
    try {
      const session = await this.session();
      if (session) {
        this.verified = session;
        setTelemetryUser(session.user);
        return session;
      }
      setTelemetryUser(null);
      location.replace(signInURL(destination));
    } catch (error) {
      setTelemetryUser(null);
      console.error("Admin session verification failed.", error.message);
      location.replace(signInURL(destination, "verify"));
    }
    return null;
  }

  signInWithGoogle(destination) {
    return traceRequest("auth.google", () =>
      this.client.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: this.callbackURL(destination),
          queryParams: { prompt: "select_account" },
        },
      })
    );
  }

  signInWithEmail(email, destination) {
    return traceRequest("auth.email", () =>
      this.client.auth.signInWithOtp({
        email,
        options: { emailRedirectTo: this.callbackURL(destination) },
      })
    );
  }

  callbackURL(destination) {
    const url = new URL("/admin/", location.origin);
    url.searchParams.set("next", safeDestination(destination));
    return url.href;
  }
}

let singleton;
export function getAdminAuth() {
  if (singleton) return singleton;
  installDiagnostics();
  const config = window.NOTES_CONFIG;
  if (!config?.supabaseUrl || !config.supabaseKey)
    throw new Error(
      "Sign-in is not configured. Follow notes/docs/SETUP.md and configure notes/config.js."
    );
  if (!window.supabase)
    throw new Error(
      "The sign-in library could not load. Check your connection and reload."
    );
  const connection = document.createElement("link");
  connection.rel = "preconnect";
  connection.href = new URL(config.supabaseUrl).origin;
  document.head.append(connection);
  const timedFetch = (input, options = {}) =>
    tracedFetch(input, {
      ...options,
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(30000)])
        : AbortSignal.timeout(30000),
    });
  singleton = new AdminAuth(
    window.supabase.createClient(config.supabaseUrl, config.supabaseKey, {
      global: { fetch: timedFetch },
    })
  );
  return singleton;
}
