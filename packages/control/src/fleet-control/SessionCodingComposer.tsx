import React from "react";
import type { ConversationState } from "@agent-canvas/shared";
import { conversationClient } from "../data/client-conversation";
import { ConversationOperations } from "./ConversationOperations";
import { StatusNotice } from "../status/StatusCenter";
import { VStack } from "@astryxdesign/core/Stack";
import { CodingComposer } from "./CodingComposer";
import { ProviderContinuationPanel } from "./ProviderContinuationPanel";
import { useSessionProfiles } from "./SessionProfileScope";
import { SessionProfileOperationNotice } from "./ProviderProfileHeader";
import { copyComposerAttachment } from "./composer-attachment-copy";
import { useSessionComposerPanelRequests } from "./session-composer-panels";
import type { SessionTimelineModel } from "../data/session-timeline-model";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function SessionCodingComposer({ sel }: { sel: any }) {
  const identityReady = typeof sel.id === "string" && sel.id.trim().length > 0;
  const [panel, setPanel] = React.useState<"feedback" | "limits" | "provider">();
  const profiles = useSessionProfiles(sel.id);
  const profileRevision = profiles?.revision ?? 0;
  const [loadedRevision, setLoadedRevision] = React.useState(-1);
  useSessionComposerPanelRequests(sel.id ?? "", (next) => {
    if (next === "provider" && profiles) profiles.setOpen(true);
    else setPanel(next);
  });
  const [state, setState] = React.useState<ConversationState>();
  const [availableSession, setAvailableSession] = React.useState<string>();
  const available =
    identityReady && availableSession === sel.id && loadedRevision === profileRevision;
  const timelineEntries = (sel.timeline as SessionTimelineModel | undefined)?.entries;
  const promptHistory = React.useMemo(
    () =>
      timelineEntries
        ?.flatMap((entry) =>
          entry.kind === "message" && entry.role === "user" && !entry.parentThreadId
            ? [entry.input?.text ?? entry.text]
            : [],
        )
        .filter((text) => text.length > 0)
        .reverse(),
    [timelineEntries],
  );
  const refresh = React.useCallback(async () => {
    if (!identityReady) return;
    const result = await conversationClient.state(sel.id);
    if (result.protocolVersion === 1) {
      setState(result);
      setAvailableSession(sel.id);
      setLoadedRevision(profileRevision);
    }
  }, [sel.id, identityReady, profileRevision]);
  React.useEffect(() => {
    let disposed = false;
    setPanel(undefined);
    if (!identityReady) return;
    const load = async () => {
      try {
        const result = await conversationClient.state(sel.id);
        if (!disposed && result.protocolVersion === 1) {
          setState(result);
          setAvailableSession(sel.id);
          setLoadedRevision(profileRevision);
        }
      } catch {
        /* Older/remote daemons keep their supported text transport. */
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [sel.id, identityReady, profileRevision]);
  const searchContexts = React.useCallback(
    async (trigger: "@" | "#", query: string) =>
      (
        await (trigger === "@"
          ? conversationClient.paths(sel.id, query)
          : conversationClient.pullRequests(sel.id, query))
      ).contexts,
    [sel.id],
  );
  const blockedOperation = available
    ? state?.operations?.find((operation) => operation.state !== "confirmed")
    : undefined;
  const recovery = available ? state?.recovery : undefined;
  const activeTurnId =
    sel.timeline?.activeTurnId ??
    (available && state?.activeTurnId !== sel.timeline?.finishedTurnId
      ? state?.activeTurnId
      : undefined);
  // Remote selection may not have hydrated yet. Retain the saved session draft
  // rather than mounting a composer (or polling) under an empty identity.
  if (!identityReady) return null;
  return (
    <CodingComposer
      key={sel.id}
      showModel={sel.role !== "maestro"}
      isDisabled={
        !!blockedOperation ||
        !!recovery ||
        !!profiles?.operation ||
        (profileRevision > 0 && loadedRevision !== profileRevision)
      }
      promptHistory={promptHistory}
      interactionsPending={Boolean(
        (available && state?.interactionsPending) ||
        sel.timeline?.pendingApprovals?.length ||
        sel.timeline?.pendingUserInputs?.length,
      )}
      extraDrawer={
        <VStack gap={1}>
          <SessionProfileOperationNotice sessionId={sel.id} />
          {recovery && (
            <StatusNotice
              source={`Session · ${sel.name ?? sel.id}`}
              status="warning"
              title={
                recovery.state === "checking"
                  ? "Checking interrupted connection"
                  : "Native turn status is unconfirmed"
              }
              description={`${recovery.message} Your draft and queued messages are preserved. Sending waits for confirmed provider state.`}
            />
          )}
          {blockedOperation && (
            <StatusNotice
              source={`Session · ${sel.name ?? sel.id}`}
              status="warning"
              title={
                blockedOperation.state === "delivery_unknown"
                  ? "Rewind outcome is being checked"
                  : "Rewinding conversation"
              }
              description={
                blockedOperation.error ??
                "Your draft is preserved. Sending will be available once the provider confirms the conversation state."
              }
            />
          )}
          {panel === "provider" && !profiles ? (
            <ProviderContinuationPanel
              sessionId={sel.id}
              adapterSessionId={sel.adapterSessionId}
              onClose={() => setPanel(undefined)}
              onChanged={refresh}
            />
          ) : panel && panel !== "provider" ? (
            <ConversationOperations
              key={panel}
              sessionId={sel.id}
              panel={panel}
              onClose={() => setPanel(undefined)}
            />
          ) : undefined}
        </VStack>
      }
      onFeedback={
        available && state?.catalog.capabilities?.feedback ? () => setPanel("feedback") : undefined
      }
      onLimits={
        available && (state?.catalog.metadata?.rateLimits || state?.catalog.metadata?.account)
          ? () => setPanel("limits")
          : undefined
      }
      draftKey={`session:${sel.id}`}
      catalog={available ? state?.catalog : undefined}
      loadContextPreview={
        available
          ? (context, signal) =>
              conversationClient.contextPreview(
                sel.id,
                context.kind as "file" | "skill",
                context.path ?? "",
                signal,
              )
          : undefined
      }
      modelProvider={{
        id: JSON.stringify([
          sel.hostId,
          profiles?.state?.activeProviderInstanceId ?? sel.providerProfile?.id ?? sel.id,
        ]),
        label:
          profiles?.state?.targets.find((target) => target.active)?.label ??
          sel.providerProfile?.label ??
          sel.providerLabel ??
          "Current provider",
        kind: sel.providerKind,
      }}
      placeholder={sel.inputHint}
      active={available && (sel.timeline?.activeTurn || !!activeTurnId)}
      onStop={
        available
          ? recovery
            ? async () => {
                // A recovered turn may no longer have a live native interrupt
                // target. Explicit session stop settles its durable queue.
                await sel.onStop();
                await refresh();
              }
            : activeTurnId
              ? async () => {
                  await conversationClient.interrupt(sel.id, activeTurnId);
                  await refresh();
                }
              : undefined
          : sel.onStop
      }
      onSubmit={async (input, delivery, id) => {
        if (available) {
          await conversationClient.submit(
            sel.id,
            sel.prepareTurnInput?.(input) ?? input,
            delivery,
            id,
          );
          sel.onSubmitted?.();
          await refresh().catch(() => undefined);
        } else {
          if (
            input.attachments?.length ||
            input.contexts?.length ||
            input.model ||
            input.mode ||
            input.reasoningEffort ||
            input.serviceTier ||
            input.config
          )
            throw new Error(
              "This daemon does not support structured conversation input. Your draft is preserved.",
            );
          await sel.sendFollowUp(input.text);
        }
      }}
      searchContexts={available ? searchContexts : undefined}
      upload={
        available
          ? async (file) => (await conversationClient.upload(sel.id, file)).attachment
          : undefined
      }
      copyAttachment={
        available
          ? (attachment) =>
              copyComposerAttachment(
                attachment,
                async (file) => (await conversationClient.upload(sel.id, file)).attachment,
              )
          : undefined
      }
      onCompact={
        available
          ? async () => {
              await conversationClient.compact(sel.id);
              await refresh().catch(() => undefined);
            }
          : undefined
      }
      submissions={available ? state?.submissions : undefined}
      onSendNow={
        available
          ? async (id) => {
              await conversationClient.send(sel.id, id);
              await refresh().catch(() => undefined);
            }
          : undefined
      }
      onRestore={
        available
          ? async (id) => {
              const result = await conversationClient.cancel(sel.id, id);
              await refresh().catch(() => undefined);
              return result.submission;
            }
          : undefined
      }
    />
  );
}
