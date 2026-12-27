import type {
  ProviderSessionBinding,
  ProviderTransport,
  SessionRecord,
} from "@agent-canvas/shared";

/** Legacy CLI discovery is not evidence about a structured provider's native ID. */
export function permitsLegacyIdentityBackfill(transport: ProviderTransport | undefined): boolean {
  return transport === "claude-pty" || transport === "codex-pty";
}

export function authoritativeNativeBinding(
  session: SessionRecord | undefined,
  binding: ProviderSessionBinding | undefined,
  providerInstanceId: string,
  nativeId: string,
): ProviderSessionBinding | undefined {
  const id = nativeId.trim();
  if (
    !session ||
    !binding ||
    binding.sessionId !== session.id ||
    binding.providerInstanceId !== providerInstanceId ||
    !id
  )
    return undefined;
  // A real differing binding is authoritative (e.g. a resumed old connection must
  // not overwrite it). Rewind persists its new binding before this callback.
  if (
    binding.adapterSessionId &&
    binding.adapterSessionId !== session.id &&
    binding.adapterSessionId !== id
  )
    return undefined;
  if (
    session.adapterSessionId &&
    session.adapterSessionId !== session.id &&
    session.adapterSessionId !== id &&
    binding.adapterSessionId !== id
  )
    return undefined;
  return { ...binding, adapterSessionId: id, resumeCursor: id };
}

type IdentityDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): { get(...params: unknown[]): unknown };
};

/** Both durable identities commit before observers can see a native adoption. */
export function persistNativeIdentity(
  db: IdentityDatabase,
  session: SessionRecord,
  previous: ProviderSessionBinding,
  next: ProviderSessionBinding,
  timestamp: string,
): void {
  db.exec("SAVEPOINT native_identity");
  try {
    const sessionWrite = db
      .prepare(
        `UPDATE sessions SET adapter_session_id = ?, updated_at = ? WHERE id = ? AND adapter_session_id IS ? RETURNING id`,
      )
      .get(next.adapterSessionId, timestamp, session.id, session.adapterSessionId ?? null);
    const bindingWrite = db
      .prepare(
        `UPDATE provider_session_bindings SET adapter_session_id = ?, resume_cursor = ? WHERE session_id = ? AND provider_instance_id = ? AND adapter_session_id IS ? RETURNING session_id`,
      )
      .get(
        next.adapterSessionId,
        next.resumeCursor,
        session.id,
        previous.providerInstanceId,
        previous.adapterSessionId ?? null,
      );
    // Bun counts trigger side effects in run().changes. RETURNING confirms
    // the exact fenced row without mistaking Root progress writes for a conflict.
    if (!sessionWrite || !bindingWrite)
      throw new Error("Native session identity changed during adoption.");
    db.exec("RELEASE native_identity");
  } catch (error) {
    db.exec("ROLLBACK TO native_identity");
    db.exec("RELEASE native_identity");
    throw error;
  }
}
