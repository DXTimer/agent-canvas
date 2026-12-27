import { randomUUID } from "node:crypto";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { runtimeEventBytes, RUNTIME_EVENT_MAX_BYTES } from "./payload-limits";

// Fixed deadlines; candidate measurements are recorded with issue-31 acceptance.
export const RUNTIME_TEXT_BATCH_WINDOW_MS = 10;
export const RUNTIME_TEXT_BATCH_BYTES = 2 * 1024;
type TextEvent = Extract<RuntimeEvent, { type: "message_chunk" }>;

function key(event: RuntimeEvent): string | undefined {
  if (
    event.type !== "message_chunk" ||
    (event.role !== "assistant" && event.role !== "thought") ||
    event.contentMode !== "delta" ||
    !event.eventId ||
    !event.itemId ||
    !event.streamId ||
    !event.turnId ||
    !event.threadId ||
    !event.runtimeGenerationId ||
    event.textBatch
  )
    return;
  return JSON.stringify([
    event.providerInstanceId,
    event.providerKind,
    event.runtimeGenerationId,
    event.sessionId,
    event.threadId,
    event.parentThreadId,
    event.parentTurnId,
    event.parentToolUseId,
    event.turnId,
    event.itemId,
    event.nativeItemId,
    event.nativeParentItemId,
    event.streamId,
    event.role,
  ]);
}

/** Reduces raw text-event count before queue submission, persistence and publication. */
export function createRuntimeEventCoalescer(options: {
  emit: (event: RuntimeEvent) => void | Promise<void>;
  windowMs?: number;
  byteCap?: number;
  now?: () => number;
  setTimer?: (fn: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}) {
  const windowMs = options.windowMs ?? RUNTIME_TEXT_BATCH_WINDOW_MS;
  const byteCap = options.byteCap ?? RUNTIME_TEXT_BATCH_BYTES;
  const now = options.now ?? Date.now;
  const setTimer =
    options.setTimer ??
    ((fn: () => void, delay: number) => setTimeout(fn, delay) as ReturnType<typeof setTimeout>);
  const clearTimer = options.clearTimer ?? clearTimeout;
  const pending = new Set<Promise<void>>();
  const failures: unknown[] = [];
  const emit = (event: RuntimeEvent) => {
    let receipt: Promise<void>;
    try {
      receipt = Promise.resolve(options.emit(event));
    } catch (error) {
      receipt = Promise.reject(error);
    }
    pending.add(receipt);
    void receipt.then(
      () => pending.delete(receipt),
      (error) => {
        pending.delete(receipt);
        if (failures.length < 64) failures.push(error);
      },
    );
  };
  const sessions = new Map<
    string,
    { key: string; nextAt: number; event?: TextEvent; timer?: ReturnType<typeof setTimeout> }
  >();
  const flush = (sessionId: string) => {
    const state = sessions.get(sessionId);
    if (!state) return;
    if (state.timer) clearTimer(state.timer);
    state.timer = undefined;
    if (state.event) {
      const event = state.event;
      state.event = undefined;
      state.nextAt = now() + windowMs;
      emit(event);
      arm(sessionId, state);
    }
  };
  const arm = (sessionId: string, state: NonNullable<ReturnType<typeof sessions.get>>) => {
    if (!state.timer)
      state.timer = setTimer(
        () => {
          state.timer = undefined;
          if (sessions.get(sessionId) !== state) return;
          if (state.event) flush(sessionId);
          else sessions.delete(sessionId);
        },
        Math.max(0, state.nextAt - now()),
      );
  };
  const reset = (id: string) => {
    flush(id);
    const state = sessions.get(id);
    if (state?.timer) clearTimer(state.timer);
    sessions.delete(id);
  };
  return {
    push(incoming: RuntimeEvent) {
      const event = { ...incoming, eventId: incoming.eventId ?? randomUUID() } as RuntimeEvent;
      const identity = key(incoming);
      const previous = sessions.get(event.sessionId);
      if (!identity || windowMs <= 0 || event.type !== "message_chunk") {
        reset(event.sessionId);
        emit(event);
        return;
      }
      if (!previous || previous.key !== identity || (!previous.event && now() >= previous.nextAt)) {
        reset(event.sessionId);
        const state = { key: identity, nextAt: now() + windowMs };
        sessions.set(event.sessionId, state);
        arm(event.sessionId, state);
        emit(event);
        return;
      }
      const state = previous;
      if (state.event?.textBatch?.some((part) => part.eventId === event.eventId)) return;
      const part = {
        eventId: event.eventId!,
        timestamp: event.timestamp,
        bytes: Buffer.byteLength(event.text),
      };
      const candidate: TextEvent = state.event
        ? {
            ...state.event,
            text: state.event.text + event.text,
            textBatch: [...state.event.textBatch!, part],
          }
        : { ...event, textBatch: [part] };
      if (
        Buffer.byteLength(candidate.text) > byteCap ||
        candidate.textBatch!.length > 64 ||
        runtimeEventBytes(candidate) > RUNTIME_EVENT_MAX_BYTES
      ) {
        flush(event.sessionId);
        emit(event);
        state.nextAt = now() + windowMs;
        return;
      }
      state.event = candidate;
      arm(event.sessionId, state);
    },
    flush(sessionId?: string) {
      if (sessionId) reset(sessionId);
      else for (const id of [...sessions.keys()]) reset(id);
    },
    async drain() {
      for (const id of [...sessions.keys()]) reset(id);
      while (pending.size) await Promise.allSettled([...pending]);
      if (failures.length) {
        const errors = failures.splice(0);
        throw new AggregateError(errors, "Canonical runtime commits failed.");
      }
    },
    get activeSessionCount() {
      return sessions.size;
    },
    get bufferedBytes() {
      return [...sessions.values()].reduce(
        (n, state) => n + (state.event ? Buffer.byteLength(state.event.text) : 0),
        0,
      );
    },
  };
}
