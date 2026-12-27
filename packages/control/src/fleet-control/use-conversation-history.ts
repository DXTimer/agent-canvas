import React from "react";
import type {
  ConversationState,
  ConversationSubmission,
  ProviderCatalog,
  SequencedRuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { jsonRequestStatus } from "../data/client-request";
import { conversationClient } from "../data/client-conversation";
import {
  reconcileConversationHistory,
  conversationItemIdentity,
  compactLiveConversationEvent,
  refreshConversationHistory,
  type ConversationHistory,
  type LiveConversationItem,
} from "../data/conversation-history";
import { deriveSessionTimeline, type SessionTimelineModel } from "../data/session-timeline-model";
import { withSessionLifecycle } from "../data/session-timeline-lifecycle";

import { withConversationMessageInputs } from "../data/conversation-message-inputs";
import { CONVERSATION_REFRESH_EVENT } from "./composer-context-bridge";

const EMPTY_LIVE: SequencedRuntimeEvent[] = [];
export function useConversationHistory(
  sessionId: string,
  liveEvents: SequencedRuntimeEvent[] = EMPTY_LIVE,
  resetVersion = 0,
  fallback: SessionTimelineModel,
  sessionStatus?: SessionRecord["status"],
) {
  // Callers may pass an inline []. Treat all empty buffers as the same input:
  // otherwise setProjection renders again, sees a new [], and arms another
  // 50ms projection forever even with no provider activity.
  const live = liveEvents.length ? liveEvents : EMPTY_LIVE;
  const identityReady = sessionId.trim().length > 0;
  const [history, setHistory] = React.useState<
    ConversationHistory & { sessionId: string; resetVersion: number }
  >();
  const [submissions, setSubmissions] = React.useState<ConversationSubmission[]>([]);
  const [catalog, setCatalog] = React.useState<ProviderCatalog>();
  const [operations, setOperations] = React.useState<ConversationState["operations"]>([]);
  const [recovery, setRecovery] = React.useState<{
    sessionId: string;
    value: ConversationState["recovery"];
  }>();
  const [revision, setRevision] = React.useState(0);
  React.useEffect(() => {
    if (!identityReady) return;
    let disposed = false;
    setCatalog(undefined);
    setSubmissions([]);
    setOperations([]);
    let refreshing = false;
    const refreshState = () => {
      if (refreshing) return;
      refreshing = true;
      return conversationClient
        .state(sessionId)
        .then((state) => {
          if (!disposed) {
            setCatalog(state.catalog);
            setSubmissions(state.submissions ?? []);
            setOperations(state.operations);
            setRecovery({ sessionId, value: state.recovery });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false;
        });
    };
    const refresh = (event: Event) => {
      if ((event as CustomEvent).detail?.sessionId !== sessionId) return;
      setRevision((value) => value + 1);
      void refreshState();
    };
    window.addEventListener(CONVERSATION_REFRESH_EVENT, refresh);
    void refreshState();
    const interval = setInterval(() => void refreshState(), 5000);
    return () => {
      clearInterval(interval);
      disposed = true;
      window.removeEventListener(CONVERSATION_REFRESH_EVENT, refresh);
    };
  }, [sessionId, identityReady]);
  const [legacySession, setLegacySession] = React.useState<string>();
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");
  const request = React.useRef(0);
  const current =
    history?.sessionId === sessionId && history.resetVersion === resetVersion ? history : undefined;
  const retained = React.useRef({
    sessionId,
    resetVersion,
    watermark: -1,
    entries: new Map<string, LiveConversationItem>(),
    itemWatermarks: new Map<string, number>(),
    lastSequence: 0,
  });
  if (
    identityReady &&
    (retained.current.sessionId !== sessionId ||
      retained.current.resetVersion !== resetVersion ||
      retained.current.watermark !== (current?.watermark ?? -1))
  )
    retained.current = {
      sessionId,
      resetVersion,
      watermark: current?.watermark ?? -1,
      entries: new Map(),
      itemWatermarks: new Map(),
      lastSequence: current?.watermark ?? 0,
    };
  if (current) {
    for (const page of current.pages)
      for (const item of page.events) {
        const key = conversationItemIdentity(item.event, item.sequence);
        const previous = retained.current.itemWatermarks.get(key) ?? 0;
        if (item.sequence > previous) {
          retained.current.itemWatermarks.set(key, item.sequence);
          retained.current.entries.delete(key);
          for (const pending of live)
            if (
              pending.sequence > item.sequence &&
              pending.sequence > current.watermark &&
              conversationItemIdentity(pending.event, pending.sequence) === key
            )
              retained.current.entries.set(
                key,
                compactLiveConversationEvent(retained.current.entries.get(key), pending),
              );
        }
      }
    for (const item of live) {
      if (item.sequence <= retained.current.lastSequence) continue;
      const key = conversationItemIdentity(item.event, item.sequence);
      if (item.sequence > (retained.current.itemWatermarks.get(key) ?? 0)) {
        const existing = retained.current.entries.get(key);
        if (!existing || existing.sequence < item.sequence)
          retained.current.entries.set(key, compactLiveConversationEvent(existing, item));
      }
      retained.current.lastSequence = item.sequence;
    }
  }
  React.useEffect(() => {
    const generation = ++request.current;
    if (!identityReady) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    void conversationClient
      .history(sessionId)
      .then((page) => {
        if (generation !== request.current) return;
        if (page.protocolVersion === 1) {
          setLegacySession(undefined);
          setHistory((value) => ({
            sessionId,
            resetVersion,
            ...refreshConversationHistory(
              value?.sessionId === sessionId && value.resetVersion === resetVersion
                ? value
                : undefined,
              page,
            ),
          }));
        } else setLegacySession(sessionId);
      })
      .catch((reason) => {
        if (generation !== request.current) return;
        // Only an explicitly unsupported endpoint may use the unfiltered legacy audit stream.
        if ([404, 405].includes(jsonRequestStatus(reason) ?? 0)) setLegacySession(sessionId);
        else setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (generation === request.current) setLoading(false);
      });
    return () => {
      request.current += 1;
    };
  }, [sessionId, resetVersion, revision, identityReady]);
  const oldest = current?.pages.at(-1);
  const loadOlder = React.useCallback(async () => {
    if (!identityReady || !oldest?.hasMore || loading) return;
    const generation = request.current;
    setLoading(true);
    setError("");
    try {
      const page = await conversationClient.history(sessionId, oldest.beforeSequence);
      if (generation === request.current)
        setHistory((value) =>
          value?.sessionId === sessionId && value.resetVersion === resetVersion
            ? { ...value, pages: [...value.pages, page] }
            : value,
        );
    } catch (reason) {
      if (generation === request.current) setError(String(reason));
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }, [oldest, loading, sessionId, resetVersion, identityReady]);
  const latest = React.useRef({ current, fallback, submissions, sessionId, resetVersion });
  latest.current = { current, fallback, submissions, sessionId, resetVersion };
  const [projection, setProjection] = React.useState<{
    sessionId: string;
    resetVersion: number;
    model: SessionTimelineModel;
  }>();
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => {
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const { current, fallback, submissions, sessionId, resetVersion } = latest.current;
      if (!current) return;
      const projected = deriveSessionTimeline(
        reconcileConversationHistory(current, [...retained.current.entries.values()]),
        undefined,
        fallback.approvalHistory ?? fallback.pendingApprovals,
      );
      setProjection({
        sessionId,
        resetVersion,
        model: withConversationMessageInputs(
          { ...projected, unverifiedApprovals: fallback.unverifiedApprovals },
          [...current.pages.flatMap((page) => page.submissions ?? []), ...submissions],
        ),
      });
    }, 50);
  }, [current, live, fallback, sessionId, resetVersion, submissions]);
  React.useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
    },
    [sessionId],
  );
  const model =
    projection?.sessionId === sessionId && projection.resetVersion === resetVersion && current
      ? projection.model
      : legacySession === sessionId
        ? fallback
        : { ...fallback, entries: [], plan: undefined, usage: undefined };
  return {
    model: withSessionLifecycle(model, sessionStatus),
    catalog,
    operations,
    recovery: recovery?.sessionId === sessionId ? recovery.value : undefined,
    submissions,
    hasMore: oldest?.hasMore ?? false,
    loadOlder,
    loading,
    error,
  };
}
