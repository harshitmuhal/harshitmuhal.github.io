import test from "node:test";
import assert from "node:assert/strict";
import { indexedDB } from "fake-indexeddb";
import { NotesManager } from "../../src/application/notes-manager.js";
import { DeviceRepo } from "../../src/data/device-repo.js";
import { SQLRepo } from "../../src/data/sql-repo.js";
import { contentFromText } from "../../src/domain/content.js";
import {
  database,
  login,
  rpc,
  operation,
  OWNER,
} from "../helpers/sql-test-helpers.mjs";

const locks = {
  queues: new Map(),
  request(name, options, callback) {
    const run = callback || options;
    const result = (this.queues.get(name) || Promise.resolve()).then(() =>
      run({ name })
    );
    this.queues.set(
      name,
      result.then(
        () => undefined,
        () => undefined
      )
    );
    return result;
  },
};
function client(db) {
  return {
    calls: [],
    offline: false,
    loseReply: false,
    async rpc(name, args = {}) {
      this.calls.push(name);
      if (this.offline)
        return { error: { code: "NETWORK", message: "Offline" } };
      try {
        const data = await rpc(db, name, args);
        if (name === "notes_apply" && this.loseReply) {
          this.loseReply = false;
          return { error: { code: "NETWORK", message: "Lost response" } };
        }
        return { data };
      } catch (error) {
        return { error };
      }
    },
    from(name) {
      assert.equal(name, "notes");
      let id;
      const owner = this;
      const q = {
        select() {
          return q;
        },
        eq(_key, value) {
          id = value;
          return q;
        },
        is() {
          return q;
        },
        async maybeSingle() {
          owner.calls.push("getNote");
          if (owner.offline)
            return { error: { code: "NETWORK", message: "Offline" } };
          return {
            data:
              (
                await db.query(
                  "select * from public.notes where id=$1 and deleted_at is null",
                  [id]
                )
              ).rows[0] || null,
          };
        },
      };
      return q;
    },
  };
}
function manager(remote, namespace = crypto.randomUUID()) {
  return new NotesManager({
    repo: new SQLRepo(remote),
    device: new DeviceRepo(namespace, { indexedDB }),
    userId: OWNER,
    locks,
  });
}

test("durable outbox, lazy loading, retry receipts, independent-note conflicts, recovery and multi-tab coherence", async () => {
  const { db } = await database();
  const instances = [];
  const create = (remote, namespace) => {
    const m = manager(remote, namespace);
    instances.push(m);
    return m;
  };
  try {
    await login(db);
    const remote = client(db);
    const namespace = crypto.randomUUID();
    let first = create(remote, namespace);
    await first.open();
    await first.sync();
    await first.saveFolder("work", "Work");
    await first.sync();
    const id = await first.createNote("work");
    await first.editNote(id, {
      title: "Draft",
      body: "Original",
      content: contentFromText("Original"),
    });
    assert.equal(first.operations.length, 1); // unattempted edits coalesce
    await first.close();
    first = create(remote, namespace);
    await first.open();
    assert.equal(first.data.notes[0].body, "Original");
    assert(first.dirty);
    remote.loseReply = true;
    await assert.rejects(first.sync(), /Lost response/);
    assert(first.operations[0].attempted);
    await first.editNote(id, {
      body: "After lost ack",
      content: contentFromText("After lost ack"),
    });
    assert.equal(first.operations.length, 2);
    await first.sync();
    assert.equal(first.dirty, false);
    assert.equal(
      (await db.query("select body from public.notes where id=$1", [id]))
        .rows[0].body,
      "After lost ack"
    );
    const second = create(remote);
    await second.open();
    await second.sync();
    assert.equal(second.data.notes[0].loaded, false);
    assert.equal(second.data.notes[0].body, undefined);
    await second.getNote(id);
    assert.equal(second.data.notes[0].body, "After lost ack");
    await second.editNote(id, { title: "Other device" });
    await second.sync();
    await first.editNote(id, { title: "Local conflict" });
    const independent = await first.createNote();
    await first.editNote(independent, { title: "Unrelated" });
    await first.sync();
    assert(first.conflict);
    assert(
      (await db.query("select id from public.notes where title='Unrelated'"))
        .rows.length === 1
    );
    assert.equal(
      first.data.notes.find((n) => n.id === id).title,
      "Local conflict"
    );
    await first.resolveConflicts(true);
    assert.equal(first.conflict, false);
    assert(
      first.data.notes.some(
        (n) => n.title === "Local conflict (recovered copy)"
      )
    );
    assert(
      first.data.notes.some((n) => n.id === id && n.title === "Other device")
    );
    // Another tab on the same device sees the durable outbox and serializes edits.
    const tab = create(remote, namespace);
    await tab.open();
    await tab.getNote(id);
    remote.offline = true;
    await first.getNote(id);
    await Promise.all([
      first.editNote(id, { title: "Tab title" }),
      tab.editNote(id, {
        body: "Tab body",
        content: contentFromText("Tab body"),
      }),
    ]);
    remote.offline = false;
    await first.sync();
    const combined = (
      await db.query("select title,body from public.notes where id=$1", [id])
    ).rows[0];
    assert.deepEqual(combined, { title: "Tab title", body: "Tab body" });
    // IDB commit failure must never become a false successful cloud save.
    const original = first.device.commit.bind(first.device);
    let fail = true;
    first.device.commit = async (patch) => {
      if (fail) throw new Error("Quota test");
      return original(patch);
    };
    await assert.rejects(
      first.editNote(id, { title: "Recover quota draft" }),
      /Quota test/
    );
    assert(first.unsafe);
    fail = false;
    await first.sync();
    assert.equal(
      (await db.query("select title from public.notes where id=$1", [id]))
        .rows[0].title,
      "Recover quota draft"
    );
  } finally {
    for (const instance of instances) await instance.close();
    await db.close();
  }
});

test("metadata page and sync cursor commit atomically; failed pages replay without losing changes", async () => {
  const { db } = await database();
  const instances = [];
  try {
    await login(db);
    await rpc(db, "notes_initialize");
    await rpc(db, "notes_apply", {
      p_operation: operation("saveNote", {
        id: "n",
        revision: 0,
        folderId: "inbox",
        title: "Server",
        body: "",
        content: contentFromText(""),
      }),
    });

    const m = manager(client(db));
    instances.push(m);
    await m.open();
    const commit = m.device.commit.bind(m.device);
    let fail = true;
    m.device.commit = async (patch) => {
      if (fail && patch.records.length) {
        fail = false;
        throw new Error("Disk failure");
      }
      return commit(patch);
    };
    await assert.rejects(m.sync(), /Disk failure/);
    assert.equal((await m.device.state()).cursor, 0);
    await m.sync();
    assert(m.data.notes.some((n) => n.id === "n"));
    assert(m.state.cursor > 0);
  } finally {
    for (const m of instances) await m.close();
    await db.close();
  }
});

test("slow network never blocks durable edits; folder creation remains before a dependent move", async () => {
  const { db } = await database();
  const instances = [];
  try {
    await login(db);
    const remote = client(db);
    const m = manager(remote);
    instances.push(m);
    await m.open();
    await m.sync();
    const id = await m.createNote();
    await m.editNote(id, { title: "First" });
    await m.sync();
    let release, started;
    const entered = new Promise((resolve) => {
      started = resolve;
    });
    const hold = new Promise((resolve) => {
      release = resolve;
    });
    const apply = m.repo.apply.bind(m.repo);
    let pause = true;
    m.repo.apply = async (op) => {
      if (pause) {
        pause = false;
        started();
        await hold;
      }
      return apply(op);
    };
    await m.editNote(id, { title: "In flight" });
    const saving = m.sync();
    await entered;
    await m.editNote(id, {
      body: "Durable while stalled",
      content: contentFromText("Durable while stalled"),
    });
    assert(
      (await m.device.read()).operations.some(
        (op) => op.args.body === "Durable while stalled"
      )
    );
    release();
    await saving;
    await m.editNote(id, { title: "Before folder" });
    await m.saveFolder("new-folder", "New folder");
    await m.editNote(id, { categoryId: "new-folder" });
    await m.sync();
    assert.equal(m.conflict, false);
    assert.equal(
      (await db.query("select folder_id from public.notes where id=$1", [id]))
        .rows[0].folder_id,
      "new-folder"
    );
    let releaseClear, signalClear;
    const enteredClear = new Promise((resolve) => {
      signalClear = resolve;
    });
    const holdClear = new Promise((resolve) => {
      releaseClear = resolve;
    });
    m.repo.apply = async (op) => {
      signalClear();
      await holdClear;
      return apply(op);
    };
    await m.editNote(id, { title: "In flight during signout" });
    const pending = m.sync();
    await enteredClear;
    await m.clearDevice();
    releaseClear();
    await assert.rejects(pending, /cleared|signed out/);
    assert.equal((await m.device.read()).records.length, 0);
    assert.equal((await m.device.read()).operations.length, 0);
  } finally {
    for (const m of instances) await m.close();
    await db.close();
  }
});
