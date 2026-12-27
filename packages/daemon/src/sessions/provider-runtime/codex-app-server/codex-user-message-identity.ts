import type { RuntimeEvent } from "@agent-canvas/shared";

/** Native turn order, never text equality, identifies the submitted user item. */
export class CodexUserMessageIdentity {
  private readonly firstItems = new Map<string, string | null>();

  beginTurn(threadId: string, turnId: string): void {
    const key = JSON.stringify([threadId, turnId]);
    if (!this.firstItems.has(key)) this.remember(key, null);
  }

  seedTurn(
    threadId: string,
    turnId: string,
    items: ReadonlyArray<{ type: string; id: string }>,
  ): void {
    const first = items.find((item) => item.type === "userMessage");
    if (first) this.remember(JSON.stringify([threadId, turnId]), first.id);
  }

  observeStartedUser(threadId: string, turnId: string, itemId: string): void {
    const key = JSON.stringify([threadId, turnId]);
    // item/started follows native item order. Completion snapshots may arrive
    // later or be replayed; they must never decide which input began a turn.
    if (this.firstItems.get(key) === null) this.remember(key, itemId);
  }

  initialNativeItemId(threadId: string, turnId: string): string | undefined {
    return this.firstItems.get(JSON.stringify([threadId, turnId])) ?? undefined;
  }

  project(event: RuntimeEvent): RuntimeEvent {
    if (
      event.type !== "message_chunk" ||
      event.role !== "user" ||
      !event.threadId ||
      !event.turnId ||
      !event.itemId
    )
      return event;
    const key = JSON.stringify([event.threadId, event.turnId]);
    // If history/start was not observed, retain native identity rather than
    // guessing that a late or resumed steering message was the initial prompt.
    if (!this.firstItems.has(key)) return event;
    const first = this.firstItems.get(key);
    if (event.itemId !== first) return event;
    const itemId = `user:${event.turnId}`;
    return { ...event, nativeItemId: event.itemId, itemId, streamId: `${itemId}:message` };
  }

  private remember(key: string, itemId: string | null): void {
    this.firstItems.set(key, itemId);
    // Eviction loses an alias, never native message identity.
    if (this.firstItems.size > 256) this.firstItems.delete(this.firstItems.keys().next().value!);
  }
}
