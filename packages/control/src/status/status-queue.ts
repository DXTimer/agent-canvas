export type NoticeStatus = "info" | "success" | "warning" | "error";

export type StatusQueueInput<T> = {
  key: string;
  source: string;
  title: string;
  status: NoticeStatus;
  payload: T;
  /** Viewer progress disappears when it resolves instead of becoming history. */
  retainInHistory?: boolean;
};

export type StatusQueueEntry<T> = StatusQueueInput<T> & {
  active: boolean;
  unread: boolean;
  dismissed: boolean;
  updatedAt: number;
};

/** Session-local history. Live owners are separate so duplicate notices resolve together. */
export class StatusQueue<T> {
  private owners = new Map<string, StatusQueueInput<T>>();
  private entries: StatusQueueEntry<T>[] = [];
  private listeners = new Set<() => void>();

  constructor(
    private historyLimit = 50,
    private now = Date.now,
  ) {}

  getSnapshot = () => this.entries;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  publish(owner: string, input: StatusQueueInput<T>) {
    const previous = this.owners.get(owner);
    if (previous?.key !== input.key) this.release(owner);
    this.owners.set(owner, input);
    const existing = this.entries.find((entry) => entry.key === input.key);
    const recurring = existing && !existing.active;
    const changed =
      existing && (existing.status !== input.status || existing.title !== input.title);
    const entry: StatusQueueEntry<T> = {
      ...input,
      active: true,
      unread: !existing || recurring || changed ? true : existing.unread,
      dismissed: recurring || changed ? false : (existing?.dismissed ?? false),
      updatedAt: !existing || recurring || changed ? this.now() : existing.updatedAt,
    };
    // Keep order stable during polling; a recurrence moves to the front.
    this.entries =
      existing && !recurring
        ? this.entries.map((item) => (item.key === input.key ? entry : item))
        : [entry, ...this.entries.filter((item) => item.key !== input.key)];
    this.emit();
  }

  release(owner: string) {
    const input = this.owners.get(owner);
    if (!input) return;
    this.owners.delete(owner);
    const other = [...this.owners.values()].find((item) => item.key === input.key);
    this.entries = this.entries
      .filter((entry) => entry.key !== input.key || !!other || input.retainInHistory !== false)
      .map((entry) =>
        entry.key !== input.key
          ? entry
          : {
              ...entry,
              active: !!other,
              // The center renders actions only while a live owner is still present.
              payload: other?.payload ?? entry.payload,
            },
      );
    this.trimHistory();
    this.emit();
  }

  markRead() {
    if (!this.entries.some((entry) => entry.unread)) return;
    this.entries = this.entries.map((entry) => ({ ...entry, unread: false }));
    this.emit();
  }

  dismiss(key: string) {
    this.entries = this.entries.map((entry) =>
      entry.key === key ? { ...entry, dismissed: true, unread: false } : entry,
    );
    this.emit();
  }

  clearRecent() {
    this.entries = this.entries.filter((entry) => entry.active);
    this.emit();
  }

  private trimHistory() {
    let recent = 0;
    this.entries = this.entries.filter((entry) => entry.active || recent++ < this.historyLimit);
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}
