/**
 * The bookkeeping half of the terminal pane cache, kept free of xterm and the
 * DOM so its lifecycle rules can be tested directly. `terminalPaneCache` supplies
 * the real entries; this decides which of them stay alive.
 *
 * The rules that matter:
 *  - a mounted entry is never evicted, however old it is;
 *  - eviction is oldest-unmounted-first, and evicted entries are disposed;
 *  - re-acquiring an entry refreshes its position, so the session you keep
 *    coming back to is not the one thrown away.
 */

export type RegistryEntry = {
  mounted: boolean;
  disposed: boolean;
  dispose: () => void;
};

export class TerminalPaneRegistry<T extends RegistryEntry> {
  private readonly entries = new Map<string, T>();
  private readonly expiry = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly limit: number,
    private readonly idleMs = 30_000,
  ) {}

  private cancelExpiry(key: string) {
    clearTimeout(this.expiry.get(key));
    this.expiry.delete(key);
  }

  get size() {
    return this.entries.size;
  }

  keys() {
    return [...this.entries.keys()];
  }

  peek(key: string) {
    const entry = this.entries.get(key);
    return entry && !entry.disposed ? entry : undefined;
  }

  /** Returns the live entry for `key`, creating one only when there is none. */
  acquire(key: string, create: () => T): T {
    this.cancelExpiry(key);
    const existing = this.entries.get(key);
    if (existing && !existing.disposed) {
      this.entries.delete(key);
      this.entries.set(key, existing); // most recently used goes last
      existing.mounted = true;
      return existing;
    }
    const entry = create();
    entry.mounted = true;
    this.entries.set(key, entry);
    this.evict();
    return entry;
  }

  /** Keep quick switches warm, then release the socket, renderer and WASM. */
  release(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.mounted = false;
    this.cancelExpiry(key);
    const timer = setTimeout(() => {
      if (this.entries.get(key) === entry && !entry.mounted) this.forget(key);
    }, this.idleMs);
    timer.unref?.();
    this.expiry.set(key, timer);
    this.evict();
  }

  /** Drops an entry outright — a dead socket, say — without waiting for eviction. */
  forget(key: string) {
    this.cancelExpiry(key);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.dispose();
  }

  clear() {
    for (const key of this.entries.keys()) this.forget(key);
  }

  private evict() {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.limit) return;
      if (entry.mounted) continue; // what is on screen is never taken away
      this.forget(key);
    }
  }
}
