import { VaultStore } from "./vault.js?v=20261202-1";
import {
  orderedNotes,
  moveInOrder,
  insertInOrder,
} from "./organization.js?v=20261202-1";
import { enableReordering } from "./reorder.js?v=20261202-1";
import {
  contentFromText,
  contentText,
  isSafeLink,
  migrateLegacyTasks,
} from "./content.js?v=20261202-1";

const $ = (id) => document.getElementById(id);
let client;
let store;
let activeCategory = "all";
let selectedNote = null;
let saveTimer;
let ready = false;
let loading = false;
let sessionVersion = 0;
let richEditor;
let linkSelection = null;
let confirmPending = false;
let showPreviews = false;
let rowMenu = null;
let editingFolder = null;
let colourSelection = null;
const mobileLayout = window.matchMedia("(max-width: 760px)");
const noteDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});

function updateThemeButton() {
  const dark = document.documentElement.dataset.theme === "dark";
  $("toggle-theme").setAttribute("aria-pressed", String(dark));
  $("toggle-theme").title = dark
    ? "Switch to light theme"
    : "Switch to dark theme";
  $("theme-icon").setAttribute("href", dark ? "#icon-sun" : "#icon-moon");
}

function confirmAction(title, message, action) {
  if (confirmPending) return Promise.resolve(false);
  confirmPending = true;
  const dialog = $("confirm-dialog");
  $("confirm-title").textContent = title;
  $("confirm-message").textContent = message;
  $("confirm-action").textContent = action;
  dialog.returnValue = "cancel";
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        confirmPending = false;
        resolve(dialog.returnValue === "confirm");
      },
      { once: true }
    );
    dialog.showModal();
  });
}

updateThemeButton();
$("toggle-theme").addEventListener("click", () => {
  const theme =
    document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  updateThemeButton();
  try {
    localStorage.setItem("hm-notes-theme", theme);
  } catch (error) {
    console.warn(
      "Theme preference could not be saved to browser storage.",
      error
    );
    showError(
      "Theme changed for this tab, but browser storage is unavailable. Your theme preference cannot be remembered."
    );
  }
});

function setSidebarOpen(open) {
  const sidebar = $("file-explorer");
  const wasFocused = sidebar.contains(document.activeElement);
  if (!open) closeRowMenu();
  $("workspace").classList.toggle(
    "sidebar-collapsed",
    !open && !mobileLayout.matches
  );
  $("workspace").classList.toggle("sidebar-open", open && mobileLayout.matches);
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

setSidebarOpen(!mobileLayout.matches);
mobileLayout.addEventListener("change", () =>
  setSidebarOpen($("toggle-sidebar").getAttribute("aria-expanded") === "true")
);
$("toggle-sidebar").addEventListener("click", () =>
  setSidebarOpen($("toggle-sidebar").getAttribute("aria-expanded") !== "true")
);
$("sidebar-backdrop").addEventListener("click", () => setSidebarOpen(false));
$("close-sidebar").addEventListener("click", () => {
  setSidebarOpen(false);
  $("toggle-sidebar").focus();
});
$("focus-search").addEventListener("click", () => {
  setSidebarOpen(true);
  $("search").focus();
});
$("quick-new-note").addEventListener("click", () => {
  $("new-note").click();
});
document.addEventListener("keydown", (event) => {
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
    const first = controls[0],
      last = controls.at(-1);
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
    setSidebarOpen(false);
    $("toggle-sidebar").focus();
  }
});

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#icon-${name}`);
  svg.append(use);
  return svg;
}

function updateNoteLabel() {
  const item = note();
  const title =
    item?.title.trim() || (selectedNote ? "Untitled note" : "No note open");
  const folder = store.data.categories.find(
    (category) => category.id === (item?.categoryId || activeCategory)
  );
  $("breadcrumb").textContent = folder?.name || "All notes";
  $("note-tab-title").textContent = title;
  $("path-note").textContent = title;
  document.title = `${title} | Personal vault`;
}

function showError(message) {
  $("workspace-error").textContent = message;
  $("workspace-error").hidden = false;
}

function clearError() {
  $("workspace-error").hidden = true;
  $("workspace-error").textContent = "";
}

function status(state) {
  const labels = {
    saved: "Synced to cloud",
    saving: "Saving...",
    dirty: "Unsaved changes",
    error: "Sync failed",
    conflict: "Sync conflict",
  };
  $("sync-status").textContent = labels[state];
  $("sync-status").dataset.state = state;
  $("retry").hidden = state !== "error";
  $("reload").hidden = state !== "conflict";
}

async function save() {
  clearTimeout(saveTimer);
  if (!store || !ready) return;
  const current = store;
  try {
    await current.save();
    if (store === current) clearError();
  } catch (error) {
    if (store === current)
      showError(
        `Could not save: ${error.message} Keep this tab open and retry syncing. Copy unsaved text somewhere safe before leaving.`
      );
  }
}

function changed() {
  store.changed();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 600);
}

function note() {
  return store.data.notes.find((item) => item.id === selectedNote);
}

function visibleNotes() {
  const query = $("search").value.trim().toLowerCase();
  return orderedNotes(store.data).filter(
    (item) =>
      (activeCategory === "all" || item.categoryId === activeCategory) &&
      (!query || `${item.title}\n${item.body}`.toLowerCase().includes(query))
  );
}

function closeRowMenu() {
  const menu = $("row-menu");
  rowMenu?.trigger.setAttribute("aria-expanded", "false");
  if (menu.matches(":popover-open")) menu.hidePopover();
}

function announceMove(message) {
  $("reorder-status").textContent = message;
}

function applyOrder(kind, ids) {
  if (kind === "folder") {
    const folders = new Map(
      store.data.categories.map((folder) => [folder.id, folder])
    );
    store.data.categories = ids.map((id) => folders.get(id));
  } else store.data.noteOrder = ids;
  changed();
  renderCategories();
  renderNotes();
}

function orderIds(kind) {
  return kind === "folder"
    ? store.data.categories.map((folder) => folder.id)
    : visibleNotes().map((item) => item.id);
}

function fullOrderIds(kind) {
  return kind === "folder"
    ? orderIds(kind)
    : orderedNotes(store.data).map((item) => item.id);
}

function focusRow(kind, id) {
  const container = kind === "folder" ? $("categories") : $("note-list");
  container
    .querySelector(`[data-item-id="${CSS.escape(id)}"] .row-options`)
    ?.focus();
}

function showRowMenu(trigger, kind, id) {
  if (!ready) return;
  if ($("row-menu").matches(":popover-open") && rowMenu?.trigger === trigger) {
    closeRowMenu();
    return;
  }
  closeRowMenu();
  const ids = orderIds(kind);
  const position = ids.indexOf(id);
  const searching = Boolean($("search").value.trim());
  if ((searching || ids.length < 2) && (kind === "note" || id === "inbox"))
    return;
  rowMenu = { trigger, kind, id, store };
  $("row-move-up").disabled = searching || position <= 0;
  $("row-move-down").disabled =
    searching || position < 0 || position >= ids.length - 1;
  $("row-rename").hidden = kind !== "folder" || id === "inbox";
  $("row-menu-title").textContent = searching
    ? "Clear search to rearrange"
    : `${kind === "folder" ? "Folder" : "Note"} actions`;
  trigger.setAttribute("aria-expanded", "true");
  $("row-menu").showPopover();
  const anchor = trigger.getBoundingClientRect();
  const box = $("row-menu").getBoundingClientRect();
  $("row-menu").style.left = `${Math.max(
    8,
    Math.min(innerWidth - box.width - 8, anchor.right - box.width)
  )}px`;
  $("row-menu").style.top = `${Math.max(
    8,
    Math.min(innerHeight - box.height - 8, anchor.bottom + 4)
  )}px`;
  $("row-menu").querySelector("button:not(:disabled):not([hidden])")?.focus();
}

function organizeRow(button, id, kind, name, canMove) {
  if (id === "all") return button;
  const row = document.createElement("div");
  row.className = "explorer-row";
  row.dataset.itemId = id;
  row.dataset.kind = kind;
  button.setAttribute("aria-describedby", "reorder-help");
  const options = document.createElement("button");
  options.type = "button";
  options.className = "row-options";
  options.append(icon("more"));
  options.setAttribute("aria-label", `Actions for ${kind}: ${name}`);
  options.setAttribute("aria-expanded", "false");
  options.setAttribute("aria-controls", "row-menu");
  options.title = `Actions for ${name}`;
  options.disabled = !ready;
  options.hidden = !canMove && (kind === "note" || id === "inbox");
  options.addEventListener("click", () => showRowMenu(options, kind, id));
  row.append(button, options);
  return row;
}

$("row-menu").addEventListener("toggle", (event) => {
  if (event.newState === "closed") {
    rowMenu?.trigger.setAttribute("aria-expanded", "false");
    const active = document.activeElement;
    if (
      (active === document.body || $("row-menu").contains(active)) &&
      rowMenu?.trigger.isConnected &&
      rowMenu.trigger.getClientRects().length &&
      !document.querySelector("dialog[open]")
    )
      rowMenu.trigger.focus({ preventScroll: true });
  }
});
$("row-menu").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    const trigger = rowMenu?.trigger;
    closeRowMenu();
    if (trigger?.isConnected) trigger.focus();
  }
});
$("categories").addEventListener("scroll", closeRowMenu, { passive: true });
$("note-list").addEventListener("scroll", closeRowMenu, { passive: true });
window.addEventListener("resize", closeRowMenu);
for (const [button, direction] of [
  [$("row-move-up"), -1],
  [$("row-move-down"), 1],
]) {
  button.addEventListener("click", () => {
    const context = rowMenu;
    closeRowMenu();
    if (
      !context ||
      !ready ||
      context.store !== store ||
      $("search").value.trim()
    )
      return;
    const ids = fullOrderIds(context.kind);
    if (!moveInOrder(ids, context.id, direction, orderIds(context.kind)))
      return;
    applyOrder(context.kind, ids);
    focusRow(context.kind, context.id);
    announceMove(
      `${context.kind === "folder" ? "Folder" : "Note"} moved ${
        direction < 0 ? "up" : "down"
      }.`
    );
  });
}
$("row-rename").addEventListener("click", () => {
  const context = rowMenu;
  closeRowMenu();
  if (context && ready && store === context.store && context.id !== "inbox")
    openFolderDialog(context.id);
});

const reorderControllers = ["folder", "note"].map((kind) =>
  enableReordering(kind === "folder" ? $("categories") : $("note-list"), {
    canDrag: () =>
      ready &&
      !loading &&
      !$("search").value.trim() &&
      !document.querySelector("dialog[open]"),
    onStart: () => {
      closeRowMenu();
      return { store, generation: store.generation, ids: orderIds(kind) };
    },
    onDrop: (id, targetId, after, context) => {
      if (
        store !== context.store ||
        store.generation !== context.generation ||
        JSON.stringify(orderIds(kind)) !== JSON.stringify(context.ids)
      ) {
        announceMove("The list changed. Move cancelled; try again.");
        return;
      }
      const ids = fullOrderIds(kind);
      if (insertInOrder(ids, id, targetId, after, context.ids)) {
        applyOrder(kind, ids);
        announceMove(
          `${
            kind === "folder" ? "Folder" : "Note"
          } moved. Order will sync to the cloud.`
        );
      } else announceMove("Order unchanged.");
      focusRow(kind, id);
    },
    announce: announceMove,
  })
);

function renderCategories() {
  closeRowMenu();
  reorderControllers[0].cancel();
  const categories = [
    { id: "all", name: "All notes" },
    ...store.data.categories,
  ];
  const counts = new Map();
  for (const item of store.data.notes)
    counts.set(item.categoryId, (counts.get(item.categoryId) || 0) + 1);
  const canMove = !$("search").value.trim() && store.data.categories.length > 1;
  $("categories").replaceChildren(
    ...categories.map((category) => {
      const button = document.createElement("button");
      button.className = `category-button${
        category.id === activeCategory ? " active" : ""
      }`;
      button.setAttribute(
        "aria-current",
        category.id === activeCategory ? "true" : "false"
      );
      const label = document.createElement("span");
      label.className = "category-label";
      label.textContent = category.name;
      const count = document.createElement("span");
      count.className = "category-count";
      count.textContent =
        category.id === "all"
          ? store.data.notes.length
          : counts.get(category.id) || 0;
      button.append(
        icon(category.id === "all" ? "file" : "folder"),
        label,
        count
      );
      button.addEventListener("click", () => {
        activeCategory = category.id;
        selectedNote = visibleNotes()[0]?.id || null;
        render();
      });
      return organizeRow(button, category.id, "folder", category.name, canMove);
    })
  );
  const name =
    categories.find((category) => category.id === activeCategory)?.name ||
    "All notes";
  $("category-title").textContent = name;
  $("breadcrumb").textContent = name;
  $("delete-category").hidden = ["all", "inbox"].includes(activeCategory);
  $("note-category").replaceChildren(
    ...store.data.categories.map((category) => {
      const option = document.createElement("option");
      option.value = category.id;
      option.textContent = category.name;
      return option;
    })
  );
}

function updateNoteStatus() {
  const item = store && note();
  const count = Array.from(item?.body || "").length;
  $("character-count").textContent = `${count.toLocaleString()} ${
    count === 1 ? "character" : "characters"
  }`;
  $("updated-label").textContent = item ? "Last updated" : "No note selected";
  $("last-updated").hidden = !item;
  $("last-updated").textContent = item
    ? new Date(item.updatedAt).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "";
  if (item) {
    $("last-updated").dateTime = item.updatedAt;
    $("last-updated").title = new Date(item.updatedAt).toLocaleString();
  } else {
    $("last-updated").removeAttribute("datetime");
    $("last-updated").removeAttribute("title");
  }
}

function updateNoteCard(button, item) {
  button.title = item.title.trim() || "Untitled note";
  button.querySelector("strong").textContent = button.title;
  button.querySelector("small").textContent =
    item.body.slice(0, 100) || "No content yet";
  const date = button.querySelector("time");
  date.dateTime = item.updatedAt;
  date.textContent = noteDateFormatter.format(new Date(item.updatedAt));
}

function renderNotes(updateOnly = false) {
  closeRowMenu();
  reorderControllers[1].cancel();
  const notes = visibleNotes();
  const rows = Array.from($("note-list").children);
  if (
    updateOnly &&
    notes.length === rows.length &&
    notes.every((item, index) => rows[index].dataset.itemId === item.id)
  ) {
    const row = rows.find((element) => element.dataset.itemId === selectedNote);
    if (row) {
      const item = note();
      const button = row.querySelector(".note-card");
      updateNoteCard(button, item);
      const options = row.querySelector(".row-options");
      options.setAttribute("aria-label", `Actions for note: ${button.title}`);
      options.title = `Actions for ${button.title}`;
    }
    updateNoteStatus();
    return;
  }
  const canMove = !$("search").value.trim() && notes.length > 1;
  $("note-count").textContent = notes.length;
  $("empty-notes").hidden = notes.length > 0;
  $("empty-notes").textContent = $("search").value.trim()
    ? "No matching notes in this folder. Try another search or choose All notes."
    : "No notes here yet. Create a note with +.";
  $("note-list").classList.toggle("show-previews", showPreviews);
  $("note-list").replaceChildren(
    ...notes.map((item) => {
      const button = document.createElement("button");
      button.className = `note-card${
        item.id === selectedNote ? " active" : ""
      }`;
      button.setAttribute("aria-pressed", String(item.id === selectedNote));
      const title = document.createElement("strong");
      const preview = document.createElement("small");
      const date = document.createElement("time");
      button.append(icon("file"), title, preview, date);
      updateNoteCard(button, item);
      button.addEventListener("click", () => {
        selectedNote = item.id;
        renderNotes();
        renderEditor();
        if (mobileLayout.matches) setSidebarOpen(false);
      });
      return organizeRow(button, item.id, "note", button.title, canMove);
    })
  );
  updateNoteStatus();
}

function renderEditor() {
  closeColourPalette();
  const item = note();
  $("editor").hidden = !item;
  $("empty-editor").hidden = Boolean(item);
  $("note-title").value = item?.title || "";
  updateNoteLabel();
  richEditor.setContents(
    item?.content || contentFromText(item?.body || ""),
    "silent"
  );
  richEditor.history.clear();
  $("note-category").value = item?.categoryId || "inbox";
  decorateChecklist();
  updateNoteStatus();
}

function decorateChecklist() {
  for (const line of richEditor.root.querySelectorAll("li[data-list]")) {
    const ui = line.querySelector(".ql-ui");
    if (!ui) continue;
    const checklist = ["checked", "unchecked"].includes(line.dataset.list);
    if (!checklist) {
      ui.removeAttribute("role");
      ui.removeAttribute("aria-label");
      ui.removeAttribute("aria-checked");
      ui.removeAttribute("tabindex");
      ui.onkeydown = null;
      continue;
    }
    ui.setAttribute("role", "checkbox");
    ui.setAttribute(
      "aria-label",
      line.textContent.trim() || "Empty checklist item"
    );
    ui.setAttribute("aria-checked", String(line.dataset.list === "checked"));
    ui.tabIndex = 0;
    ui.onkeydown = (event) => {
      if (![" ", "Enter"].includes(event.key)) return;
      event.preventDefault();
      const index = richEditor.getIndex(window.Quill.find(line));
      richEditor.formatLine(
        index,
        1,
        "list",
        line.dataset.list === "checked" ? "unchecked" : "checked",
        "user"
      );
      line.querySelector(".ql-ui")?.focus();
    };
  }
}

function editLink() {
  if (!ready) return;
  let range = richEditor.getSelection(true);
  if (range && !range.length) {
    let [blot] = richEditor.getLeaf(range.index);
    while (blot && blot.statics.blotName !== "link") blot = blot.parent;
    if (blot)
      range = { index: richEditor.getIndex(blot), length: blot.length() };
  }
  if (!range?.length) {
    showError(
      "Select the text you want to link, or place the cursor inside an existing link."
    );
    return;
  }
  const current = richEditor.getFormat(range).link;
  linkSelection = {
    range,
    noteId: selectedNote,
    store,
    generation: store.generation,
    content: JSON.stringify(richEditor.getContents().ops),
  };
  $("link-dialog-title").textContent = current ? "Edit link" : "Add link";
  $("link-url").value = typeof current === "string" ? current : "";
  $("link-url").removeAttribute("aria-invalid");
  $("link-error").textContent = "";
  $("remove-link").hidden = !current;
  $("link-dialog").showModal();
  $("link-url").focus();
}

function applyLink(url) {
  const selection = linkSelection;
  if (
    !selection ||
    !ready ||
    store !== selection.store ||
    selectedNote !== selection.noteId ||
    store.generation !== selection.generation ||
    JSON.stringify(richEditor.getContents().ops) !== selection.content
  ) {
    $("link-error").textContent =
      "This note changed while the dialog was open. Cancel and select the text again.";
    return;
  }
  richEditor.history.cutoff();
  richEditor.formatText(
    selection.range.index,
    selection.range.length,
    "link",
    url || false,
    "user"
  );
  richEditor.history.cutoff();
  $("link-dialog").close();
  richEditor.setSelection(
    selection.range.index,
    selection.range.length,
    "silent"
  );
}

$("link-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const url = $("link-url").value.trim();
  if (!isSafeLink(url)) {
    $("link-error").textContent = "Enter a valid http:// or https:// address.";
    $("link-url").setAttribute("aria-invalid", "true");
    $("link-url").focus();
    return;
  }
  applyLink(url);
});
$("remove-link").addEventListener("click", () => applyLink(false));
$("cancel-link").addEventListener("click", () => $("link-dialog").close());
$("link-dialog").addEventListener("close", () => {
  linkSelection = null;
});

function closeColourPalette(restoreFocus = false) {
  const trigger = colourSelection?.trigger;
  $("colour-palette").hidePopover();
  trigger?.setAttribute("aria-expanded", "false");
  colourSelection = null;
  if (restoreFocus) trigger?.focus();
}

function applyColour(value) {
  const selection = colourSelection;
  if (!selection) return;
  closeColourPalette();
  if (
    !ready ||
    store !== selection.store ||
    selectedNote !== selection.noteId ||
    store.generation !== selection.generation ||
    JSON.stringify(richEditor.getContents().ops) !== selection.content
  ) {
    showError(
      "This note changed while choosing a colour. Select the text and try again."
    );
    return;
  }
  richEditor.setSelection(selection.range, "silent");
  if (selection.range.length) {
    richEditor.formatText(selection.range, selection.format, value, "user");
  } else {
    richEditor.format(selection.format, value, "user");
  }
  richEditor.focus();
}

function openColourPalette(format, trigger) {
  if (!ready) return;
  if (colourSelection?.trigger === trigger) {
    closeColourPalette(true);
    return;
  }
  closeColourPalette();
  const range = richEditor.getSelection(true);
  if (!range) return;
  colourSelection = {
    range,
    format,
    trigger,
    store,
    noteId: selectedNote,
    generation: store.generation,
    content: JSON.stringify(richEditor.getContents().ops),
  };
  const highlight = format === "background";
  const colours = highlight
    ? [
        ["Yellow", "#ffe58f"],
        ["Green", "#bbf7d0"],
        ["Blue", "#bfdbfe"],
        ["Purple", "#ddd6fe"],
        ["Pink", "#fbcfe8"],
        ["Orange", "#fed7aa"],
      ]
    : [
        ["Black", "#262626"],
        ["White", "#ffffff"],
        ["Red", "#c62828"],
        ["Amber", "#b45309"],
        ["Green", "#15803d"],
        ["Blue", "#2563eb"],
        ["Purple", "#7c3aed"],
        ["Pink", "#be185d"],
      ];
  const current = richEditor.getFormat(range)[format];
  $("colour-palette-title").textContent = highlight
    ? "Text highlight"
    : "Font colour";
  $("reset-colour").textContent = highlight
    ? "No highlight"
    : "Default text colour";
  $("colour-swatches").replaceChildren(
    ...colours.map(([name, value]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.title = name;
      button.setAttribute("aria-label", name);
      button.setAttribute("aria-pressed", String(current === value));
      const swatch = document.createElement("span");
      swatch.setAttribute("aria-hidden", "true");
      swatch.style.setProperty("--swatch", value);
      button.append(swatch);
      button.addEventListener("click", () => applyColour(value));
      return button;
    })
  );
  trigger.setAttribute("aria-expanded", "true");
  const palette = $("colour-palette");
  palette.showPopover();
  const bounds = trigger.getBoundingClientRect();
  palette.style.left = `${Math.max(
    12,
    Math.min(bounds.left, innerWidth - palette.offsetWidth - 12)
  )}px`;
  palette.style.top = `${Math.max(
    12,
    bounds.bottom + palette.offsetHeight + 8 > innerHeight
      ? bounds.top - palette.offsetHeight - 8
      : bounds.bottom + 8
  )}px`;
  palette.querySelector("button").focus();
}

$("font-colour").addEventListener("click", () =>
  openColourPalette("color", $("font-colour"))
);
$("highlight-colour").addEventListener("click", () =>
  openColourPalette("background", $("highlight-colour"))
);
$("reset-colour").addEventListener("click", () => applyColour(false));
$("colour-palette").addEventListener("toggle", (event) => {
  if (
    event.newState === "closed" &&
    !$("colour-palette").matches(":popover-open")
  )
    closeColourPalette();
});
$("colour-palette").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeColourPalette(true);
  }
});
window.addEventListener("resize", () => closeColourPalette());

function initEditor() {
  if (!window.Quill)
    throw new Error(
      "The note editor could not load. Check your connection and reload."
    );
  richEditor = new window.Quill("#note-body", {
    theme: null,
    placeholder:
      "Start writing... Add a heading or a checklist whenever you need one.",
    formats: [
      "header",
      "bold",
      "italic",
      "strike",
      "underline",
      "color",
      "background",
      "list",
      "indent",
      "link",
    ],
    modules: {
      toolbar: {
        container: "#format-toolbar",
        handlers: { link: editLink },
      },
      history: { userOnly: true },
      keyboard: {
        bindings: {
          indent: {
            handler(_range, context) {
              if (
                !context.format.list &&
                context.collapsed &&
                context.offset !== 0
              )
                return true;
              this.quill.format("indent", "+1", "user");
              return false;
            },
          },
          outdent: {
            handler(_range, context) {
              if (
                !context.format.list &&
                context.collapsed &&
                context.offset !== 0
              )
                return true;
              this.quill.format("indent", "-1", "user");
              return false;
            },
          },
        },
      },
    },
  });
  richEditor.root.setAttribute("role", "textbox");
  richEditor.root.setAttribute("aria-label", "Note content");
  richEditor.root.setAttribute("aria-multiline", "true");
  richEditor.root.spellcheck = false;
  richEditor.root.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (
      !link ||
      (!event.ctrlKey &&
        !event.metaKey &&
        event.pointerType !== "touch" &&
        !window.matchMedia("(hover: none) and (pointer: coarse)").matches)
    )
      return;
    event.preventDefault();
    if (!isSafeLink(link.getAttribute("href"))) {
      showError(
        "This link cannot be opened. Only valid http:// and https:// URLs are supported."
      );
      return;
    }
    window.open(link.href, "_blank", "noopener,noreferrer");
  });
  richEditor.on("editor-change", () => {
    if ($("text-style").selectedIndex < 0 && !richEditor.getSelection())
      $("text-style").value = "";
    const selection = richEditor.getSelection();
    if (selection) {
      const formats = richEditor.getFormat(selection);
      $("font-colour-control").style.setProperty(
        "--chosen-colour",
        typeof formats.color === "string" ? formats.color : "var(--text)"
      );
      $("highlight-control").style.setProperty(
        "--chosen-colour",
        typeof formats.background === "string" ? formats.background : "#ffe58f"
      );
    }
  });
  richEditor.on("text-change", (_delta, _old, source) => {
    decorateChecklist();
    const item = store && note();
    if (source !== "user" || !ready || !item) return;
    item.content = structuredClone({ ops: richEditor.getContents().ops });
    item.body = contentText(item.content);
    item.updatedAt = new Date().toISOString();
    changed();
    renderNotes(true);
  });
}

function render() {
  renderCategories();
  renderNotes();
  renderEditor();
}

async function loadCloud(force = false) {
  if (
    !store ||
    loading ||
    store.pending ||
    reorderControllers.some((controller) => controller.busy) ||
    (!force && store.dirty)
  )
    return;
  loading = true;
  const current = store;
  try {
    const loaded = await current.load({ skipUnchanged: !force });
    if (current !== store) return;
    if (!loaded) {
      if (ready && !current.dirty && !current.conflict) {
        clearError();
        $("reload").hidden = true;
      }
      return;
    }
    ready = true;
    document.querySelector(".content-grid").inert = false;
    $("new-note").disabled = false;
    $("quick-new-note").disabled = false;
    $("add-category").disabled = false;
    $("delete-category").disabled = false;
    const migrated = migrateLegacyTasks(
      current.data,
      crypto.randomUUID(),
      new Date().toISOString()
    );
    if (
      !current.data.categories.some(
        (category) => category.id === activeCategory
      )
    )
      activeCategory = "all";
    if (!current.data.notes.some((item) => item.id === selectedNote))
      selectedNote = visibleNotes()[0]?.id || null;
    render();
    clearError();
    $("reload").hidden = true;
    if (migrated) changed();
  } catch (error) {
    if (current !== store) return;
    showError(`Could not load cloud notes: ${error.message}`);
    $("sync-status").textContent = "Could not load vault";
    $("sync-status").dataset.state = "error";
    $("reload").hidden = false;
  } finally {
    if (current === store) loading = false;
  }
}

async function applySession(session) {
  if (session?.user.id === store?.userId) return;
  const version = ++sessionVersion;
  closeRowMenu();
  reorderControllers.forEach((controller) => controller.cancel());
  clearTimeout(saveTimer);
  store = null;
  ready = false;
  loading = false;
  selectedNote = null;
  activeCategory = "all";
  $("search").value = "";
  richEditor.setContents([{ insert: "\n" }], "silent");
  richEditor.history.clear();
  $("note-tab-title").textContent = "No note open";
  $("path-note").textContent = "No note open";
  document.title = "Notes | Personal vault";
  updateNoteStatus();
  document
    .querySelectorAll("dialog[open]")
    .forEach((dialog) => dialog.close("cancel"));
  $("workspace").hidden = true;
  $("auth-screen").hidden = false;
  if (!session) return;
  store = new VaultStore(client, session.user.id, (state) => {
    if (version === sessionVersion) status(state);
  });
  render();
  $("workspace").hidden = false;
  $("auth-screen").hidden = true;
  $("account").textContent = session.user.email;
  document.querySelector(".content-grid").inert = true;
  $("new-note").disabled = true;
  $("quick-new-note").disabled = true;
  $("add-category").disabled = true;
  $("delete-category").disabled = true;
  $("sync-status").textContent = "Loading...";
  $("sync-status").dataset.state = "loading";
  await loadCloud();
}

function setAuthBusy(busy) {
  $("login-button").disabled = busy;
  $("google-login-button").disabled = busy;
}

$("google-login-button").addEventListener("click", async () => {
  if (!client) return;
  setAuthBusy(true);
  $("auth-status").textContent = "Opening Google sign-in...";
  try {
    const { error } = await client.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: `${location.origin}/notes/`,
        queryParams: { prompt: "select_account" },
      },
    });
    if (error) throw error;
  } catch (error) {
    $(
      "auth-status"
    ).textContent = `Could not sign in with Google: ${error.message}`;
  } finally {
    setAuthBusy(false);
  }
});

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!client) return;
  setAuthBusy(true);
  $("auth-status").textContent = "Sending your sign-in link...";
  try {
    const { error } = await client.auth.signInWithOtp({
      email: $("email").value.trim(),
      options: { emailRedirectTo: `${location.origin}/notes/` },
    });
    if (error) throw error;
    $("auth-status").textContent =
      "Check your email. Open the sign-in link on this device to enter your vault.";
  } catch (error) {
    $(
      "auth-status"
    ).textContent = `Could not send sign-in link: ${error.message}`;
  } finally {
    setAuthBusy(false);
  }
});

$("new-note").addEventListener("click", () => {
  if (!ready) return;
  const item = {
    id: crypto.randomUUID(),
    categoryId: activeCategory === "all" ? "inbox" : activeCategory,
    title: "",
    body: "",
    updatedAt: new Date().toISOString(),
  };
  store.data.notes.unshift(item);
  selectedNote = item.id;
  $("search").value = "";
  changed();
  render();
  if (mobileLayout.matches) setSidebarOpen(false);
  $("note-title").focus();
});

$("note-title").addEventListener("input", () => {
  const item = note();
  if (!ready || !item) return;
  item.title = $("note-title").value;
  updateNoteLabel();
  item.updatedAt = new Date().toISOString();
  changed();
  renderNotes(true);
});

$("note-category").addEventListener("change", () => {
  const item = note();
  if (!ready || !item) return;
  item.categoryId = $("note-category").value;
  item.updatedAt = new Date().toISOString();
  activeCategory = item.categoryId;
  changed();
  render();
});

$("delete-note").addEventListener("click", async () => {
  if (!ready || !note()) return;
  const current = store;
  const noteId = selectedNote;
  if (
    !(await confirmAction(
      "Delete note?",
      `Delete “${
        note().title.trim() || "Untitled note"
      }”? This cannot be undone.`,
      "Delete note"
    )) ||
    !ready ||
    store !== current
  )
    return;
  store.data.notes = store.data.notes.filter((item) => item.id !== noteId);
  if (store.data.noteOrder)
    store.data.noteOrder = store.data.noteOrder.filter((id) => id !== noteId);
  selectedNote = visibleNotes()[0]?.id || null;
  changed();
  render();
});

$("search").addEventListener("input", () => {
  if (ready) {
    renderCategories();
    renderNotes();
  }
});
$("toggle-previews").addEventListener("click", () => {
  showPreviews = !showPreviews;
  $("toggle-previews").setAttribute("aria-pressed", String(showPreviews));
  const label = showPreviews ? "Hide note previews" : "Show note previews";
  $("toggle-previews").setAttribute("aria-label", label);
  $("toggle-previews").title = label;
  if (ready) renderNotes();
});

function openFolderDialog(id = null) {
  if (!ready) return;
  editingFolder = id ? { id, store } : null;
  $("category-form").reset();
  $("folder-dialog-title").textContent = id ? "Rename folder" : "New folder";
  $("save-folder").textContent = id ? "Save name" : "Create folder";
  if (id)
    $("category-name").value = store.data.categories.find(
      (folder) => folder.id === id
    ).name;
  $("category-error").textContent = "";
  $("category-dialog").showModal();
  $("category-name").focus();
  if (id) $("category-name").select();
}
$("add-category").addEventListener("click", () => openFolderDialog());
$("cancel-category").addEventListener("click", () =>
  $("category-dialog").close()
);
$("category-dialog").addEventListener("close", () => {
  if (editingFolder?.store === store && ready)
    focusRow("folder", editingFolder.id);
});
$("category-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!ready) return;
  const name = $("category-name").value.trim();
  if (
    editingFolder &&
    (editingFolder.store !== store ||
      !store.data.categories.some((folder) => folder.id === editingFolder.id))
  ) {
    $("category-error").textContent =
      "This folder changed. Cancel and try again.";
    return;
  }
  if (
    !name ||
    store.data.categories.some(
      (category) =>
        category.id !== editingFolder?.id &&
        category.name.toLowerCase() === name.toLowerCase()
    ) ||
    name.toLowerCase() === "all notes"
  ) {
    $("category-error").textContent = "Enter a unique, non-empty folder name.";
    return;
  }
  if (editingFolder) {
    store.data.categories.find(
      (folder) => folder.id === editingFolder.id
    ).name = name;
  } else {
    activeCategory = crypto.randomUUID();
    store.data.categories.push({ id: activeCategory, name });
    selectedNote = null;
  }
  changed();
  if (editingFolder) {
    renderCategories();
    renderNotes();
    updateNoteLabel();
  } else render();
  $("category-dialog").close();
});
$("delete-category").addEventListener("click", async () => {
  if (!ready || ["all", "inbox"].includes(activeCategory)) return;
  const current = store;
  const categoryId = activeCategory;
  const folder = store.data.categories.find(
    (category) => category.id === categoryId
  );
  if (
    !(await confirmAction(
      "Delete folder?",
      `Delete “${folder.name}”? Its notes will move to Inbox, not be deleted.`,
      "Delete folder"
    )) ||
    !ready ||
    store !== current
  )
    return;
  for (const item of store.data.notes)
    if (item.categoryId === categoryId) item.categoryId = "inbox";
  store.data.categories = store.data.categories.filter(
    (category) => category.id !== categoryId
  );
  activeCategory = "inbox";
  changed();
  render();
});

$("retry").addEventListener("click", save);
$("reload").addEventListener("click", async () => {
  const current = store;
  const generation = store?.generation;
  if (
    store?.dirty &&
    !(await confirmAction(
      "Reload cloud copy?",
      "This discards your unsaved draft. Copy unsaved text somewhere safe first if you want to keep your changes.",
      "Discard and reload"
    ))
  )
    return;
  if (store !== current || store?.generation !== generation) return;
  clearTimeout(saveTimer);
  loadCloud(true);
});
$("sign-out").addEventListener("click", async () => {
  if (store?.pending) await save();
  const current = store;
  const generation = store?.generation;
  if (
    store?.dirty &&
    !(await confirmAction(
      "Sign out with unsaved changes?",
      "Your draft is not saved. Copy unsaved text somewhere safe before signing out or it will be discarded.",
      "Discard and sign out"
    ))
  )
    return;
  if (store !== current || store?.generation !== generation) return;
  clearTimeout(saveTimer);
  try {
    const { error } = await client.auth.signOut();
    if (error) throw error;
    await applySession(null);
    $("auth-status").textContent = "Signed out.";
  } catch (error) {
    showError(`Could not sign out: ${error.message}`);
  }
});

window.addEventListener("beforeunload", (event) => {
  if (store?.dirty) {
    event.preventDefault();
    event.returnValue = "";
  }
});
window.addEventListener("online", () => {
  if (store?.dirty) save();
  else loadCloud();
});
function isEditing() {
  return (
    reorderControllers.some((controller) => controller.busy) ||
    $("row-menu").matches(":popover-open") ||
    $("colour-palette").matches(":popover-open") ||
    Boolean(document.querySelector("dialog[open]")) ||
    (document.visibilityState === "visible" &&
      (["note-title", "category-name"].includes(document.activeElement?.id) ||
        $("editor").contains(document.activeElement)))
  );
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    if (store?.dirty) save();
  } else if (!isEditing()) loadCloud();
});
setInterval(() => {
  if (document.visibilityState === "visible" && !isEditing()) loadCloud();
}, 30000);
setInterval(() => {
  if (document.visibilityState === "hidden" && !isEditing()) loadCloud();
}, 10 * 60 * 1000);

async function init() {
  const config = window.NOTES_CONFIG;
  if (!config?.supabaseUrl || !config?.supabaseKey) {
    $("auth-status").textContent =
      "Cloud sync is not configured yet. Follow notes/SETUP.md and fill in notes/config.js to connect your Supabase project.";
    setAuthBusy(true);
    return;
  }
  try {
    const callbackError =
      new URLSearchParams(location.hash.slice(1)).get("error_description") ||
      new URLSearchParams(location.search).get("error_description");
    initEditor();
    if (!window.supabase)
      throw new Error(
        "The sign-in library could not load. Check your connection and reload."
      );
    client = window.supabase.createClient(
      config.supabaseUrl,
      config.supabaseKey
    );
    client.auth.onAuthStateChange((event, session) => {
      if (event !== "INITIAL_SESSION")
        setTimeout(() => applySession(session), 0);
    });
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    await applySession(data.session);
    setAuthBusy(false);
    if (callbackError)
      $("auth-status").textContent = `Sign-in failed: ${callbackError}`;
  } catch (error) {
    $(
      "auth-status"
    ).textContent = `Could not initialize sign-in: ${error.message}`;
    setAuthBusy(true);
  }
}

if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", init, { once: true });
else init();
