export class SyncCoordinator {
  constructor(
    manager,
    {
      onError,
      onRefresh,
      beforeSync = async () => {},
      canRefresh = () => true,
      document = globalThis.document,
      window = globalThis.window,
      setTimeout = globalThis.setTimeout.bind(globalThis),
      clearTimeout = globalThis.clearTimeout.bind(globalThis),
    } = {}
  ) {
    Object.assign(this, {
      manager,
      onError,
      onRefresh,
      beforeSync,
      canRefresh,
      document,
      window,
      setTimeout,
      clearTimeout,
    });
    this.retry = 1000;
    this.stopController = new AbortController();
  }

  start() {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    if (this.stopController.signal.aborted)
      this.stopController = new AbortController();
    const signal = this.stopController.signal;
    this.window.addEventListener("online", () => this.run(), { signal });
    this.document.addEventListener(
      "visibilitychange",
      () => {
        if (
          this.manager.dirty ||
          (this.document.visibilityState === "visible" && this.canRefresh())
        )
          this.run();
        this.schedule();
      },
      { signal }
    );
    this.schedule(
      this.document.visibilityState === "visible" && this.manager.state?.hasMore
        ? 250
        : undefined
    );
  }

  edited() {
    this.clearTimeout(this.debounce);
    this.debounce = this.setTimeout(() => this.run(), 600);
  }

  schedule(
    delay = this.document.visibilityState === "hidden" ? 600000 : 30000
  ) {
    if (this.stopped) return;
    this.clearTimeout(this.timer);
    this.timer = this.setTimeout(() => {
      const visible = this.document.visibilityState === "visible";
      if (
        this.manager.dirty ||
        (visible && (this.manager.state?.hasMore || this.canRefresh()))
      )
        this.run();
      else this.schedule();
    }, delay);
  }

  async run() {
    if (this.stopped) return;
    this.clearTimeout(this.timer);
    this.timer = undefined;
    const started = performance.now();
    try {
      const cursor = this.manager.state?.cursor || 0;
      await this.beforeSync();
      const updated = await this.manager.sync();
      if (this.stopped) return;
      this.retry = 1000;
      this.onRefresh?.({ updated, durationMs: performance.now() - started });
      const progressed = updated && this.manager.state?.cursor > cursor;
      this.schedule(
        this.document.visibilityState === "visible" &&
          this.manager.state?.hasMore &&
          progressed
          ? 250
          : undefined
      );
    } catch (error) {
      if (this.stopped) return;
      this.onError?.(error, { durationMs: performance.now() - started });
      if (["AUTH", "SCHEMA", "SESSION", "42501"].includes(error.code)) return;
      this.retry = Math.min(this.retry * 2, 60000);
      this.schedule(this.retry + Math.floor((Math.random() * this.retry) / 4));
    }
  }

  stop() {
    this.stopped = true;
    this.started = false;
    this.stopController.abort();
    this.clearTimeout(this.timer);
    this.clearTimeout(this.debounce);
  }
}
