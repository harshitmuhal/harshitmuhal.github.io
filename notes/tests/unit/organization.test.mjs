import test from "node:test";
import assert from "node:assert/strict";
import {
  orderedNotes,
  moveInOrder,
  insertInOrder,
} from "../../src/domain/organization.js";
import {
  emptyVault,
  validateVault,
  VaultStore,
} from "../../src/legacy/vault.js";

function fixture() {
  const vault = emptyVault();
  vault.categories.push({ id: "work", name: "Work" });
  vault.notes = [
    {
      id: "a",
      title: "First",
      body: "",
      categoryId: "work",
      updatedAt: "2026-12-01T10:00:00Z",
    },
    {
      id: "b",
      title: "Other folder",
      body: "",
      categoryId: "inbox",
      updatedAt: "2026-12-01T09:00:00Z",
    },
    {
      id: "c",
      title: "Last",
      body: "",
      categoryId: "work",
      updatedAt: "2026-12-01T08:00:00Z",
    },
  ];
  return vault;
}

test("legacy notes keep recent-first order until manually arranged; edits then keep their position", () => {
  const vault = fixture();
  assert.deepEqual(
    orderedNotes(vault).map((note) => note.id),
    ["a", "b", "c"]
  );
  vault.noteOrder = ["c", "b", "a"];
  vault.notes[0].updatedAt = "2026-12-02T00:00:00Z";
  assert.deepEqual(
    orderedNotes(vault).map((note) => note.id),
    ["c", "b", "a"]
  );
  vault.notes.push({ ...vault.notes[0], id: "new" });
  assert.deepEqual(
    orderedNotes(vault).map((note) => note.id),
    ["new", "c", "b", "a"]
  );
});

test("reordering a filtered folder leaves hidden notes in place and handles boundaries", () => {
  const order = ["a", "b", "c"];
  assert.equal(moveInOrder(order, "c", -1, ["a", "c"]), true);
  assert.deepEqual(order, ["c", "b", "a"]);
  assert.equal(moveInOrder(order, "c", -1, ["c", "a"]), false);
  assert.equal(moveInOrder(order, "a", 1, ["c", "a"]), false);
});

test("invalid saved note order is rejected without changing legacy vault support", () => {
  for (const noteOrder of [["a", "a"], ["missing"], [1], "a"]) {
    const vault = fixture();
    vault.noteOrder = noteOrder;
    assert.throws(() => validateVault(vault), /unsupported format/);
  }
  assert.equal(validateVault(fixture()).notes.length, 3);
});

test("dragging inserts an item instead of swapping it with the destination", () => {
  const ids = ["a", "b", "c", "d"];
  assert.equal(insertInOrder(ids, "a", "d", true), true);
  assert.deepEqual(ids, ["b", "c", "d", "a"]);
  assert.equal(insertInOrder(ids, "a", "c", false), true);
  assert.deepEqual(ids, ["b", "a", "c", "d"]);
  assert.equal(insertInOrder(ids, "a", "c", false), false);
  assert.equal(insertInOrder(ids, "a", "a", true), false);
});

test("dragging within a folder preserves hidden notes and rejects stale targets", () => {
  const ids = ["a", "hidden", "b", "c"];
  assert.equal(insertInOrder(ids, "a", "c", true, ["a", "b", "c"]), true);
  assert.deepEqual(ids, ["b", "hidden", "c", "a"]);
  assert.throws(
    () => insertInOrder(ids, "a", "missing", false, ["a", "b", "c"]),
    /order changed/
  );
  assert.deepEqual(ids, ["b", "hidden", "c", "a"]);
});

test("renamed folders and custom folder/note order survive a cloud save and another device load", async () => {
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
  first.data = fixture();
  first.data.categories.reverse();
  first.data.categories[0].name = "Projects";
  first.data.noteOrder = ["c", "b", "a"];
  first.changed();
  await first.save();
  const second = new VaultStore(client, "owner");
  await second.load();
  assert.equal(second.data.categories[0].name, "Projects");
  assert.deepEqual(
    orderedNotes(second.data).map((note) => note.id),
    ["c", "b", "a"]
  );
  assert.equal(second.data.notes[0].categoryId, "work");
});
