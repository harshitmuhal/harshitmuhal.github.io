import test from "node:test";
import assert from "node:assert/strict";
import { SyncCoordinator } from "./sync-coordinator.js";

test("coordinator cadence, autosave, retry and stop lifecycle", async () => {
  const timers = new Map();
  let sequence = 0,
    calls = 0;
  const document = new EventTarget();
  document.visibilityState = "visible";
  const window = new EventTarget();
  let release;
  const manager = {
    dirty: false,
    state: {},
    async sync() {
      calls++;
      if (release)
        await new Promise((resolve) => {
          release = resolve;
        });
    },
  };
  const coordinator = new SyncCoordinator(manager, {
    document,
    window,
    setTimeout: (fn, delay) => {
      const id = ++sequence;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  coordinator.start();
  assert.equal([...timers.values()][0].delay, 30000);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls, 0);
  assert.equal([...timers.values()][0].delay, 600000);
  coordinator.edited();
  assert([...timers.values()].some((t) => t.delay === 600));
  manager.sync = async () => {
    calls++;
    throw Object.assign(new Error("Offline"), { code: "NETWORK" });
  };
  await coordinator.run();
  assert([...timers.values()].some((t) => t.delay >= 2000 && t.delay < 2500));
  manager.sync = async () => {
    throw Object.assign(new Error("Need SQL"), { code: "SCHEMA" });
  };
  timers.clear();
  await coordinator.run();
  assert.equal(timers.size, 0);
  manager.sync = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const running = coordinator.run();
  await Promise.resolve();
  coordinator.stop();
  release();
  await running;
  assert.equal(timers.size, 0);
});

test("partial catch-up cannot bypass retry backoff or spin while another tab owns sync", async () => {
  const timers = new Map();
  let sequence = 0;
  const manager = {
    dirty: false,
    state: { hasMore: true, cursor: 200 },
    async sync() {
      throw Object.assign(new Error("Offline"), { code: "NETWORK" });
    },
  };
  const coordinator = new SyncCoordinator(manager, {
    document: { visibilityState: "visible" },
    window: {},
    setTimeout: (fn, delay) => {
      const id = ++sequence;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  await coordinator.run();
  assert([...timers.values()].every((timer) => timer.delay >= 2000));
  await coordinator.run();
  assert([...timers.values()].every((timer) => timer.delay >= 4000));
  manager.sync = async () => false;
  await coordinator.run();
  assert.equal([...timers.values()][0].delay, 30000);
  manager.sync = async () => {
    manager.state.cursor += 200;
    return true;
  };
  await coordinator.run();
  assert.equal([...timers.values()][0].delay, 250);
  coordinator.stop();
});
