import {
  getAdminAuth,
  rememberNotes,
  safeDestination,
} from "./auth.js?v=20261219-2";
import { friendlyError } from "../notes/errors.js?v=20261219-2";

const $ = (id) => document.getElementById(id);
const destination = safeDestination(
  new URLSearchParams(location.search).get("next")
);
let auth;
function busy(value) {
  $("google-login-button").disabled = value;
  $("login-button").disabled = value;
  $("auth-screen").setAttribute("aria-busy", String(value));
}
$("remember-notes").checked = rememberNotes();
$("remember-notes").addEventListener("change", () => {
  try {
    localStorage.setItem(
      "hm-notes-remember",
      String($("remember-notes").checked)
    );
  } catch (error) {
    $(
      "auth-status"
    ).textContent = `Could not remember this preference: ${error.message}`;
  }
});

$("google-login-button").addEventListener("click", async () => {
  if (!auth) return;
  busy(true);
  $("auth-status").textContent = "Opening Google sign-in...";
  try {
    const { error } = await auth.signInWithGoogle(destination);
    if (error) throw error;
  } catch (error) {
    $(
      "auth-status"
    ).textContent = `Could not sign in with Google: ${friendlyError(error)}`;
  } finally {
    busy(false);
  }
});
$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!auth) return;
  busy(true);
  $("auth-status").textContent = "Sending your sign-in link...";
  try {
    const { error } = await auth.signInWithEmail(
      $("email").value.trim(),
      destination
    );
    if (error) throw error;
    $("auth-status").textContent =
      "Check your email. Open the sign-in link on this device to continue.";
  } catch (error) {
    $(
      "auth-status"
    ).textContent = `Could not send sign-in link: ${friendlyError(error)}`;
  } finally {
    busy(false);
  }
});

async function init() {
  try {
    auth = getAdminAuth();
    const params = new URLSearchParams(location.search);
    const callbackError =
      new URLSearchParams(location.hash.slice(1)).get("error_description") ||
      params.get("error_description");
    // A verification failure must stay on the sign-in screen, not create a
    // protected-page/login redirect loop with the same invalid session.
    if (params.get("reason") !== "verify") auth.routeAfterSignIn(destination);
    busy(false);
    if (params.get("reason") !== "verify" && (await auth.hasSession())) {
      location.replace(destination);
      return;
    }
    if (callbackError)
      $("auth-status").textContent = `Sign-in failed: ${callbackError}`;
    else if (params.get("reason") === "verify")
      $("auth-status").textContent =
        "Your session could not be verified. Check your connection and sign in again.";
    else if (params.get("reason") === "clearing")
      $("auth-status").textContent =
        "Signed out, but saved device data could not be cleared. Clear this site's storage before leaving a shared device.";
  } catch (error) {
    $(
      "auth-status"
    ).textContent = `Could not initialize sign-in: ${friendlyError(error)}`;
    busy(!auth);
  }
}
if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", init, { once: true });
else init();
