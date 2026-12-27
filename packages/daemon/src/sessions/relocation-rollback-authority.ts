import type { SessionRecord, SessionRelocationOperation } from "@agent-canvas/shared";
import type { SessionRelocationAdapterContext } from "./relocation-adapters";

/** One-use in-process authority for the controller's empty-input source resume. */
export function createRelocationRollbackAuthority(deps: {
  localHostId: string;
  getSession: (id: string) => SessionRecord | undefined;
  getActiveOperation: (id: string) => SessionRelocationOperation | undefined;
}) {
  const active = new WeakMap<object, SessionRelocationAdapterContext>();
  function valid(context: SessionRelocationAdapterContext, requested: SessionRecord) {
    const expected = context.operation;
    const operation = deps.getActiveOperation(requested.id);
    const session = deps.getSession(requested.id);
    return Boolean(
      session &&
      operation &&
      requested.id === context.session.id &&
      requested.id === expected.sessionId &&
      requested.adapterSessionId === context.session.adapterSessionId &&
      session.adapterSessionId === context.session.adapterSessionId &&
      requested.contextId === context.session.contextId &&
      session.contextId === context.session.contextId &&
      requested.runtimeAdapter === context.session.runtimeAdapter &&
      session.runtimeAdapter === context.session.runtimeAdapter &&
      session.placement?.ownerHostId === deps.localHostId &&
      session.placement.epoch === expected.basePlacementEpoch &&
      !session.placement.conflictingOwnerHostIds?.length &&
      expected.sourceHostId === deps.localHostId &&
      expected.phase === "rolling_back" &&
      operation.phase === "rolling_back" &&
      operation.id === expected.id &&
      operation.sessionId === expected.sessionId &&
      operation.attempt === expected.attempt &&
      operation.sourceHostId === expected.sourceHostId &&
      operation.targetHostId === expected.targetHostId &&
      operation.basePlacementEpoch === expected.basePlacementEpoch &&
      operation.targetPlacementEpoch === expected.targetPlacementEpoch &&
      operation.updatedAt === expected.updatedAt,
    );
  }
  return {
    async run<T>(
      context: SessionRelocationAdapterContext,
      action: (authority: object) => T | Promise<T>,
    ): Promise<T> {
      if (!valid(context, context.session))
        throw new Error("Source rollback authority is stale or does not own this session.");
      const authority = Object.freeze({});
      active.set(authority, context);
      try {
        return await action(authority);
      } finally {
        active.delete(authority);
      }
    },
    consume(session: SessionRecord, authority?: object) {
      if (!authority) return false;
      const context = active.get(authority);
      active.delete(authority);
      if (!context || !valid(context, session))
        throw new Error("Source rollback authority is stale or does not own this session.");
      return true;
    },
  };
}
