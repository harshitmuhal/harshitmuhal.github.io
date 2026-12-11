import test from "node:test";
import assert from "node:assert/strict";
import {
  database,
  login,
  rpc,
  operation,
  OWNER,
  OTHER,
} from "./sql-test-helpers.mjs";

test("schema, transactional migration, idempotent writes, incremental sync, search and ownership", async () => {
  const { db, migration } = await database();
  try {
    await db.exec(migration);
    const content = {
      ops: [
        {
          insert: "Meeting 100%",
          attributes: { underline: true, color: "#2563eb" },
        },
        { insert: "\n", attributes: { list: "checked", indent: 1 } },
      ],
    };
    const vault = {
      categories: [
        { id: "work", name: "Work" },
        { id: "inbox", name: "Inbox" },
      ],
      notes: [
        {
          id: "n",
          categoryId: "work",
          title: "Meeting",
          body: "Meeting 100%",
          content,
          updatedAt: "2026-12-01T10:00:00Z",
        },
      ],
      tasks: [{ id: "t", text: "Keep task", done: true }],
      noteOrder: ["n"],
    };
    await db.query("insert into public.notes_vaults values($1,$2,7)", [
      OWNER,
      JSON.stringify(vault),
    ]);
    await login(db);
    assert.equal((await rpc(db, "notes_storage_status")).apiVersion, 2);
    const init = await rpc(db, "notes_initialize");
    assert.equal(init.legacyRevision, 7);
    assert.deepEqual(await rpc(db, "notes_initialize"), init);
    assert.deepEqual(
      (await db.query("select data from public.notes_vaults")).rows[0].data,
      vault
    );
    await assert.rejects(
      db.exec("update public.notes_vaults set revision=8"),
      /upgraded/
    );
    await assert.rejects(
      db.exec("update public.notes set title='bypass'"),
      /permission denied/
    );
    await assert.rejects(
      rpc(db, "notes_save", {
        p_id: "x",
        p_expected_revision: 0,
        p_folder_id: "inbox",
        p_title: "",
        p_body: "",
        p_content: null,
      }),
      /permission denied/
    );
    const note = (await db.query("select * from public.notes where id='n'"))
      .rows[0];
    assert.deepEqual(note.content, content);
    const op = operation("saveNote", {
      id: "n",
      revision: note.revision,
      folderId: "work",
      title: "Updated meeting",
      body: note.body,
      content,
    });
    const saved = await rpc(db, "notes_apply", { p_operation: op });
    assert.deepEqual(await rpc(db, "notes_apply", { p_operation: op }), saved);
    await assert.rejects(
      rpc(db, "notes_apply", {
        p_operation: {
          ...op,
          args: { ...op.args, title: "Different payload" },
        },
      }),
      /reused/
    );
    await assert.rejects(
      rpc(db, "notes_apply", {
        p_operation: { ...op, id: crypto.randomUUID() },
      }),
      /changed on another device/
    );
    const search = await db.query("select * from public.notes_search('eet')");
    assert.equal(search.rows.length, 1);
    assert.equal(
      (await db.query("select * from public.notes_search('%')")).rows.length,
      1
    );
    assert.equal(
      (await db.query("select * from public.notes_search('_')")).rows.length,
      0
    );
    const folders = (await db.query("select * from public.note_folders")).rows;
    const deleted = await rpc(db, "notes_apply", {
      p_operation: operation("deleteFolder", {
        id: "work",
        revision: folders.find((f) => f.id === "work").revision,
      }),
    });
    assert(
      deleted.records.some(
        (r) =>
          r.kind === "note" &&
          r.folderId === "inbox" &&
          r.revision > saved.records[0].revision
      )
    );
    const moved = deleted.records.find((r) => r.kind === "note");
    const reordered = await rpc(db, "notes_apply", {
      p_operation: operation("reorderNotes", {
        items: [{ id: "n", revision: moved.revision, sortKey: 1024 }],
      }),
    });
    assert(reordered.records[0].revision > moved.revision);
    const tombstone = await rpc(db, "notes_apply", {
      p_operation: operation("deleteNote", {
        id: "n",
        revision: reordered.records[0].revision,
      }),
    });
    assert(tombstone.records[0].deletedAt);
    let cursor = 0,
      all = [];
    for (let i = 0; i < 10; i++) {
      const p = await rpc(db, "notes_get_changes", {
        p_after: cursor,
        p_limit: 2,
      });
      all.push(...p.changes);
      cursor = p.cursor;
      if (!p.hasMore) break;
    }
    assert.equal(all.length, 4);
    assert(all.every((x) => !("body" in x) && !("content" in x)));
    await login(db, OTHER);
    await rpc(db, "notes_initialize");
    assert.equal((await db.query("select * from public.notes")).rows.length, 0);
    await assert.rejects(
      rpc(db, "notes_apply", {
        p_operation: operation("deleteNote", {
          id: "n",
          revision: reordered.records[0].revision,
        }),
      }),
      /changed on another device/
    );
    await db.exec("reset role;set role anon");
    await assert.rejects(
      rpc(db, "notes_apply", { p_operation: op }),
      /permission denied/
    );
    await db.exec("reset role");
    await db.exec(migration);
  } finally {
    await db.close();
  }
});
