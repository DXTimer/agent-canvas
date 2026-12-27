/** Share expensive inference resources, releasing them only after all work ends. */
export class IdleResource<T> {
  private pending: Promise<T> | null = null;
  private disposal: Promise<void> = Promise.resolve();
  private users = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly load: () => Promise<T>,
    private readonly dispose: (value: T) => Promise<void>,
    private readonly idleMs: number,
    private readonly onDisposalError: (error: unknown) => void,
  ) {}

  async use<R>(run: (value: T) => Promise<R>): Promise<R> {
    this.users += 1;
    clearTimeout(this.timer);
    try {
      this.pending ??= this.disposal.then(this.load).catch((error: unknown) => {
        this.pending = null;
        throw error;
      });
      return await run(await this.pending);
    } finally {
      this.users -= 1;
      if (this.users === 0 && this.pending) {
        this.timer = setTimeout(() => {
          if (this.users || !this.pending) return;
          const retired = this.pending;
          this.pending = null;
          // New inference waits for disposal rather than loading a second model
          // while the old GPU/WASM session is still being released.
          this.disposal = retired.then(this.dispose).catch(this.onDisposalError);
        }, this.idleMs);
        this.timer.unref?.();
      }
    }
  }
}
