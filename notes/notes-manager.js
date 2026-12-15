import {
  contentFromText,
  contentText,
  validateContent,
} from "./content.js?v=20261215-1";
import { NotesError } from "./errors.js?v=20261215-1";

const key = (kind, id) => `${kind}:${id}`;

function targets(operation) {
  const { kind, args } = operation;
  const result = new Set();
  if (args.id)
    result.add(key(kind.includes("Folder") ? "folder" : "note", args.id));
  for (const item of args.items || [])
    result.add(key(kind === "reorderFolders" ? "folder" : "note", item.id));
  return result;
}

function blockedOperations(operations) {
  const blocked = new Set(),
    affected = new Set();
  for (const op of operations) {
    const keys = targets(op);
    const dependencies = new Set(keys);
    if (op.kind === "saveNote")
      dependencies.add(key("folder", op.args.folderId));
    if (op.conflict || [...dependencies].some((id) => affected.has(id))) {
      blocked.add(op.id);
      for (const id of keys) affected.add(id);
    }
  }
  return blocked;
}

export class NotesManager {
  constructor({
    repo,
    device,
    userId,
    locks = globalThis.navigator?.locks,
    onStatus = () => {},
    onChange = () => {},
  }) {
    Object.assign(this, { repo, device, userId, locks, onStatus, onChange });
    this.records = new Map();
    this.operations = [];
    this.state = { sequence: 0, cursor: 0, initialized: false };
    this.generation = 0;
    this.tail = Promise.resolve();
    this.data = { categories: [], notes: [], tasks: [] };
    this.closed = false;
    this.unsafe = false;
    this.localEdits = 0;
  }

  get dirty() {
    return this.unsafe || this.localEdits > 0 || this.operations.length > 0;
  }
  get conflict() {
    return this.operations.some((op) => op.conflict);
  }
  get conflicts() {
    return this.operations.filter((op) => op.conflict);
  }

  async open() {
    if (this.device.remember && !this.locks)
      throw new NotesError(
        "This browser cannot safely coordinate remembered notes across tabs. Use a current browser or turn off Remember notes on this device.",
        "STORAGE"
      );
    await this.device.open();
    await this.restore();
    this.channel =
      globalThis.BroadcastChannel && this.device.remember
        ? new BroadcastChannel(`hm-notes-${this.device.namespace}`)
        : null;
    if (this.channel)
      this.channel.onmessage = () => {
        this.local(() => {}).catch((error) => this.onStatus("error", error));
      };
    return this.state.initialized;
  }

  async restore() {
    const snapshot = await this.device.read();
    this.state = snapshot.state;
    this.records = new Map(
      snapshot.records.map((record) => [record.key, record])
    );
    this.operations = snapshot.operations.sort(
      (a, b) => a.sequence - b.sequence
    );
    this.rebuild();
  }

  local(work) {
    const run = async () => {
      if (this.closed)
        throw new NotesError("This Notes session is closed.", "SESSION");
      let current = await this.device.state();
      if (current.epoch !== this.state.epoch)
        throw new NotesError(
          "This device's Notes data was cleared or signed out in another tab. Sign in again before continuing.",
          "SESSION"
        );
      if (this.failedCommit) {
        if (current.sequence !== this.failedCommit.state.sequence - 1)
          throw new NotesError(
            "This draft could not be stored and another tab changed the cache. Copy your text before refreshing.",
            "STORAGE"
          );
        await this.device.commit(this.failedCommit);
        this.failedCommit = null;
        this.unsafe = false;
        await this.restore();
        current = this.state;
      }
      if (current.sequence !== this.state.sequence) {
        if (this.unsafe)
          throw new NotesError(
            "Another tab changed saved data while this draft could not be stored. Copy the draft before refreshing.",
            "STORAGE"
          );
        await this.restore();
      }
      return work();
    };
    const result = this.tail.then(() =>
      this.device.remember
        ? this.locks.request(`hm-notes-${this.device.namespace}`, run)
        : run()
    );
    // Keep the queue usable after a failed action; callers receive the original rejection.
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  async persist(
    records = [],
    operations = [],
    removeOperations = [],
    patch = {}
  ) {
    const state = {
      ...this.state,
      ...patch,
      sequence: this.state.sequence + 1,
    };
    try {
      await this.device.commit({
        state,
        records,
        operations,
        removeOperations,
      });
      this.unsafe = false;
    } catch (error) {
      this.unsafe = true;
      this.failedCommit = structuredClone({
        state,
        records,
        operations,
        removeOperations,
      });
      this.onStatus("error", error);
      throw error;
    }
    this.state = state;
    this.channel?.postMessage(state.sequence);
  }

  rebuild() {
    const projected = new Map(
      [...this.records].map(([id, record]) => [id, { ...record }])
    );
    for (const op of this.operations) {
      const args = op.args;
      if (op.kind === "saveNote") {
        const id = key("note", args.id),
          prior = projected.get(id) || {};
        projected.set(id, {
          ...prior,
          kind: "note",
          id: args.id,
          folderId: args.folderId,
          title: args.title,
          body: args.body,
          content: args.content,
          updatedAt: op.updatedAt,
          loaded: true,
          deletedAt: null,
          preview: args.body.slice(0, 100),
          characterCount: Array.from(args.body).length,
        });
      } else if (op.kind === "saveFolder") {
        const id = key("folder", args.id);
        projected.set(id, {
          ...projected.get(id),
          kind: "folder",
          ...args,
          deletedAt: null,
        });
      } else if (op.kind === "deleteNote" || op.kind === "deleteFolder") {
        projected.delete(
          key(op.kind === "deleteNote" ? "note" : "folder", args.id)
        );
        if (op.kind === "deleteFolder")
          for (const record of projected.values())
            if (record.kind === "note" && record.folderId === args.id)
              record.folderId = "inbox";
      } else {
        for (const item of args.items) {
          const record = projected.get(
            key(op.kind === "reorderNotes" ? "note" : "folder", item.id)
          );
          if (record) record.sortKey = item.sortKey;
        }
      }
    }
    const values = [...projected.values()].filter((item) => !item.deletedAt);
    const folders = values
      .filter((item) => item.kind === "folder")
      .sort((a, b) => a.sortKey - b.sortKey || a.id.localeCompare(b.id));
    const notes = values
      .filter((item) => item.kind === "note")
      .sort((a, b) => {
        if (a.sortKey == null && b.sortKey == null)
          return (
            b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
          );
        if (a.sortKey == null) return -1;
        if (b.sortKey == null) return 1;
        return a.sortKey - b.sortKey || a.id.localeCompare(b.id);
      })
      .map((item) => ({ ...item, categoryId: item.folderId }));
    this.data = {
      categories: folders,
      notes,
      tasks: [],
      noteOrder: notes.map((item) => item.id),
    };
    this.generation++;
    this.onChange();
  }

  async queue(kind, args) {
    return this.mutate(() => this.queueLocked(kind, args));
  }

  mutate(work) {
    this.localEdits++;
    return this.local(work).finally(() => {
      this.localEdits--;
    });
  }

  async queueLocked(kind, args) {
    const recordKind = kind.includes("Folder") ? "folder" : "note";
    const record = this.records.get(key(recordKind, args.id));
    const last = this.operations.at(-1);
    const existing =
      args.id &&
      last?.kind === kind &&
      last.args.id === args.id &&
      !last.attempted &&
      !last.conflict
        ? last
        : null;
    const op = existing || {
      id: crypto.randomUUID(),
      kind,
      sequence: this.state.sequence + 1,
      args: { revision: record?.revision || 0 },
      updatedAt: new Date().toISOString(),
    };
    const updated = {
      ...op,
      args: { ...op.args, ...args },
      updatedAt: new Date().toISOString(),
    };
    await this.persist([], [updated]);
    this.operations = this.operations
      .filter((item) => item.id !== updated.id)
      .concat(updated)
      .sort((a, b) => a.sequence - b.sequence);
    this.rebuild();
    this.onStatus("dirty");
    return updated;
  }

  async editNote(id, patch) {
    // Copy immediately so rapidly changing editor Deltas cannot mutate queued actions.
    patch = structuredClone(patch);
    return this.mutate(async () => {
      const item = this.data.notes.find((record) => record.id === id);
      if (!item?.loaded)
        throw new NotesError(
          "Wait for this note to finish loading before editing.",
          "LOADING"
        );
      const note = { ...item, ...patch };
      if (note.content && !validateContent(note.content))
        throw new NotesError("Unsupported note formatting.", "CONTENT");
      if (note.content && contentText(note.content) !== note.body)
        throw new NotesError("Note text and formatting differ.", "CONTENT");
      return this.queueLocked("saveNote", {
        id,
        folderId: note.categoryId,
        title: note.title,
        body: note.body,
        content: note.content || null,
      });
    });
  }

  async createNote(folderId = "inbox") {
    const id = crypto.randomUUID();
    await this.queue("saveNote", {
      id,
      folderId,
      title: "",
      body: "",
      content: contentFromText(""),
    });
    return id;
  }

  saveFolder(id, name) {
    return this.mutate(async () => {
      const item = this.data.categories.find((record) => record.id === id);
      if (id === "inbox" && name !== "Inbox")
        throw new NotesError("Inbox cannot be renamed.", "VALIDATION");
      if (
        !name.trim() ||
        name.length > 60 ||
        name.trim().toLowerCase() === "all notes" ||
        this.data.categories.some(
          (record) =>
            record.id !== id &&
            record.name.toLowerCase() === name.trim().toLowerCase()
        )
      )
        throw new NotesError(
          "Enter a unique folder name of up to 60 characters.",
          "VALIDATION"
        );
      return this.queueLocked("saveFolder", {
        id,
        name: name.trim(),
        sortKey:
          item?.sortKey ??
          Math.max(0, ...this.data.categories.map((record) => record.sortKey)) +
            1024,
      });
    });
  }

  deleteNote(id) {
    return this.queue("deleteNote", { id });
  }
  deleteFolder(id) {
    if (id === "inbox")
      throw new NotesError("Inbox cannot be deleted.", "VALIDATION");
    return this.queue("deleteFolder", { id });
  }

  async reorder(kind, ids) {
    return this.mutate(async () => {
      const records =
        kind === "folder" ? this.data.categories : this.data.notes;
      const map = new Map(records.map((record) => [record.id, record]));
      if (
        new Set(ids).size !== records.length ||
        ids.some((id) => !map.has(id))
      )
        throw new NotesError(
          "The list changed. Try moving it again.",
          "CONFLICT"
        );
      const items = ids
        .map((id, index) => ({
          id,
          revision: this.records.get(key(kind, id))?.revision || 0,
          sortKey: (index + 1) * 1024,
        }))
        .filter((item) => map.get(item.id).sortKey !== item.sortKey);
      for (let index = 0; index < items.length; index += 5000)
        await this.queueLocked(
          kind === "folder" ? "reorderFolders" : "reorderNotes",
          {
            items: items.slice(index, index + 5000),
          }
        );
    });
  }

  async getNote(id) {
    const cached = await this.local(() =>
      this.data.notes.find((item) => item.id === id)
    );
    if (cached?.loaded) return cached;
    const record = await this.repo.getNote(id);
    return this.local(async () => {
      const current = this.records.get(key("note", id));
      if (!current || current.revision <= record.revision) {
        record.key = key("note", id);
        await this.persist([record]);
        this.records.set(record.key, record);
        this.rebuild();
      }
      const result = this.data.notes.find((item) => item.id === id);
      if (!result?.loaded)
        throw new NotesError(
          "This note changed while loading. Select it again to load the latest version.",
          "STALE_NOTE"
        );
      return result;
    });
  }

  async pull() {
    let updated = false;
    const maxPages = this.state.cursor === 0 ? 1 : 50;
    for (let count = 0; count < maxPages; count++) {
      const cursor = await this.local(() => this.state.cursor);
      const page = await this.repo.changes(cursor);
      await this.local(async () => {
        if (this.state.cursor !== cursor) return;
        const records = page.changes.map((record) => {
          const id = key(record.kind, record.id),
            previous = this.records.get(id);
          // Never downgrade a record already acknowledged ahead of the sync cursor.
          return previous?.revision >= record.revision
            ? previous
            : { ...record, key: id, loaded: false };
        });
        await this.persist(records, [], [], {
          cursor: page.cursor,
          hasMore: page.hasMore,
        });
        for (const record of records) this.records.set(record.key, record);
        updated ||= page.changes.length > 0;
        if (page.changes.length) this.rebuild();
      });
      if (!page.hasMore) break;
    }
    if (updated) this.rebuild();
    return updated;
  }

  async sync() {
    if (this.pending) return this.pending;
    const run = async () => {
      this.onStatus("saving");
      if (!(await this.local(() => this.state.initialized))) {
        await this.repo.initialize();
        await this.local(() => this.persist([], [], [], { initialized: true }));
      }
      for (let count = 0; count < 200; count++) {
        const attempted = await this.local(async () => {
          const blocked = blockedOperations(this.operations);
          const operation = this.operations.find(
            (item) => !blocked.has(item.id)
          );
          if (!operation) return null;
          const attempted = { ...operation, attempted: true };
          await this.persist([], [attempted]);
          this.operations = this.operations.map((item) =>
            item.id === attempted.id ? attempted : item
          );
          return attempted;
        });
        if (!attempted) break;
        try {
          const response = await this.repo.apply(attempted);
          await this.local(async () => {
            const records = response.records.map((record) => {
              const id = key(record.kind, record.id),
                previous = this.records.get(id);
              if (previous?.revision > record.revision) return previous;
              const saved =
                attempted.kind === "saveNote" && attempted.args.id === record.id
                  ? {
                      body: attempted.args.body,
                      content: attempted.args.content,
                      loaded: true,
                    }
                  : {};
              return { ...previous, ...record, ...saved, key: id };
            });
            const remaining = this.operations
              .filter((item) => item.id !== attempted.id)
              .map((item) => {
                if (item.attempted) return item;
                const args = structuredClone(item.args);
                for (const record of response.records) {
                  if (
                    args.id === record.id &&
                    (item.kind.includes("Folder") ? "folder" : "note") ===
                      record.kind
                  )
                    args.revision = record.revision;
                  for (const entry of args.items || [])
                    if (
                      entry.id === record.id &&
                      (item.kind === "reorderFolders" ? "folder" : "note") ===
                        record.kind
                    )
                      entry.revision = record.revision;
                }
                return { ...item, args };
              });
            await this.persist(records, remaining, [attempted.id]);
            for (const record of records) this.records.set(record.key, record);
            this.operations = remaining;
            this.rebuild();
          });
        } catch (error) {
          if (
            ![
              "PT409",
              "40001",
              "23505",
              "23503",
              "23514",
              "22023",
              "P0001",
            ].includes(error.code)
          )
            throw error;
          const conflicted = { ...attempted, conflict: error.message };
          await this.local(async () => {
            await this.persist([], [conflicted]);
            this.operations = this.operations.map((item) =>
              item.id === attempted.id ? conflicted : item
            );
            this.rebuild();
          });
        }
      }
      const updated = await this.pull();
      this.onStatus(
        this.conflict ? "conflict" : this.dirty ? "dirty" : "saved"
      );
      return updated;
    };
    // Network ownership is separate from the short local-durability mutex.
    this.pending = (
      this.device.remember
        ? this.locks.request(
            `hm-notes-sync-${this.device.namespace}`,
            { ifAvailable: true },
            (lock) => (lock ? run() : false)
          )
        : run()
    )
      .catch((error) => {
        this.onStatus("error", error);
        throw error;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  save() {
    return this.sync();
  }
  load() {
    return this.sync();
  }
  search(query, offset) {
    return this.repo.search(query, offset);
  }

  async resolveConflicts(keepNotes) {
    await this.local(async () => {
      const blocked = blockedOperations(this.operations);
      const copies = this.data.notes.filter(
        (item) =>
          item.loaded &&
          this.operations.some(
            (op) =>
              blocked.has(op.id) &&
              op.kind === "saveNote" &&
              op.args.id === item.id
          )
      );
      const removed = [...blocked];
      const folders = [...this.records.values()].filter(
        (item) => item.kind === "folder" && !item.deletedAt
      );
      const operations = keepNotes
        ? copies.map((item, index) => ({
            id: crypto.randomUUID(),
            kind: "saveNote",
            sequence: this.state.sequence + index + 1,
            updatedAt: new Date().toISOString(),
            args: {
              id: crypto.randomUUID(),
              revision: 0,
              folderId: folders.some((folder) => folder.id === item.categoryId)
                ? item.categoryId
                : "inbox",
              title: `${item.title.slice(0, 180)} (recovered copy)`,
              body: item.body,
              content: item.content || null,
            },
          }))
        : [];
      await this.persist([], operations, removed);
      this.operations = this.operations
        .filter((op) => !blocked.has(op.id))
        .concat(operations)
        .sort((a, b) => a.sequence - b.sequence);
      this.rebuild();
    });
    return this.sync();
  }

  async clearDevice() {
    await this.local(() =>
      !this.device.remember && this.locks
        ? this.locks.request(`hm-notes-${this.device.namespace}`, () =>
            this.device.clear()
          )
        : this.device.clear()
    );
  }
  async close() {
    await this.tail;
    this.closed = true;
    this.channel?.close();
    this.device.close();
  }
}
