import type {
  FilesystemContextRecord,
  ForkSessionRequest,
  RuntimeAdapter,
  SessionRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { httpError } from "../http";

export type RuntimeAdapterHandler = {
  start: (
    session: SessionRecord,
    context: FilesystemContextRecord,
    request: StartSessionRequest,
  ) => void;
  resume: (session: SessionRecord, context: FilesystemContextRecord) => void;
  followUp: (session: SessionRecord, text: string) => void;
  fork?: (
    parentSession: SessionRecord,
    childSession: SessionRecord,
    context: FilesystemContextRecord,
    request: ForkSessionRequest,
  ) => void;
  resolveAdapterSessionId?: (session: SessionRecord) => string;
  cleanup?: (session: SessionRecord) => void | Promise<void>;
  terminalLog?: (session: SessionRecord) => string;
};

type RuntimeAdapterHandlers = Partial<Record<RuntimeAdapter, RuntimeAdapterHandler>>;

export function implementedRuntimeAdapter(
  handlers: RuntimeAdapterHandlers,
  adapter: RuntimeAdapter,
) {
  return handlers[adapter] !== undefined;
}

export function runtimeAdapterHandler(handlers: RuntimeAdapterHandlers, adapter: RuntimeAdapter) {
  const handler = handlers[adapter];
  if (!handler) throw httpError(400, `Runtime adapter is not implemented yet: ${adapter}`);
  return handler;
}

export function startRuntimeAdapter({
  handlers,
  session,
  context,
  request,
}: {
  handlers: RuntimeAdapterHandlers;
  session: SessionRecord;
  context: FilesystemContextRecord;
  request: StartSessionRequest;
}) {
  runtimeAdapterHandler(handlers, session.runtimeAdapter).start(session, context, request);
}

export function followUpRuntimeAdapter({
  handlers,
  session,
  text,
  onMissingHandler,
}: {
  handlers: RuntimeAdapterHandlers;
  session: SessionRecord;
  text: string;
  onMissingHandler: () => void;
}) {
  const handler = handlers[session.runtimeAdapter];
  if (handler) {
    handler.followUp(session, text);
    return;
  }
  onMissingHandler();
}

export function resumeRuntimeAdapter({
  handlers,
  session,
  context,
}: {
  handlers: RuntimeAdapterHandlers;
  session: SessionRecord;
  context: FilesystemContextRecord;
}) {
  runtimeAdapterHandler(handlers, session.runtimeAdapter).resume(session, context);
}

export function cleanupRuntimeAdapter(handlers: RuntimeAdapterHandlers, session: SessionRecord) {
  return handlers[session.runtimeAdapter]?.cleanup?.(session);
}

export function terminalLogForRuntimeAdapter(
  handlers: RuntimeAdapterHandlers,
  session: SessionRecord,
) {
  return handlers[session.runtimeAdapter]?.terminalLog?.(session) ?? "";
}

export function resolveAdapterSessionId({
  handlers,
  session,
  onResolved,
}: {
  handlers: RuntimeAdapterHandlers;
  session: SessionRecord;
  onResolved: (adapterSessionId: string) => void;
}) {
  if (session.adapterSessionId) return session.adapterSessionId;
  const resolved = handlers[session.runtimeAdapter]?.resolveAdapterSessionId?.(session);
  if (resolved) {
    onResolved(resolved);
    return resolved;
  }
  return "";
}

export function forkRuntimeAdapter({
  handlers,
  parentSession,
  childSession,
  context,
  request,
}: {
  handlers: RuntimeAdapterHandlers;
  parentSession: SessionRecord;
  childSession: SessionRecord;
  context: FilesystemContextRecord;
  request: ForkSessionRequest;
}) {
  const handler = runtimeAdapterHandler(handlers, parentSession.runtimeAdapter);
  if (!handler.fork)
    throw httpError(400, `Runtime adapter cannot fork: ${parentSession.runtimeAdapter}`);
  handler.fork(parentSession, childSession, context, request);
}

export function createRuntimeAdapterDispatch({
  handlers,
  onMissingFollowUp,
  onResolvedAdapterSessionId,
  canResolveAdapterSessionId,
}: {
  handlers: RuntimeAdapterHandlers;
  onMissingFollowUp: (session: SessionRecord) => void;
  onResolvedAdapterSessionId: (session: SessionRecord, adapterSessionId: string) => void;
  canResolveAdapterSessionId?: (session: SessionRecord) => boolean;
}) {
  return {
    implemented: (adapter: RuntimeAdapter) => implementedRuntimeAdapter(handlers, adapter),
    handler: (adapter: RuntimeAdapter) => runtimeAdapterHandler(handlers, adapter),
    start: (
      session: SessionRecord,
      context: FilesystemContextRecord,
      request: StartSessionRequest,
    ) => startRuntimeAdapter({ handlers, session, context, request }),
    resume: (session: SessionRecord, context: FilesystemContextRecord) =>
      resumeRuntimeAdapter({ handlers, session, context }),
    followUp: (session: SessionRecord, text: string) =>
      followUpRuntimeAdapter({
        handlers,
        session,
        text,
        onMissingHandler: () => onMissingFollowUp(session),
      }),
    cleanup: (session: SessionRecord) => cleanupRuntimeAdapter(handlers, session),
    terminalLog: (session: SessionRecord) => terminalLogForRuntimeAdapter(handlers, session),
    resolveAdapterSessionId: (session: SessionRecord) =>
      canResolveAdapterSessionId?.(session) === false
        ? (session.adapterSessionId ?? "")
        : resolveAdapterSessionId({
            handlers,
            session,
            onResolved: (adapterSessionId) => onResolvedAdapterSessionId(session, adapterSessionId),
          }),
    fork: (
      parentSession: SessionRecord,
      childSession: SessionRecord,
      context: FilesystemContextRecord,
      request: ForkSessionRequest,
    ) => forkRuntimeAdapter({ handlers, parentSession, childSession, context, request }),
  };
}
