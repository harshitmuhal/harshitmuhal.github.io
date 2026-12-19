import test from "node:test";
import assert from "node:assert/strict";
import {
  contentFromText,
  contentText,
  isSafeLink,
  migrateLegacyTasks,
  validateContent,
} from "../../src/domain/content.js";
import {
  emptyVault,
  validateVault,
  VaultStore,
} from "../../src/legacy/vault.js";

test("legacy notes support paragraphs, headings and multiple independent checklists", () => {
  const content = contentFromText(
    "A paragraph\n\n# Work\n- [ ] First\n- [x] Done\n\n## Home\n- [ ] Second\n- A bullet"
  );
  assert.equal(validateContent(content), true);
  assert.deepEqual(
    content.ops.filter((op) => op.attributes).map((op) => op.attributes),
    [
      { header: 1 },
      { list: "unchecked" },
      { list: "checked" },
      { header: 2 },
      { list: "unchecked" },
      { list: "bullet" },
    ]
  );
  assert.equal(
    contentText(content),
    "A paragraph\n\nWork\nFirst\nDone\n\nHome\nSecond\nA bullet"
  );
});

test("plain text and markup-looking text stay literal", () => {
  const text = '<script>alert("literal")</script>\nA <b>thought</b>\n';
  const content = contentFromText(text);
  assert.equal(contentText(content), text);
  assert.equal(validateContent(content), true);
});

test("legacy tasks migrate once into a note without losing completion or existing notes", () => {
  const vault = emptyVault();
  vault.notes.push({
    id: "existing",
    categoryId: "inbox",
    title: "Keep me",
    body: "Original",
    updatedAt: "2026-11-22T00:00:00.000Z",
  });
  vault.tasks.push(
    { id: "a", text: "Open task", done: false },
    { id: "b", text: "Finished task", done: true }
  );
  assert.equal(
    migrateLegacyTasks(vault, "migrated", "2026-11-22T01:00:00.000Z"),
    true
  );
  assert.equal(vault.notes[0].body, "Original");
  assert.equal(vault.notes[1].title, "Things to do");
  assert.deepEqual(
    vault.notes[1].content.ops
      .filter((op) => op.attributes?.list)
      .map((op) => op.attributes.list),
    ["unchecked", "checked"]
  );
  assert.deepEqual(vault.tasks, []);
  assert.equal(
    migrateLegacyTasks(vault, "another", "2026-11-22T01:00:00.000Z"),
    false
  );
  assert.equal(vault.notes.length, 2);
  assert.equal(validateVault(vault), vault);
});

test("rich content rejects embeds and unsupported attributes", () => {
  for (const content of [
    { ops: [{ insert: { image: "https://example.com" } }] },
    {
      ops: [{ insert: "text\n", attributes: { link: "javascript:alert(1)" } }],
    },
    { ops: [{ insert: "text\n", attributes: { header: 7 } }] },
    { ops: [{ insert: "text without a terminal newline" }] },
  ])
    assert.equal(validateContent(content), false);
  const vault = emptyVault();
  vault.notes.push({
    id: "bad",
    categoryId: "inbox",
    title: "",
    body: "",
    content: { ops: [{ insert: { image: "bad" } }] },
    updatedAt: "2026-11-22T00:00:00.000Z",
  });
  assert.throws(() => validateVault(vault), /unsupported format/);
});

test("hyperlinks accept valid web URLs and reject unsafe or malformed targets", () => {
  for (const link of [
    "https://example.com/path?q=notes#section",
    "http://localhost:8000/notes/",
  ]) {
    const content = {
      ops: [
        { insert: "Linked text", attributes: { link, bold: true } },
        { insert: "\n" },
      ],
    };
    assert.equal(isSafeLink(link), true);
    assert.equal(validateContent(content), true);
    assert.equal(contentText(content), "Linked text");
  }
  for (const link of [
    "javascript:alert(1)",
    "data:text/html,test",
    "mailto:test@example.com",
    "//example.com",
    "https://",
    "https://example.com/\npath",
    "",
    1,
    null,
  ]) {
    assert.equal(isSafeLink(link), false);
    assert.equal(
      validateContent({
        ops: [{ insert: "Text", attributes: { link } }, { insert: "\n" }],
      }),
      false
    );
  }
});

test("nested list content accepts Quill indent levels and rejects invalid levels", () => {
  for (const list of ["bullet", "ordered", "checked", "unchecked"]) {
    for (const indent of [1, 2, 8]) {
      const content = {
        ops: [
          { insert: "Nested item" },
          { insert: "\n", attributes: { list, indent } },
        ],
      };
      assert.equal(validateContent(content), true);
      assert.equal(contentText(content), "Nested item");
    }
  }
  for (const indent of [-1, 0, 9, 1.5, "1", true, null]) {
    assert.equal(
      validateContent({
        ops: [
          { insert: "Invalid item" },
          { insert: "\n", attributes: { list: "unchecked", indent } },
        ],
      }),
      false
    );
  }
});

test("underline and text/highlight colours are preserved while unsafe style values are rejected", () => {
  const content = {
    ops: [
      {
        insert: "Marked text",
        attributes: {
          underline: true,
          color: "#2563eb",
          background: "#ffe58f",
        },
      },
      { insert: "\n" },
    ],
  };
  assert.equal(validateContent(content), true);
  assert.equal(contentText(content), "Marked text");
  for (const key of ["color", "background"]) {
    for (const value of [
      "url(javascript:alert(1))",
      "red;display:none",
      "#12345g",
      "",
      false,
      null,
      "notacolour",
      "rgba(256, 0, 0, 0.5)",
      "rgba(0, 0, 0, 2)",
    ]) {
      assert.equal(
        validateContent({
          ops: [
            { insert: "Text", attributes: { [key]: value } },
            { insert: "\n" },
          ],
        }),
        false
      );
    }
    for (const key of ["color", "background"]) {
      for (const value of [
        "red",
        "Yellow",
        "rebeccapurple",
        "#fff",
        "#ffff",
        "#12345678",
        "rgba(255, 0, 0, 0.5)",
      ]) {
        assert.equal(
          validateContent({
            ops: [
              { insert: "Pasted colour", attributes: { [key]: value } },
              { insert: "\n" },
            ],
          }),
          true
        );
      }
    }
  }
  assert.equal(
    validateContent({
      ops: [
        { insert: "Text", attributes: { underline: "yes" } },
        { insert: "\n" },
      ],
    }),
    false
  );
});

test("headings, hyperlinks and nested bullet, numbered and checkbox lists survive a cloud save and reload", async () => {
  let row = null;
  const client = {
    from() {
      let values;
      const query = {
        select() {
          return query;
        },
        eq() {
          return query;
        },
        insert(value) {
          values = value;
          return query;
        },
        async maybeSingle() {
          if (values) row = structuredClone(values);
          return { data: structuredClone(row), error: null };
        },
      };
      return query;
    },
  };
  const first = new VaultStore(client, "owner");
  await first.load();
  const content = contentFromText(
    "# Today\n- [x] Ship it\n\n## Tomorrow\n- [ ] Next step"
  );
  content.ops.push(
    { insert: "First numbered item" },
    { insert: "\n", attributes: { list: "ordered" } },
    { insert: "Nested numbered item" },
    { insert: "\n", attributes: { list: "ordered", indent: 1 } },
    { insert: "Nested bullet" },
    { insert: "\n", attributes: { list: "bullet", indent: 1 } },
    { insert: "Nested task" },
    { insert: "\n", attributes: { list: "unchecked", indent: 2 } },
    { insert: "Completed subtask" },
    { insert: "\n", attributes: { list: "checked", indent: 2 } },
    {
      insert: "Project page",
      attributes: {
        link: "https://example.com/project",
        bold: true,
        underline: true,
        color: "#2563eb",
        background: "#ffe58f",
      },
    },
    { insert: "\n", attributes: { list: "unchecked", indent: 1 } }
  );
  first.data.notes.push({
    id: "note",
    title: "Plans",
    body: contentText(content),
    content,
    categoryId: "inbox",
    updatedAt: "2026-11-22T00:00:00.000Z",
  });
  first.changed();
  await first.save();
  const second = new VaultStore(client, "owner");
  await second.load();
  assert.deepEqual(second.data.notes[0].content, content);
});
