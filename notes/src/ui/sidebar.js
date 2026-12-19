export function setupSidebar({ $, closeRowMenu, isReady, openSwitcher }) {
  const mobileLayout = window.matchMedia("(max-width: 760px)");

  function setOpen(open) {
    const sidebar = $("file-explorer");
    const wasFocused = sidebar.contains(document.activeElement);
    if (!open) closeRowMenu();
    $("workspace").classList.toggle(
      "sidebar-collapsed",
      !open && !mobileLayout.matches
    );
    $("workspace").classList.toggle(
      "sidebar-open",
      open && mobileLayout.matches
    );
    $("toggle-sidebar").setAttribute("aria-expanded", String(open));
    sidebar.inert = !open;
    document.querySelector(".main").inert = mobileLayout.matches && open;
    if (mobileLayout.matches && open) {
      sidebar.setAttribute("role", "dialog");
      sidebar.setAttribute("aria-modal", "true");
      $("close-sidebar").focus();
    } else {
      sidebar.removeAttribute("role");
      sidebar.removeAttribute("aria-modal");
      if (!open && wasFocused) $("toggle-sidebar").focus();
    }
  }

  setOpen(!mobileLayout.matches);
  mobileLayout.addEventListener("change", () =>
    setOpen($("toggle-sidebar").getAttribute("aria-expanded") === "true")
  );
  $("toggle-sidebar").addEventListener("click", () =>
    setOpen($("toggle-sidebar").getAttribute("aria-expanded") !== "true")
  );
  $("sidebar-backdrop").addEventListener("click", () => setOpen(false));
  $("close-sidebar").addEventListener("click", () => {
    setOpen(false);
    $("toggle-sidebar").focus();
  });
  $("focus-search").addEventListener("click", () => {
    setOpen(true);
    $("search").focus();
  });
  $("quick-new-note").addEventListener("click", () => {
    $("new-note").click();
  });

  document.addEventListener("keydown", (event) => {
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      event.key.toLowerCase() === "k" &&
      isReady() &&
      !$("workspace").hidden
    ) {
      event.preventDefault();
      openSwitcher();
      return;
    }
    if (
      event.key === "Tab" &&
      mobileLayout.matches &&
      $("workspace").classList.contains("sidebar-open") &&
      !document.querySelector("dialog[open]") &&
      !$("row-menu").matches(":popover-open")
    ) {
      const controls = [
        ...$("file-explorer").querySelectorAll(
          "button:not(:disabled), input:not(:disabled), a[href], select:not(:disabled)"
        ),
      ].filter((element) => element.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (
        event.shiftKey &&
        (document.activeElement === first ||
          !$("file-explorer").contains(document.activeElement))
      ) {
        event.preventDefault();
        last?.focus();
      } else if (
        !event.shiftKey &&
        (document.activeElement === last ||
          !$("file-explorer").contains(document.activeElement))
      ) {
        event.preventDefault();
        first?.focus();
      }
    }
    if (
      event.key === "Escape" &&
      !document.querySelector("dialog[open]") &&
      mobileLayout.matches &&
      $("workspace").classList.contains("sidebar-open")
    ) {
      setOpen(false);
      $("toggle-sidebar").focus();
    }
  });

  return { mobileLayout, setOpen };
}
