import { SQLRepo } from "./data/sql-repo.js";
import { DeviceRepo } from "./data/device-repo.js";
import { NotesManager } from "./application/notes-manager.js";
import { SyncCoordinator } from "./application/sync-coordinator.js";
import { getAdminAuth, rememberNotes, signInURL } from "../../admin/js/auth.js";
import {
  orderedNotes,
  moveInOrder,
  insertInOrder,
} from "./domain/organization.js";
import { enableReordering } from "./ui/reorder.js";
import { createEditorToolbar } from "./ui/editor-toolbar.js";
import { setupSidebar } from "./ui/sidebar.js";
import { contentFromText, contentText } from "./domain/content.js";
import { friendlyError, isTransientNetworkError } from "./domain/errors.js";
import { recordDiagnostic } from "./observability/diagnostics.js";
import { diagnosticError } from "./observability/diagnostic-event.js";
import { traceRequest } from "./observability/request-diagnostics.js";
import { setTelemetryUser } from "./observability/posthog.js";

const $ = (id) => document.getElementById(id);
let client;
let auth;
let store;
let activeCategory = "all";
let selectedNote = null;
let coordinator;
let editorVersion = 0;
let renderedNoteId;
let renderedContent;
let noteLimit = 100;
let searchMatches = null;
let searchVersion = 0;
let searchTimer;
let searchOffset = 0;
let searchHasMore = false;
let searchLoading = false;
let signingOut = false;
let pendingEditorDraft = null;
let transientBanner = false;
let ready = false;
let loading = false;
let sessionVersion = 0;
let richEditor;
let editorToolbar;
let confirmPending = false;
let showPreviews = false;
let rowMenu = null;
let editingFolder = null;
const noteDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const sidebar = setupSidebar({
  $,
  closeRowMenu,
  isReady: () => ready,
  openSwitcher,
});
const { mobileLayout } = sidebar;
const setSidebarOpen = sidebar.setOpen;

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

function showError(message, transient = false) {
  transientBanner = transient;
  $("workspace-error-message").textContent = message;
  $("workspace-error").hidden = false;
}

function clearError() {
  transientBanner = false;
  $("workspace-error").hidden = true;
  $("workspace-error-message").textContent = "";
}

$("dismiss-workspace-error").addEventListener("click", clearError);

function status(state) {
  const labels = {
    saved: "Synced to cloud",
    saving: "Saving...",
    dirty: store?.device.remember
      ? "Saved on device · awaiting sync"
      : "Unsaved changes",
    error: "Sync failed",
    conflict: "Sync conflict",
  };
  $("sync-status").textContent = labels[state];
  $("sync-status").dataset.state = state;
  $("retry").hidden = state !== "error";
  $("reload").hidden = state !== "conflict";
  if (state === "saved" && !store?.conflict && transientBanner) {
    recordDiagnostic("sync.recovered");
    clearError();
  }
}

async function save() {
  if (!store || !ready) return;
  const current = store;
  try {
    await flushEditorDraft();
    await current.save();
    if (store === current && !current.conflict) clearError();
  } catch (error) {
    if (store === current) {
      recordDiagnostic("save.error", {
        ...diagnosticError(error),
      });
      showError(friendlyError(error), isTransientNetworkError(error));
    }
  }
}

function changed() {
  coordinator?.edited();
}

async function flushEditorDraft() {
  const draft = pendingEditorDraft;
  if (!draft || draft.store !== store) return;
  await draft.store.editNote(draft.id, draft.patch);
  if (pendingEditorDraft === draft) pendingEditorDraft = null;
}

function saveEditorDraft(id, patch) {
  pendingEditorDraft = {
    store,
    id,
    patch: {
      ...(pendingEditorDraft?.id === id && pendingEditorDraft.store === store
        ? pendingEditorDraft.patch
        : {}),
      ...patch,
    },
  };
  return flushEditorDraft();
}

async function action(work) {
  try {
    return await work();
  } catch (error) {
    status("error");
    recordDiagnostic("app.error", diagnosticError(error));
    showError(friendlyError(error), isTransientNetworkError(error));
  }
}

function refreshView() {
  if (!store || !ready || isEditing()) return;
  if (!store.data.categories.some((item) => item.id === activeCategory))
    activeCategory = "all";
  if (!store.data.notes.some((item) => item.id === selectedNote))
    selectedNote = visibleNotes()[0]?.id || null;
  render();
}

function note() {
  return store.data.notes.find((item) => item.id === selectedNote);
}

function visibleNotes() {
  const query = $("search").value.trim().toLowerCase();
  return orderedNotes(store.data).filter(
    (item) =>
      (activeCategory === "all" || item.categoryId === activeCategory) &&
      (!query ||
        searchMatches?.has(item.id) ||
        `${item.title}\n${item.body || item.preview || ""}`
          .toLowerCase()
          .includes(query))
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

async function applyOrder(kind, ids) {
  await store.reorder(kind, ids);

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
  button.addEventListener("click", () =>
    action(async () => {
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
      await applyOrder(context.kind, ids);
      focusRow(context.kind, context.id);
      announceMove(
        `${context.kind === "folder" ? "Folder" : "Note"} moved ${
          direction < 0 ? "up" : "down"
        }.`
      );
    })
  );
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
    onDrop: (id, targetId, after, context) =>
      action(async () => {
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
          await applyOrder(kind, ids);
          announceMove(
            `${
              kind === "folder" ? "Folder" : "Note"
            } moved. Order will sync to the cloud.`
          );
        } else announceMove("Order unchanged.");
        focusRow(kind, id);
      }),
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
        noteLimit = 100;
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
  const count = item?.loaded
    ? Array.from(item.body).length
    : item?.characterCount || 0;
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
    (item.body || item.preview || "").slice(0, 100) || "No content yet";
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
    Math.min(notes.length, noteLimit) === rows.length &&
    notes
      .slice(0, noteLimit)
      .every((item, index) => rows[index].dataset.itemId === item.id)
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
    ...notes.slice(0, noteLimit).map((item) => {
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
  $("load-more-notes").hidden = notes.length <= noteLimit && !searchHasMore;
  $("load-more-notes").textContent = searchHasMore
    ? "Show more search results"
    : "Show more notes";
  $("load-more-notes").disabled = searchLoading;
  updateNoteStatus();
}

async function renderEditor() {
  const version = ++editorVersion;
  const current = store;
  const id = selectedNote;
  editorToolbar.closeColourPalette();
  let item = note();
  $("editor").hidden = !item;
  $("empty-editor").hidden = Boolean(item);
  $("note-title").value = item?.title || "";
  updateNoteLabel();
  $("note-title").disabled = Boolean(item && !item.loaded);
  $("note-category").disabled = Boolean(item && !item.loaded);
  $("delete-note").disabled = Boolean(item && !item.loaded);
  richEditor.enable(Boolean(item?.loaded));
  $("editor").setAttribute("aria-busy", String(Boolean(item && !item.loaded)));
  if (item && !item.loaded) {
    richEditor.setContents([{ insert: "\n" }], "silent");
    try {
      item = await current.getNote(id);
    } catch (error) {
      if (current === store && version === editorVersion)
        showError(friendlyError(error), isTransientNetworkError(error));
      return;
    }
    if (current !== store || version !== editorVersion || selectedNote !== id)
      return;
    $("note-title").disabled = false;
    $("note-category").disabled = false;
    $("delete-note").disabled = false;
    richEditor.enable(true);
  }
  $("editor").setAttribute("aria-busy", "false");
  const content = item?.content || contentFromText(item?.body || "");
  const renderKey = item?.content || item?.body || null;
  if (
    renderedNoteId !== id ||
    (renderedContent !== renderKey &&
      JSON.stringify(richEditor.getContents().ops) !==
        JSON.stringify(content.ops))
  ) {
    richEditor.setContents(content, "silent");
    richEditor.history.clear();
  }
  renderedNoteId = id;
  renderedContent = renderKey;
  $("note-category").value = item?.categoryId || "inbox";
  editorToolbar.decorateChecklist();
  updateNoteStatus();
}

function initEditor() {
  editorToolbar = createEditorToolbar({
    $,
    getContext: () => ({ ready, store, selectedNote }),
    showError,
    onTextChange(source, content) {
      const item = store && note();
      if (source !== "user" || !ready || !item) return;
      action(async () => {
        await saveEditorDraft(item.id, { content, body: contentText(content) });
        changed();
        renderNotes(true);
      });
    },
  });
  richEditor = editorToolbar.editor;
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
    reorderControllers.some((controller) => controller.busy)
  )
    return;
  loading = true;
  const current = store;
  try {
    if (force && current.dirty) await current.resolveConflicts(true);
    else await current.load();
    if (current !== store) return;
    ready = true;
    document.querySelector(".content-grid").inert = false;
    $("new-note").disabled = false;
    $("quick-new-note").disabled = false;
    $("add-category").disabled = false;
    $("delete-category").disabled = false;
    if (
      !current.data.categories.some(
        (category) => category.id === activeCategory
      )
    )
      activeCategory = "all";
    if (!current.data.notes.some((item) => item.id === selectedNote))
      selectedNote = visibleNotes()[0]?.id || null;
    render();
    if (!current.conflict) clearError();
    $("reload").hidden = !current.conflict;
  } catch (error) {
    if (current !== store) return;
    recordDiagnostic("sync.error", diagnosticError(error));
    showError(friendlyError(error), isTransientNetworkError(error));
    $("sync-status").textContent = "Could not load vault";
    $("sync-status").dataset.state = "error";
    $("retry").hidden = false;
    if (current.state.initialized) {
      ready = true;
      document.querySelector(".content-grid").inert = false;
      for (const id of [
        "new-note",
        "quick-new-note",
        "add-category",
        "delete-category",
      ])
        $(id).disabled = false;
      selectedNote ||= visibleNotes()[0]?.id || null;
      render();
    }
  } finally {
    if (current === store) loading = false;
  }
}

async function applySession(session) {
  if (session?.user.id === store?.userId) return;
  const version = ++sessionVersion;
  closeRowMenu();
  reorderControllers.forEach((controller) => controller.cancel());
  coordinator?.stop();
  const previous = store;
  store = null;
  previous
    ?.close()
    .catch((error) =>
      console.error("Could not close the previous Notes device store.", error)
    );
  ready = false;
  loading = false;
  selectedNote = null;
  renderedNoteId = null;
  renderedContent = null;
  pendingEditorDraft = null;
  editorVersion++;
  activeCategory = "all";
  $("search").value = "";
  searchMatches = null;
  searchHasMore = false;
  searchLoading = false;
  searchOffset = 0;
  clearTimeout(searchTimer);
  searchVersion++;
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
  $("admin-auth-panel").hidden = false;
  if (!session) return;

  const remember = rememberNotes();
  const namespace = `${new URL(window.NOTES_CONFIG.supabaseUrl).hostname}-${
    session.user.id
  }`;
  store = new NotesManager({
    repo: new SQLRepo(client),
    device: new DeviceRepo(namespace, { remember }),
    userId: session.user.id,
    onStatus: (state, error) => {
      if (version !== sessionVersion) return;
      status(state);
      if (error) {
        recordDiagnostic("sync.status_error", {
          ...diagnosticError(error),
        });
        showError(friendlyError(error), isTransientNetworkError(error));
      }
      if (state === "conflict")
        showError(
          "Some changes conflict with another device. Local drafts are preserved. Use Resolve conflicts; unrelated notes can still sync."
        );
    },
  });
  try {
    await store.open();
  } catch (error) {
    if (version === sessionVersion)
      $("admin-auth-status").textContent = friendlyError(error);
    return;
  }
  if (version !== sessionVersion) return;
  coordinator = new SyncCoordinator(store, {
    beforeSync: flushEditorDraft,
    canRefresh: () => !isEditing(),
    onError: (error, meta) => {
      if (version !== sessionVersion) return;
      recordDiagnostic("sync.error", {
        ...diagnosticError(error),
        durationMs: meta?.durationMs,
      });
      showError(friendlyError(error), isTransientNetworkError(error));
    },
    onRefresh: (meta) => {
      if (version !== sessionVersion) return;
      if (meta?.updated)
        recordDiagnostic("sync.updated", { durationMs: meta.durationMs });
      if (!store?.conflict && transientBanner) {
        recordDiagnostic("sync.recovered");
        clearError();
      }
      refreshView();
    },
  });
  render();
  $("workspace").hidden = false;
  $("admin-auth-panel").hidden = true;
  $("account").textContent = session.user.email;
  document.querySelector(".content-grid").inert = true;
  $("new-note").disabled = true;
  $("quick-new-note").disabled = true;
  $("add-category").disabled = true;
  $("delete-category").disabled = true;
  $("sync-status").textContent = "Loading...";
  $("sync-status").dataset.state = "loading";
  if (store.state.initialized && store.data.categories.length) {
    ready = true;
    document.querySelector(".content-grid").inert = false;
    for (const id of [
      "new-note",
      "quick-new-note",
      "add-category",
      "delete-category",
    ])
      $(id).disabled = false;
    selectedNote = visibleNotes()[0]?.id || null;
    render();
  }
  await loadCloud();
  if (version === sessionVersion) coordinator.start();
}

$("new-note").addEventListener("click", () =>
  action(async () => {
    if (!ready) return;
    const folderId = activeCategory === "all" ? "inbox" : activeCategory;
    selectedNote = await store.createNote(folderId);

    $("search").value = "";
    searchMatches = null;
    searchHasMore = false;
    searchLoading = false;
    searchVersion++;
    changed();
    render();
    if (mobileLayout.matches) setSidebarOpen(false);
    $("note-title").focus();
  })
);

$("note-title").addEventListener("input", () => {
  const title = $("note-title").value;
  const item = note();
  if (!ready || !item) return;
  action(async () => {
    await saveEditorDraft(item.id, { title });
    updateNoteLabel();
    changed();
    renderNotes(true);
  });
});

$("note-category").addEventListener("change", () =>
  action(async () => {
    const item = note();
    if (!ready || !item) return;
    const categoryId = $("note-category").value;
    await store.editNote(item.id, { categoryId });

    activeCategory = categoryId;
    changed();
    render();
  })
);

$("delete-note").addEventListener("click", () =>
  action(async () => {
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
    await store.deleteNote(noteId);

    selectedNote = visibleNotes()[0]?.id || null;
    changed();
    render();
  })
);

$("search").addEventListener("input", () => {
  noteLimit = 100;
  searchMatches = null;
  searchOffset = 0;
  searchHasMore = false;
  searchLoading = false;
  const version = ++searchVersion;
  clearTimeout(searchTimer);
  if (ready) {
    renderCategories();
    renderNotes();
  }
  const query = $("search").value.trim();
  if (ready && query) {
    const current = store;
    searchTimer = setTimeout(
      () =>
        action(async () => {
          const matches = new Set();
          const page = await current.search(query, 0);
          if (version !== searchVersion || current !== store) return;
          for (const item of page) matches.add(item.id);
          searchOffset = page.length;
          searchHasMore = page.length === 100;
          searchMatches = matches;

          renderNotes();
        }),
      250
    );
  }
});
$("load-more-notes").addEventListener("click", () => {
  if (searchLoading) return;
  noteLimit += 100;
  renderNotes();
  if (searchHasMore) {
    searchLoading = true;
    $("load-more-notes").disabled = true;
    const query = $("search").value.trim(),
      version = searchVersion,
      current = store;
    action(async () => {
      let page;
      try {
        page = await current.search(query, searchOffset);
      } finally {
        if (version === searchVersion) {
          searchLoading = false;
          $("load-more-notes").disabled = false;
        }
      }
      if (version !== searchVersion || store !== current) return;
      for (const item of page) searchMatches.add(item.id);
      searchOffset += page.length;
      searchHasMore = page.length === 100;
      renderNotes();
    });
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
  action(async () => {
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
      $("category-error").textContent =
        "Enter a unique, non-empty folder name.";
      return;
    }
    if (editingFolder) {
      await store.saveFolder(editingFolder.id, name);
    } else {
      activeCategory = crypto.randomUUID();
      await store.saveFolder(activeCategory, name);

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
});
$("delete-category").addEventListener("click", () =>
  action(async () => {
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
    await store.deleteFolder(categoryId);

    activeCategory = "inbox";
    changed();
    render();
  })
);

$("retry").addEventListener("click", () =>
  ready ? coordinator.run() : loadCloud()
);
$("reload").addEventListener("click", async () => {
  const current = store;
  const generation = store?.generation;
  if (
    store?.dirty &&
    !(await confirmAction(
      "Recover local notes?",
      "Local note drafts will be preserved as new recovered copies. Pending folder, delete and ordering actions will be replaced by cloud state. The original cloud notes will not be overwritten.",
      "Recover copies and sync"
    ))
  )
    return;
  if (store !== current || store?.generation !== generation) return;

  loadCloud(true);
});
function promptSignOut(dirty) {
  if (confirmPending) return Promise.resolve(null);
  confirmPending = true;
  const dialog = $("sign-out-dialog");
  $("sign-out-title").textContent = dirty
    ? "Sign out with unsaved changes?"
    : "Sign out?";
  $("sign-out-message").textContent = dirty
    ? "Your draft is not saved. Copy unsaved text somewhere safe before signing out or it will be discarded."
    : "Signing out clears saved notes from this browser.";
  $("sign-out-all-devices").checked = false;
  $("confirm-sign-out").textContent = dirty
    ? "Discard and sign out"
    : "Sign out";
  dialog.returnValue = "cancel";
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        confirmPending = false;
        resolve(
          dialog.returnValue === "confirm"
            ? { allDevices: $("sign-out-all-devices").checked }
            : null
        );
      },
      { once: true }
    );
    dialog.showModal();
  });
}

$("sign-out").addEventListener("click", async () => {
  if (store?.pending) await save();
  const current = store;
  const choice = await promptSignOut(Boolean(store?.dirty));
  if (!choice) return;
  if (store !== current) return;
  const scope = choice.allDevices ? "global" : "local";
  let signedOut = false;
  try {
    coordinator?.stop();
    signingOut = true;
    const localStore = store;
    const { error } =
      scope === "global"
        ? await traceRequest("auth.signout", () =>
            client.auth.signOut({ scope: "global" })
          )
        : await traceRequest("auth.signout", () =>
            client.auth.signOut({ scope: "local" })
          );
    if (error) throw error;
    signedOut = true;

    recordDiagnostic("auth.signout", { scope });
    setTelemetryUser(null);
    if (localStore) {
      await localStore.tail;
      await localStore.clearDevice();
    }
    await applySession(null);
    location.replace(signInURL("/admin/notes/"));
  } catch (error) {
    if (signedOut) {
      await applySession(null);
      location.replace(signInURL("/admin/notes/", "clearing"));
    } else {
      coordinator?.start();
      showError(friendlyError(error), isTransientNetworkError(error));
    }
  } finally {
    signingOut = false;
  }
});

let switcherIndex = 0;
let switcherItems = [];

function renderSwitcher() {
  if (!store) return;
  const query = $("switcher-input").value.trim().toLowerCase();
  const folderNames = new Map(
    store.data.categories.map((folder) => [folder.id, folder.name])
  );
  const folders = [{ id: "all", name: "All notes" }, ...store.data.categories]
    .filter((folder) => !query || folder.name.toLowerCase().includes(query))
    .map((folder) => ({
      kind: "folder",
      id: folder.id,
      label: folder.name,
      meta: "Folder",
    }));
  const notes = orderedNotes(store.data)
    .filter(
      (item) =>
        !query ||
        `${item.title}\n${item.body || item.preview || ""}`
          .toLowerCase()
          .includes(query)
    )
    .slice(0, 30)
    .map((item) => ({
      kind: "note",
      id: item.id,
      folderId: item.categoryId,
      label: item.title.trim() || "Untitled note",
      meta: folderNames.get(item.categoryId) || "Inbox",
    }));
  switcherItems = [...notes, ...folders].slice(0, 40);
  switcherIndex = Math.min(
    switcherIndex,
    Math.max(0, switcherItems.length - 1)
  );
  $("switcher-empty").hidden = switcherItems.length > 0;
  $("switcher-list").replaceChildren(
    ...switcherItems.map((entry, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "switcher-item";
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", String(index === switcherIndex));
      const label = document.createElement("span");
      label.textContent = entry.label;
      const meta = document.createElement("small");
      meta.textContent = entry.meta;
      button.append(label, meta);
      button.addEventListener("click", () => selectSwitcherItem(entry));
      return button;
    })
  );
}

function selectSwitcherItem(entry) {
  if (!entry || !store) return;

  $("switcher-dialog").close();
  if (entry.kind === "folder") {
    activeCategory = entry.id;
    selectedNote = visibleNotes()[0]?.id || null;
  } else {
    if (activeCategory !== "all" && activeCategory !== entry.folderId)
      activeCategory = entry.folderId;
    selectedNote = entry.id;
  }
  render();
  if (mobileLayout.matches) setSidebarOpen(false);
}

function openSwitcher() {
  if (!ready || !store) return;
  const dialog = $("switcher-dialog");
  if (dialog.open) return;
  $("switcher-input").value = "";
  switcherIndex = 0;
  renderSwitcher();
  dialog.showModal();
  $("switcher-input").focus();
}

$("switcher-input").addEventListener("input", () => {
  switcherIndex = 0;
  renderSwitcher();
});
$("switcher-input").addEventListener("keydown", (event) => {
  if (!switcherItems.length) return;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    switcherIndex = (switcherIndex + 1) % switcherItems.length;
    renderSwitcher();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    switcherIndex =
      (switcherIndex - 1 + switcherItems.length) % switcherItems.length;
    renderSwitcher();
  } else if (event.key === "Enter") {
    event.preventDefault();
    selectSwitcherItem(switcherItems[switcherIndex]);
  }
});
$("close-switcher").addEventListener("click", () =>
  $("switcher-dialog").close()
);

window.addEventListener("beforeunload", (event) => {
  if (store?.dirty || pendingEditorDraft?.store === store) {
    event.preventDefault();
    event.returnValue = "";
  }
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

document.addEventListener("focusout", () => setTimeout(refreshView, 0));

async function init() {
  try {
    initEditor();
    auth = getAdminAuth();
    client = auth.client;
    auth.subscribe((session, error) => {
      if (signingOut) return;
      if (session && store && session.user.id === store.userId) {
        if (error) {
          recordDiagnostic("sync.status_error", {
            operation: "auth.user",
            ...diagnosticError(error),
          });
          showError(
            "Could not recheck your session because of a connection problem. The already-verified editor remains open; pending drafts are preserved.",
            true
          );
        } else {
          recordDiagnostic("request.recovered", {
            operation: "auth.refresh",
          });
          if (transientBanner) clearError();
          coordinator?.start();
          coordinator?.run();
        }
        return;
      }
      action(async () => {
        await applySession(session);
        if (!session)
          location.replace(
            signInURL("/admin/notes/", error ? "verify" : undefined)
          );
      });
    });
    const session = await auth.requireSession();
    if (session) {
      await applySession(session);
      recordDiagnostic("app.ready");
    }
  } catch (error) {
    $("admin-auth-status").textContent = `Could not open Notes: ${friendlyError(
      error
    )}`;
  }
}

if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", init, { once: true });
else init();
