export function enableReordering(
  container,
  { canDrag, onStart, onDrop, announce }
) {
  let gesture = null;
  let frame = null;
  let holdTimer = null;
  let suppressClick = false;

  function rows() {
    return [...container.querySelectorAll(":scope > [data-item-id]")];
  }

  function clearMarker() {
    rows().forEach((row) => row.classList.remove("drop-before", "drop-after"));
  }

  function markTarget() {
    clearMarker();
    const box = container.getBoundingClientRect();
    if (
      gesture.x < box.left - 20 ||
      gesture.x > box.right + 20 ||
      gesture.y < box.top - 30 ||
      gesture.y > box.bottom + 30
    ) {
      gesture.target = null;
      return;
    }
    const candidates = rows().filter((row) => row !== gesture.row);
    const target = candidates.find((row) => {
      const rect = row.getBoundingClientRect();
      return gesture.y < rect.top + rect.height / 2;
    });
    gesture.target = target || candidates.at(-1) || null;
    gesture.after = !target;
    gesture.target?.classList.add(gesture.after ? "drop-after" : "drop-before");
  }

  function track() {
    if (!gesture?.active) return;
    const bounds = container.getBoundingClientRect();
    if (gesture.x >= bounds.left - 20 && gesture.x <= bounds.right + 20) {
      const edge = Math.min(42, bounds.height / 3);
      const delta =
        gesture.y < bounds.top + edge
          ? -7
          : gesture.y > bounds.bottom - edge
          ? 7
          : 0;
      if (delta) container.scrollTop += delta;
    }
    const ghost = gesture.ghost.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(innerWidth - ghost.width - 8, gesture.x + 10)
    );
    const top = Math.max(
      8,
      Math.min(innerHeight - ghost.height - 8, gesture.y - 20)
    );
    gesture.ghost.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    markTarget();
    frame = requestAnimationFrame(track);
  }

  function begin() {
    if (!gesture || !canDrag()) return;
    gesture.active = true;
    gesture.context = onStart();
    gesture.row.classList.add("dragging");
    gesture.ghost = document.createElement("div");
    gesture.ghost.className = "reorder-ghost";
    gesture.ghost.textContent = gesture.row.querySelector(
      ".category-label, strong"
    ).textContent;
    gesture.ghost.setAttribute("aria-hidden", "true");
    document.body.append(gesture.ghost);
    document.documentElement.classList.add("reordering");
    container.setPointerCapture(gesture.pointerId);
    announce("Picked up. Drag to a new position, or press Escape to cancel.");
    track();
  }

  function finish(commit = false) {
    if (!gesture) return;
    const completed = gesture;
    gesture = null;
    clearTimeout(holdTimer);
    cancelAnimationFrame(frame);
    clearMarker();
    completed.row.classList.remove("dragging");
    completed.ghost?.remove();
    document.documentElement.classList.remove("reordering");
    if (container.hasPointerCapture(completed.pointerId))
      container.releasePointerCapture(completed.pointerId);
    if (!completed.active) return;
    suppressClick = true;
    setTimeout(() => {
      suppressClick = false;
    }, 0);
    if (commit && completed.target && canDrag())
      onDrop(
        completed.row.dataset.itemId,
        completed.target.dataset.itemId,
        completed.after,
        completed.context
      );
    else announce("Move cancelled. Order unchanged.");
  }

  container.addEventListener("pointerdown", (event) => {
    if (gesture || event.button !== 0 || !event.isPrimary || !canDrag()) return;
    const row = event.target.closest("[data-item-id]");
    if (
      !row ||
      row.parentElement !== container ||
      event.target.closest(".row-options")
    )
      return;
    gesture = {
      row,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      active: false,
      touch: event.pointerType !== "mouse",
    };
    if (gesture.touch) holdTimer = setTimeout(begin, 320);
  });
  window.addEventListener(
    "pointermove",
    (event) => {
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      gesture.x = event.clientX;
      gesture.y = event.clientY;
      if (
        !gesture.active &&
        Math.hypot(
          event.clientX - gesture.startX,
          event.clientY - gesture.startY
        ) >= 6
      ) {
        if (gesture.touch) {
          finish();
          return;
        }
        begin();
      }
      if (gesture?.active) event.preventDefault();
    },
    { passive: false }
  );
  window.addEventListener("pointerup", (event) => {
    if (gesture?.pointerId === event.pointerId) finish(true);
  });
  window.addEventListener("pointercancel", (event) => {
    if (gesture?.pointerId === event.pointerId) finish();
  });
  container.addEventListener("lostpointercapture", () => finish());
  container.addEventListener(
    "click",
    (event) => {
      if (suppressClick) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true
  );
  container.addEventListener("contextmenu", (event) => {
    if (gesture?.touch) event.preventDefault();
  });
  container.addEventListener(
    "touchstart",
    (event) => {
      if (event.touches.length > 1) finish();
    },
    { passive: true }
  );
  container.addEventListener(
    "touchmove",
    (event) => {
      if (gesture?.active && event.cancelable) event.preventDefault();
    },
    { passive: false }
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && gesture) {
        event.preventDefault();
        event.stopImmediatePropagation();
        finish();
      }
    },
    true
  );
  window.addEventListener("blur", () => finish());
  window.addEventListener("resize", () => finish());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) finish();
  });
  return {
    cancel: () => finish(),
    get busy() {
      return Boolean(gesture);
    },
  };
}
