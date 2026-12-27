/** Bounded metadata for native protocol troubleshooting. Payload contents are deliberately never retained. */
export class ProtocolDiagnostics {
  private readonly pending = new Map<string, { operation: string; startedAt: number }>();
  private readonly uncertain = new Map<string, { operation: string; startedAt: number }>();
  private decodeFailures = 0;
  private unknownEvents = 0;
  private transportFailures = 0;
  private lastFailure?: { at: string; kind: "decode" | "transport"; name: string };
  private lastUnknownEvent?: { at: string; type: string };

  failure(error: unknown): void {
    const decode = error instanceof SyntaxError;
    if (decode) this.decodeFailures += 1;
    else this.transportFailures += 1;
    this.lastFailure = {
      at: new Date().toISOString(),
      kind: decode ? "decode" : "transport",
      name: error instanceof Error ? error.name.slice(0, 80) : "UnknownError",
    };
  }
  unknown(type: string): void {
    this.unknownEvents += 1;
    this.lastUnknownEvent = { at: new Date().toISOString(), type: type.slice(0, 160) };
  }
  async operation<T>(operation: string, run: () => Promise<T>): Promise<T> {
    const id = crypto.randomUUID();
    const entry = { operation, startedAt: Date.now() };
    this.pending.set(id, entry);
    try {
      return await run();
    } catch (error) {
      this.failure(error);
      if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) {
        this.uncertain.set(id, entry);
        if (this.uncertain.size > 20) this.uncertain.delete(this.uncertain.keys().next().value!);
      }
      throw error;
    } finally {
      this.pending.delete(id);
    }
  }
  snapshot() {
    const age = (entry: { operation: string; startedAt: number }) => ({
      operation: entry.operation,
      ageMs: Date.now() - entry.startedAt,
    });
    const pending = [...this.pending.values()].map(age);
    return {
      decodeFailures: this.decodeFailures,
      unknownEvents: this.unknownEvents,
      transportFailures: this.transportFailures,
      lastFailure: this.lastFailure,
      lastUnknownEvent: this.lastUnknownEvent,
      pendingCount: pending.length,
      oldestPendingAgeMs: Math.max(0, ...pending.map((entry) => entry.ageMs)),
      pending: pending.slice(0, 20),
      uncertain: [...this.uncertain.values()].map(age),
    };
  }
}
