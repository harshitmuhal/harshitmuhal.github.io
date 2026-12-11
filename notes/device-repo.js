import { NotesError } from "./errors.js?v=20261211-4";

const request = (value) =>
  new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });

export class DeviceRepo {
  constructor(
    namespace,
    { remember = true, indexedDB = globalThis.indexedDB } = {}
  ) {
    this.namespace = namespace;
    this.remember = remember;
    this.indexedDB = indexedDB;
    this.memory = {
      state: { cursor: 0, sequence: 0, initialized: false },
      records: [],
      operations: [],
    };
  }

  async open() {
    if (!this.remember) return;
    if (!this.indexedDB)
      throw new NotesError(
        "This browser cannot remember notes. Turn off Remember notes on this device to continue in memory-only mode.",
        "STORAGE"
      );
    const opening = this.indexedDB.open(`hm-notes-${this.namespace}`, 1);
    opening.onupgradeneeded = () => {
      const db = opening.result;
      db.createObjectStore("state");
      db.createObjectStore("records", { keyPath: "key" });
      db.createObjectStore("operations", { keyPath: "id" });
    };
    opening.onblocked = () =>
      console.warn(
        "Notes database upgrade is blocked by another tab. Close older Notes tabs."
      );
    this.db = await request(opening);
    this.db.onversionchange = () => this.db.close();
  }

  async state() {
    if (!this.remember) return structuredClone(this.memory.state);
    return (
      (await request(
        this.db.transaction("state").objectStore("state").get("current")
      )) || { cursor: 0, sequence: 0, initialized: false }
    );
  }

  async read() {
    if (!this.remember) return structuredClone(this.memory);
    const tx = this.db.transaction(["state", "records", "operations"]);
    const [state, records, operations] = await Promise.all([
      request(tx.objectStore("state").get("current")),
      request(tx.objectStore("records").getAll()),
      request(tx.objectStore("operations").getAll()),
    ]);
    return {
      state: state || { cursor: 0, sequence: 0, initialized: false },
      records,
      operations,
    };
  }

  async commit({
    state,
    records = [],
    operations = [],
    removeOperations = [],
  }) {
    if (!this.remember) {
      this.memory.state = structuredClone(state);
      const map = new Map(this.memory.records.map((item) => [item.key, item]));
      for (const item of records) map.set(item.key, structuredClone(item));
      this.memory.records = [...map.values()];
      const queue = new Map(
        this.memory.operations.map((item) => [item.id, item])
      );
      for (const id of removeOperations) queue.delete(id);
      for (const item of operations) queue.set(item.id, structuredClone(item));
      this.memory.operations = [...queue.values()];
      return;
    }
    await new Promise((resolve, reject) => {
      const tx = this.db.transaction(
        ["state", "records", "operations"],
        "readwrite",
        { durability: "strict" }
      );
      tx.oncomplete = resolve;
      tx.onabort = () =>
        reject(
          new NotesError(
            "Could not save your draft on this device. Keep this tab open and copy unsaved text somewhere safe.",
            "STORAGE",
            tx.error
          )
        );
      tx.objectStore("state").put(state, "current");
      for (const item of records) tx.objectStore("records").put(item);
      for (const id of removeOperations)
        tx.objectStore("operations").delete(id);
      for (const item of operations) tx.objectStore("operations").put(item);
    });
  }

  async clear() {
    if (!this.remember) {
      // Explicit sign-out must also remove an older remembered cache, even if
      // this session opted out after an authentication expiry.
      if (this.indexedDB) {
        const saved = new DeviceRepo(this.namespace, {
          remember: true,
          indexedDB: this.indexedDB,
        });
        try {
          await saved.open();
          await saved.clear();
        } finally {
          saved.close();
        }
      }
      this.memory = {
        state: { cursor: 0, sequence: 0, initialized: false },
        records: [],
        operations: [],
      };
      return;
    }
    const previous = await this.state();
    await new Promise((resolve, reject) => {
      const tx = this.db.transaction(
        ["state", "records", "operations"],
        "readwrite"
      );
      tx.oncomplete = resolve;
      tx.onabort = () =>
        reject(
          new NotesError(
            "Could not clear this device's saved notes.",
            "STORAGE",
            tx.error
          )
        );
      for (const store of ["state", "records", "operations"])
        tx.objectStore(store).clear();
      tx.objectStore("state").put(
        {
          cursor: 0,
          sequence: previous.sequence + 1,
          initialized: false,
          epoch: crypto.randomUUID(),
        },
        "current"
      );
    });
  }

  close() {
    this.db?.close();
  }
}
