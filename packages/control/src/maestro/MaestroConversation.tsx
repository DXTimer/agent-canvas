import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  ConversationState,
  MaestroSnapshot,
  ConversationPage,
  StructuredTurnInput,
  ProviderRequestsResponse,
} from "@agent-canvas/shared";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Section } from "@astryxdesign/core/Section";
import { Archive, MessageSquare, Network, Settings2, SquarePen } from "lucide-react";
import { StatusNotice } from "../status/StatusCenter";
import { List, ListItem } from "@astryxdesign/core/List";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { SessionRichView } from "../fleet-control/SessionRichView";
import { SessionCodingComposer } from "../fleet-control/SessionCodingComposer";
import { CodingConversationColumn } from "../fleet-control/CodingConversationColumn";
import { ComposerApprovalPanel } from "../fleet-control/ComposerApprovalPanel";
import { respondToApproval } from "../fleet-control/session-controller-methods";
import { fleetStore } from "../data/store";
import {
  loadProviderRequests,
  respondToUserInput,
  stopSession,
  resumeSession,
} from "../data/client";
import { deriveSessionTimeline } from "../data/session-timeline-model";
import { maestroClient } from "../data/client-maestro";
import { conversationClient } from "../data/client-conversation";
import { inspectWork } from "../data/client-work";
import { useWorkFollowUpRequests, openSessionInWorkspace } from "../fleet-control/maestro-surface";
import {
  refreshConversationHistory,
  reconcileConversationHistory,
  type ConversationHistory,
} from "../data/conversation-history";
import { MaestroVoiceButton } from "./VoiceShell";

export function MaestroConversation({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const [snapshot, setSnapshot] = useState<MaestroSnapshot>();
  const [selected, setSelected] = useState<string>();
  const [history, setHistory] = useState<ConversationHistory>();
  const [state, setState] = useState<ConversationState>();
  const [requests, setRequests] = useState<ProviderRequestsResponse>();
  const [recovering, setRecovering] = useState(false);
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  useSyncExternalStore(
    (listener) => fleetStore.subscribe(listener),
    () => fleetStore.version,
  );
  const [error, setError] = useState("");
  const [workReference, setWorkReference] = useState<{ id: string; title: string }>();
  useWorkFollowUpRequests((task) => {
    setSelected(undefined);
    void inspectWork(`session:${task.taskId}`, new AbortController().signal)
      .then((item) => {
        if (item.session) setWorkReference({ id: item.session.id, title: task.title });
      })
      .catch((error) => setError(String(error)));
  });
  const sessionId = selected ?? snapshot?.conversation?.sessionId;
  const currentSessionId = useRef(sessionId);
  currentSessionId.current = sessionId;
  const historyScope = useMemo(() => ({ sessionId }), [sessionId]);
  const currentHistoryScope = useRef(historyScope);
  currentHistoryScope.current = historyScope;
  const refresh = useCallback(async () => {
    setSnapshot(await maestroClient.snapshot());
    setError("");
  }, []);
  useEffect(() => {
    void refresh().catch((error) => setError(String(error)));
    const timer = setInterval(() => void refresh().catch((error) => setError(String(error))), 2000);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    setHistory(undefined);
    setState(undefined);
    setRequests(undefined);
    if (!sessionId) return;
    void fleetStore.seedRuntimeEvents(sessionId);
    let disposed = false;
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const [page, state, requests] = await Promise.all([
          conversationClient.history(sessionId),
          conversationClient.state(sessionId),
          loadProviderRequests(sessionId),
        ]);
        if (!disposed) {
          setHistory((history) => refreshConversationHistory(history, page));
          setState(state);
          setRequests(requests);
        }
      } catch (error) {
        if (!disposed) setError(String(error));
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 1000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [sessionId]);
  const liveEvents = fleetStore.snapshot.runtimeEvents[sessionId ?? ""];
  const approvals = fleetStore.snapshot.approvalLifecycles?.[sessionId ?? ""];
  const timeline = useMemo(() => {
    const events = history
      ? reconcileConversationHistory(
          history,
          fleetStore.snapshot.runtimeEventEntries?.[sessionId ?? ""] ?? [],
        )
      : (liveEvents ?? []);
    const model = deriveSessionTimeline(
      events.map((event) => {
        if (event.type !== "message_chunk" || event.role !== "user") return event;
        const context = event.text.lastIndexOf("\n\n[Daemon turn context: ");
        return context >= 0 ? { ...event, text: event.text.slice(0, context) } : event;
      }),
      undefined,
      approvals ?? [],
    );
    if (requests)
      model.pendingUserInputs = deriveSessionTimeline(
        requests.requests.map((r) => r.event),
      ).pendingUserInputs;
    return model;
  }, [history, liveEvents, approvals, requests, sessionId]);
  const conversation =
    snapshot?.conversation?.sessionId === sessionId
      ? snapshot?.conversation
      : snapshot?.archives.find((c) => c.sessionId === sessionId);
  const sel = {
    id: sessionId,
    role: "maestro",
    providerKind: conversation?.providerKind ?? "codex-cli",
    timeline,
    inputHint: "Message Maestro",
    conversationHistory: {
      hasMore: history?.pages.at(-1)?.hasMore,
      catalog: state?.catalog,
      operations: state?.operations,
      loadOlder: async () => {
        const before = history?.pages.at(-1)?.beforeSequence;
        if (!sessionId || !before || currentHistoryScope.current !== historyScope) return;
        const older: ConversationPage = await conversationClient.history(sessionId, before);
        setHistory((current) =>
          currentHistoryScope.current !== historyScope
            ? current
            : current
              ? { ...current, pages: [...current.pages, older] }
              : { pages: [older], watermark: older.lastSequence },
        );
      },
    },
    capabilities: { structuredApprovals: conversation?.state !== "archived" },
    approvalRecovery: fleetStore.approvalRecovery[sessionId ?? ""],
    refreshApprovals: () => sessionId && fleetStore.seedRuntimeEvents(sessionId),
    respondToApproval: (
      requestId: string,
      decision: "allow" | "deny",
      note: string | undefined,
      identity: Parameters<typeof respondToApproval>[5],
    ) => {
      if (!sessionId) throw new Error("Select a conversation first.");
      return respondToApproval(
        {
          store: fleetStore,
          state: {
            get selectedId() {
              return currentSessionId.current ?? "";
            },
          },
        },
        sessionId,
        requestId,
        decision,
        note,
        identity,
      );
    },
    respondToUserInput: async (requestId: string, text: string) => {
      if (!sessionId || currentSessionId.current !== sessionId)
        throw new Error("The conversation changed.");
      const target = requests?.requests.find((r) => r.event.requestId === requestId)?.target;
      await respondToUserInput(sessionId, { requestId, text, expectedTarget: target });
    },
    onStop: async () => {
      if (sessionId && state?.activeTurnId)
        await conversationClient.interrupt(sessionId, state.activeTurnId);
    },
    prepareTurnInput: (input: StructuredTurnInput) =>
      workReference
        ? {
            ...input,
            text: `[Human-selected work: session:${workReference.id} (${workReference.title})]\n${input.text}`,
          }
        : input,
    onSubmitted: () => setWorkReference(undefined),
  };
  const pausedObjectives =
    snapshot?.objectives.filter((objective) => objective.state === "paused") ?? [];
  const hasUncertainDelivery =
    snapshot?.operations.some((operation) => operation.state === "delivery_unknown") ?? false;
  const hasWorkerReports =
    snapshot?.objectives.some((objective) => objective.workSessionIds.length > 0) ?? false;
  // Keep the existing 340px Work panel and docked composer. Context can occupy
  // at most 40% of this pane; the remaining height belongs to the chat scroll.
  return (
    <VStack height="100%" minHeight={0} gap={0}>
      <HStack gap={3} padding={4} vAlign="center" wrap="wrap">
        <HStack
          width="var(--spacing-10)"
          height="var(--spacing-10)"
          hAlign="center"
          vAlign="center"
          style={{
            background: "var(--color-background-muted)",
            borderRadius: "var(--radius-container)",
          }}
        >
          <Icon icon={Network} color="secondary" />
        </HStack>
        <StackItem size="fill">
          <VStack gap={0.5}>
            <Heading level={3}>Maestro</Heading>
            <Text type="supporting" color="secondary">
              Plan and coordinate your work
            </Text>
          </VStack>
        </StackItem>
        <HStack gap={1} vAlign="center">
          <MaestroVoiceButton />
          <Button
            size="sm"
            icon={<Icon icon={SquarePen} size="sm" />}
            label="Fresh Chat"
            isDisabled={!snapshot?.conversation}
            onClick={async () => {
              await maestroClient.chat();
              setSelected(undefined);
              setWorkReference(undefined);
              await refresh();
            }}
          />
          {onOpenSettings && (
            <IconButton
              size="sm"
              variant="ghost"
              icon={<Icon icon={Settings2} size="sm" />}
              label="Maestro settings"
              tooltip="Maestro settings"
              onClick={onOpenSettings}
            />
          )}
        </HStack>
      </HStack>
      {error && (
        <StatusNotice source="Maestro" status="error" title="Maestro" description={error} />
      )}
      {state?.recovery && (
        <StatusNotice
          source="Maestro"
          status="warning"
          title="Previous turn needs reconciliation"
          description="The harness has not confirmed how the previous turn ended. Its input will not be resent. You can explicitly end that turn and reconnect to keep working through the accepted queue."
          endContent={
            <Button
              size="sm"
              label="End uncertain turn and reconnect"
              isDisabled={recovering || state.recovery.state === "checking"}
              onClick={async () => {
                if (!sessionId) return;
                setRecovering(true);
                try {
                  await stopSession(sessionId);
                  await resumeSession(sessionId);
                } catch (error) {
                  setError(String(error));
                } finally {
                  setRecovering(false);
                }
              }}
            />
          }
        />
      )}
      {!snapshot?.conversation && (
        <Banner
          status="info"
          title="Set up Maestro"
          description="Choose a Codex app-server or Claude Agent SDK profile and model in Maestro settings."
        />
      )}
      {snapshot?.archives.length ? (
        <HStack gap={1} paddingInline={4} paddingBlock={1} wrap="wrap">
          <Button
            size="sm"
            variant={selected ? "ghost" : "secondary"}
            icon={<Icon icon={MessageSquare} size="sm" />}
            label="Active chat"
            aria-pressed={!selected}
            onClick={() => {
              setSelected(undefined);
            }}
          />
          {snapshot.archives.slice(0, 5).map((c) => (
            <Button
              key={c.sessionId}
              size="sm"
              variant={selected === c.sessionId ? "secondary" : "ghost"}
              icon={<Icon icon={Archive} size="sm" />}
              label={`${c.state === "draining" ? "Finishing" : "Archived"} · ${new Date(c.createdAt).toLocaleTimeString()}`}
              aria-pressed={selected === c.sessionId}
              onClick={() => {
                setSelected(c.sessionId);
              }}
            />
          ))}
        </HStack>
      ) : null}
      {(pausedObjectives.length > 0 ||
        (!selected && Boolean(snapshot?.operations.length)) ||
        (sessionId && hasWorkerReports)) && (
        <VStack
          gap={2}
          paddingInline={4}
          paddingBlock={2}
          isScrollable
          style={{ maxHeight: "40%", flexShrink: 0 }}
        >
          <CodingConversationColumn gap={2}>
            {pausedObjectives.length > 0 && (
              <Section
                variant="muted"
                padding={3}
                style={{ borderRadius: "var(--radius-container)", overflow: "hidden" }}
              >
                <VStack gap={2}>
                  <HStack gap={2} vAlign="center">
                    <StatusDot variant="warning" label="Needs your input" />
                    <Text type="supporting" weight="semibold">
                      Maestro needs your input
                    </Text>
                    <StackItem size="fill" />
                    <Badge label={pausedObjectives.length} />
                  </HStack>
                  {pausedObjectives.map((objective) => (
                    <Text key={objective.id} type="supporting" color="secondary">
                      {objective.note ?? objective.text}
                    </Text>
                  ))}
                </VStack>
              </Section>
            )}
            {!selected && snapshot?.operations.length ? (
              <Collapsible
                isOpen={receiptsOpen || hasUncertainDelivery}
                onOpenChange={setReceiptsOpen}
                trigger={
                  <HStack gap={2} vAlign="center">
                    <Text type="supporting" color="secondary">
                      Accepted work and action receipts
                    </Text>
                    <Badge label={snapshot.operations.length} />
                  </HStack>
                }
              >
                <List density="compact" hasDividers>
                  {snapshot.operations.slice(0, 6).map((operation) => {
                    const receipt = operation.receipt as { reservedSessionId?: string } | undefined;
                    const worker =
                      receipt?.reservedSessionId ??
                      (typeof operation.payload.sessionId === "string"
                        ? operation.payload.sessionId
                        : undefined);
                    return (
                      <ListItem
                        key={operation.id}
                        label={
                          <Text maxLines={2}>
                            {String(
                              operation.payload.title ?? `${operation.kind} · ${operation.id}`,
                            )}
                          </Text>
                        }
                        description={
                          <Text type="supporting" color="secondary" maxLines={2}>
                            {operation.state === "delivery_unknown"
                              ? "Delivery is uncertain. Inspect this work before retrying."
                              : `${operation.state} · ${worker ? `session:${worker}` : operation.id}`}
                          </Text>
                        }
                        endContent={
                          worker ? (
                            <HStack gap={1} wrap="wrap">
                              <Button
                                size="sm"
                                variant="ghost"
                                label="Open work"
                                onClick={() => openSessionInWorkspace(worker)}
                              />
                              <Button
                                size="sm"
                                variant="ghost"
                                label="Select work"
                                onClick={() =>
                                  setWorkReference({
                                    id: worker,
                                    title: String(operation.payload.title ?? worker),
                                  })
                                }
                              />
                            </HStack>
                          ) : undefined
                        }
                      />
                    );
                  })}
                </List>
              </Collapsible>
            ) : null}
            {sessionId && hasWorkerReports && (
              <HStack gap={2} vAlign="start">
                <StatusDot variant="neutral" label="Worker reports" />
                <Text type="supporting" color="secondary">
                  Worker completion reports require evidence before they count as verified
                  completion.
                </Text>
              </HStack>
            )}
          </CodingConversationColumn>
        </VStack>
      )}
      <StackItem size="fill">
        {sessionId && (
          <VStack height="100%" minHeight={0} gap={0}>
            <SessionRichView sel={sel} />
            <VStack gap={0} isScrollable style={{ maxHeight: "50%", flexShrink: 0 }}>
              <ComposerApprovalPanel sel={sel} />
            </VStack>
          </VStack>
        )}
      </StackItem>
      {sessionId === snapshot?.conversation?.sessionId && (
        <VStack data-root-composer padding={3}>
          {workReference && (
            <HStack gap={2}>
              <Text type="supporting">Selected work: {workReference.title}</Text>
              <Button
                size="sm"
                label="Clear work selection"
                onClick={() => setWorkReference(undefined)}
              />
            </HStack>
          )}
          <SessionCodingComposer key={sessionId} sel={sel} />
        </VStack>
      )}
    </VStack>
  );
}
