import { getAdminAuth, signInURL } from "./auth.js?v=20261218-2";
import { friendlyError } from "../notes/errors.js?v=20261218-2";

async function init() {
  const status = document.getElementById("admin-auth-status");
  const content = [...document.querySelectorAll("[data-admin-content]")];
  const hide = () =>
    content.forEach((element) => {
      element.hidden = true;
      element.inert = true;
    });
  hide();
  try {
    const auth = getAdminAuth();
    const session = await auth.requireSession();
    if (!session) return;
    if (status) status.hidden = true;
    for (const element of content) {
      element.hidden = false;
      element.inert = false;
    }
    document.dispatchEvent(
      new CustomEvent("admin:authenticated", { detail: { user: session.user } })
    );
    auth.subscribe((next, error) => {
      if (next?.user.id === session.user.id) {
        if (status) {
          status.hidden = !error;
          if (error)
            status.textContent =
              "Connection problem while rechecking sign-in. This previously verified page remains available.";
        }
        return;
      }
      hide();
      location.replace(
        signInURL(
          `${location.pathname}${location.search}${location.hash}`,
          error ? "verify" : undefined
        )
      );
    });
  } catch (error) {
    hide();
    if (status)
      status.textContent = `Could not verify sign-in: ${friendlyError(error)}`;
  }
}
if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", init, { once: true });
else init();
