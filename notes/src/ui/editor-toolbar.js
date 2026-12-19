import { isSafeLink } from "../domain/content.js";

export function createEditorToolbar({
  $,
  getContext,
  showError,
  onTextChange,
}) {
  if (!window.Quill)
    throw new Error(
      "The note editor could not load. Check your connection and reload."
    );

  let linkSelection = null;
  let colourSelection = null;
  const editor = new window.Quill("#note-body", {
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

  function decorateChecklist() {
    for (const line of editor.root.querySelectorAll("li[data-list]")) {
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
        const index = editor.getIndex(window.Quill.find(line));
        editor.formatLine(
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
    const context = getContext();
    if (!context.ready) return;
    let range = editor.getSelection(true);
    if (range && !range.length) {
      let [blot] = editor.getLeaf(range.index);
      while (blot && blot.statics.blotName !== "link") blot = blot.parent;
      if (blot) range = { index: editor.getIndex(blot), length: blot.length() };
    }
    if (!range?.length) {
      showError(
        "Select the text you want to link, or place the cursor inside an existing link."
      );
      return;
    }
    const current = editor.getFormat(range).link;
    linkSelection = {
      range,
      noteId: context.selectedNote,
      store: context.store,
      generation: context.store.generation,
      content: JSON.stringify(editor.getContents().ops),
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
    const context = getContext();
    if (
      !selection ||
      !context.ready ||
      context.store !== selection.store ||
      context.selectedNote !== selection.noteId ||
      context.store.generation !== selection.generation ||
      JSON.stringify(editor.getContents().ops) !== selection.content
    ) {
      $("link-error").textContent =
        "This note changed while the dialog was open. Cancel and select the text again.";
      return;
    }
    editor.history.cutoff();
    editor.formatText(
      selection.range.index,
      selection.range.length,
      "link",
      url || false,
      "user"
    );
    editor.history.cutoff();
    $("link-dialog").close();
    editor.setSelection(
      selection.range.index,
      selection.range.length,
      "silent"
    );
  }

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
    const context = getContext();
    if (
      !context.ready ||
      context.store !== selection.store ||
      context.selectedNote !== selection.noteId ||
      context.store.generation !== selection.generation ||
      JSON.stringify(editor.getContents().ops) !== selection.content
    ) {
      showError(
        "This note changed while choosing a colour. Select the text and try again."
      );
      return;
    }
    editor.setSelection(selection.range, "silent");
    if (selection.range.length) {
      editor.formatText(selection.range, selection.format, value, "user");
    } else {
      editor.format(selection.format, value, "user");
    }
    editor.focus();
  }

  function openColourPalette(format, trigger) {
    const context = getContext();
    if (!context.ready) return;
    if (colourSelection?.trigger === trigger) {
      closeColourPalette(true);
      return;
    }
    closeColourPalette();
    const range = editor.getSelection(true);
    if (!range) return;
    colourSelection = {
      range,
      format,
      trigger,
      store: context.store,
      noteId: context.selectedNote,
      generation: context.store.generation,
      content: JSON.stringify(editor.getContents().ops),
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
    const current = editor.getFormat(range)[format];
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

  $("link-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const url = $("link-url").value.trim();
    if (!isSafeLink(url)) {
      $("link-error").textContent =
        "Enter a valid http:// or https:// address.";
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

  editor.root.setAttribute("role", "textbox");
  editor.root.setAttribute("aria-label", "Note content");
  editor.root.setAttribute("aria-multiline", "true");
  editor.root.spellcheck = false;
  editor.root.addEventListener("click", (event) => {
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
  editor.on("editor-change", () => {
    if ($("text-style").selectedIndex < 0 && !editor.getSelection())
      $("text-style").value = "";
    const selection = editor.getSelection();
    if (selection) {
      const formats = editor.getFormat(selection);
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
  editor.on("text-change", (_delta, _old, source) => {
    decorateChecklist();
    onTextChange(source, structuredClone({ ops: editor.getContents().ops }));
  });

  return { editor, closeColourPalette, decorateChecklist };
}
