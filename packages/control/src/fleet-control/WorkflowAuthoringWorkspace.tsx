import { useEffect, useMemo, useRef, useState } from "react";
import { CodingComposer } from "./CodingComposer";
import type {
  ProviderInstanceRecord,
  SessionLaunchOperation,
  SessionRecord,
  WorkflowAuthoringProposal,
  WorkflowAuthoredDraft,
  WorkflowDraftMutation,
  WorkflowExecutionProfile,
  StartSelectedWorkflowAuthoringRequest,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Layout, LayoutContent, LayoutHeader, LayoutPanel } from "@astryxdesign/core/Layout";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { workflowApi } from "../data/client-workflows";
import { conversationClient } from "../data/client-conversation";
import { SESSION_ROUTES } from "@agent-canvas/shared/api-routes";
import { routeRequest } from "../data/client-request";
import { jsonRequestStatus } from "../data/client-request";
import { CONVERSATION_REFRESH_EVENT } from "./composer-context-bridge";
import { useConversationHistory } from "./use-conversation-history";
import { SessionRichView } from "./SessionRichView";
import { ComposerApprovalPanel } from "./ComposerApprovalPanel";
import { respondToApproval } from "./session-controller-methods";
import { deriveSessionTimeline } from "../data/session-timeline-model";
import type { FleetStore } from "../data/store";
import { WorkflowHandlersPanel, WorkflowReadinessPanel } from "./WorkflowHandlersPanel";
import {
  WorkflowGraphEditor,
  type WorkflowGraphCallbacks,
  type WorkflowGraphSelection,
} from "./WorkflowGraphEditor";
import { defaultAgentStep, defaultDecisionStep, graphFromDraft } from "./WorkflowsView";

const EMPTY_TIMELINE = {
  entries: [],
  pendingApprovals: [],
  pendingUserInputs: [],
  activeTurn: false,
};

export function WorkflowAuthoringWorkspace({
  approvalStore,
  proposalId,
  initialGoal,
  selectedContext,
  draft,
  selectedProvider,
  providerInstances,
  profile,
  sessions,
  onProposal,
  onClose,
  onSaved,
}: {
  approvalStore?: FleetStore;
  proposalId?: string;
  initialGoal: string;
  selectedContext?: Pick<StartSelectedWorkflowAuthoringRequest, "selection" | "handlerId">;
  draft?: WorkflowAuthoredDraft;
  selectedProvider?: ProviderInstanceRecord;
  providerInstances: readonly ProviderInstanceRecord[];
  profile?: Pick<WorkflowExecutionProfile, "id" | "version">;
  sessions: readonly SessionRecord[];
  onProposal: (id: string) => void;
  onClose: () => void;
  onSaved: (workflowId: string) => void;
}) {
  const [proposal, setProposal] = useState<WorkflowAuthoringProposal>();
  const [goal, setGoal] = useState(initialGoal);
  const [providerId, setProviderId] = useState(selectedProvider?.id ?? "");
  const [providerAdvanced, setProviderAdvanced] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [launchError, setLaunchError] = useState("");
  const [launchOperation, setLaunchOperation] = useState<SessionLaunchOperation>();
  const [sessionActionResult, setSessionActionResult] = useState<SessionRecord>();
  const latest = useRef<WorkflowAuthoringProposal | undefined>(undefined);
  const pending = useRef(Promise.resolve());
  const [selection, setSelection] = useState<WorkflowGraphSelection>();
  const [narrowPanel, setNarrowPanel] = useState<"chat" | "graph">("chat");
  const narrow = useMediaQuery("(max-width: 900px)");
  const activeProvider = providerInstances.find((item) => item.id === providerId && item.enabled);
  const fleetSession = sessions.find((item) => item.id === proposal?.sessionId);
  const session =
    sessionActionResult &&
    sessionActionResult.id === proposal?.sessionId &&
    (!fleetSession || sessionActionResult.updatedAt > fleetSession.updatedAt)
      ? sessionActionResult
      : fleetSession;
  // A proposal reserves its session ID before launch. Only read session state
  // once the fleet or the matching launch receipt confirms the session exists.
  const activeSessionId =
    session?.id ??
    (launchOperation?.id === proposal?.launchOperationId &&
    launchOperation?.phase === "ready" &&
    launchOperation.sessionId === proposal?.sessionId
      ? launchOperation.sessionId
      : undefined);
  latest.current = proposal;
  const history = useConversationHistory(
    activeSessionId ?? "",
    [],
    0,
    EMPTY_TIMELINE,
    session?.status,
  );
  const authoringSessionId = useRef(proposal?.sessionId ?? "");
  authoringSessionId.current = proposal?.sessionId ?? "";
  const [, refreshApprovalView] = useState(0);
  useEffect(() => {
    const unsubscribe = approvalStore?.subscribe(() => refreshApprovalView((value) => value + 1));
    return () => {
      unsubscribe?.();
    };
  }, [approvalStore]);
  const approvalTimeline = deriveSessionTimeline(
    approvalStore?.snapshot.runtimeEvents[proposal?.sessionId ?? ""] ?? [],
    undefined,
    approvalStore?.snapshot.approvalLifecycles?.[proposal?.sessionId ?? ""] ?? [],
  );
  const pendingQuestion = history.model.pendingUserInputs.length > 0;
  const stopped = Boolean(
    session &&
    (["stopped", "failed", "archived"].includes(session.status) ||
      session.runtimeAttachment?.state === "detached"),
  );
  const sendingBlocked = Boolean(
    stopped ||
    history.recovery ||
    history.operations?.some((item) => item.state !== "confirmed") ||
    history.submissions.some((item) => item.state === "delivery_unknown"),
  );

  useEffect(() => {
    if (!proposalId) return;
    let disposed = false;
    const refresh = () =>
      void workflowApi
        .authoringProposal(proposalId)
        .then((result) => {
          if (!disposed)
            setProposal((current) =>
              !current || result.proposal.revision >= current.revision ? result.proposal : current,
            );
        })
        .catch((reason) => {
          if (!disposed) setError(String(reason));
        });
    refresh();
    const timer = setInterval(refresh, 2500);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [proposalId]);

  useEffect(() => {
    if (!activeSessionId) return;
    let disposed = false;
    let refreshing = false;
    const refreshApprovals = (background = false) => {
      if (!approvalStore || refreshing) return;
      refreshing = true;
      void approvalStore
        .seedRuntimeEvents(activeSessionId, { background })
        .catch((reason) => {
          if (!disposed) setError(String(reason));
        })
        .finally(() => {
          refreshing = false;
        });
    };
    refreshApprovals();
    const timer = setInterval(() => {
      refreshApprovals(true);
      window.dispatchEvent(
        new CustomEvent(CONVERSATION_REFRESH_EVENT, {
          detail: { sessionId: activeSessionId },
        }),
      );
    }, 3000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [activeSessionId, approvalStore]);

  useEffect(() => {
    if (!proposal?.launchOperationId) return;
    let disposed = false;
    const poll = () =>
      void routeRequest(SESSION_ROUTES.getSessionLaunch, {
        params: { operationId: proposal.launchOperationId! },
      })
        .then((result) => {
          if (!disposed) {
            setLaunchOperation(result.operation);
            setLaunchError(
              result.operation.phase === "failed"
                ? (result.operation.error ?? result.operation.message)
                : "",
            );
          }
        })
        .catch((reason) => {
          if (!disposed) setLaunchError(String(reason));
        });
    poll();
    const timer = setInterval(poll, 2000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [proposal?.launchOperationId]);

  const graph = useMemo(
    () =>
      proposal?.executable && proposal.layout
        ? graphFromDraft(
            { executable: proposal.executable, layout: proposal.layout },
            proposal.readiness?.preparation,
          )
        : { nodes: [], edges: [] },
    [proposal],
  );
  const mutate = (mutations: WorkflowDraftMutation[]) => {
    pending.current = pending.current.then(async () => {
      const current = latest.current;
      if (!current) return;
      try {
        const result = await workflowApi.updateAuthoringProposal(current.id, {
          expectedRevision: current.revision,
          mutations,
        });
        latest.current = result.proposal;
        setProposal(result.proposal);
        setError("");
      } catch (reason) {
        const fresh = await workflowApi.authoringProposal(current.id).catch(() => undefined);
        if (fresh) {
          latest.current = fresh.proposal;
          setProposal(fresh.proposal);
        }
        setError(`Graph changed or the edit is invalid: ${String(reason)}`);
      }
    });
  };
  const callbacks: WorkflowGraphCallbacks = {
    onAddNode: (node) => {
      const id = `step-${crypto.randomUUID()}`;
      if (proposal?.executable?.documentSchemaVersion === 4) {
        setError("Ask the agent to add schema-v4 control steps.");
        return;
      }
      const step =
        node.kind === "decision"
          ? defaultDecisionStep(id, node.title)
          : profile
            ? defaultAgentStep(id, profile, node.title)
            : undefined;
      if (!step) {
        setError("Choose an execution profile before adding an agent step.");
        return;
      }
      void mutate([
        { type: "add_step", step },
        { type: "move_step", stepId: id, x: node.position.x, y: node.position.y },
      ]);
    },
    onRemoveNode: (stepId) => void mutate([{ type: "remove_step", stepId }]),
    onConnect: ({ sourceId, targetId }) =>
      void mutate([{ type: "connect_dependency", stepId: targetId, dependsOnStepId: sourceId }]),
    onDisconnect: (edgeId) => {
      if (edgeId.startsWith("binding:"))
        void mutate([{ type: "disconnect_binding", bindingId: edgeId.slice(8) }]);
      else {
        const edge = graph.edges.find((item) => item.id === edgeId);
        if (edge)
          void mutate([
            {
              type: "disconnect_dependency",
              stepId: edge.targetId,
              dependsOnStepId: edge.sourceId,
            },
          ]);
      }
    },
    onReconnect: (edgeId, endpoints) => {
      const edge = graph.edges.find((item) => item.id === edgeId);
      if (edgeId.startsWith("binding:") || !edge) {
        setError("Edit typed bindings with the agent.");
        return;
      }
      void mutate([
        { type: "disconnect_dependency", stepId: edge.targetId, dependsOnStepId: edge.sourceId },
        {
          type: "connect_dependency",
          stepId: endpoints.targetId,
          dependsOnStepId: endpoints.sourceId,
        },
      ]);
    },
    onMoveNode: (stepId, position) =>
      void mutate([{ type: "move_step", stepId, x: position.x, y: position.y }]),
    onSelect: setSelection,
  };

  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || proposalId || !selectedContext || !initialGoal.trim()) return;
    if (!activeProvider) return;
    autoStarted.current = true;
    void start(initialGoal);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProvider, proposalId, selectedContext, initialGoal]);
  const start = async (objective = goal) => {
    const text = objective.trim();
    if (!activeProvider || !text) return;
    setBusy(true);
    setError("");
    let createdProposalId: string | undefined;
    try {
      if (draft && selectedContext) {
        const launched = await workflowApi.startSelectedStandaloneAuthoring(draft.workflowId, {
          ...selectedContext,
          objective: text,
          expectedRevision: draft.revision,
          idempotencyKey: crypto.randomUUID(),
          hostId: activeProvider.hostId,
          runtimeAdapter: activeProvider.kind,
          providerInstanceId: activeProvider.id,
        });
        if (!launched.proposalId)
          throw new Error("The selected editing proposal was not returned. Reload the workflow.");
        createdProposalId = launched.proposalId;
        onProposal(launched.proposalId);
        setProposal((await workflowApi.authoringProposal(launched.proposalId)).proposal);
        return;
      }
      const created = await workflowApi.createAuthoringProposal({
        goal: text,
        hostId: activeProvider.hostId,
        runtimeAdapter: activeProvider.kind,
        providerInstanceId: activeProvider.id,
        ...(draft
          ? {
              workflowId: draft.workflowId,
              expectedRevision: draft.revision,
              expectedLayoutRevision: draft.layoutRevision,
            }
          : {}),
      });
      createdProposalId = created.proposal.id;
      setProposal(created.proposal);
      onProposal(created.proposal.id);
      await workflowApi.launchAuthoringProposal(created.proposal.id, crypto.randomUUID());
      const refreshed = await workflowApi.authoringProposal(created.proposal.id);
      setProposal(refreshed.proposal);
    } catch (reason) {
      if (createdProposalId) setLaunchError(String(reason));
      else setError(String(reason));
    } finally {
      setBusy(false);
    }
  };
  const retry = async () => {
    if (!proposal) return;
    setBusy(true);
    setError("");
    setLaunchError("");
    try {
      await workflowApi.launchAuthoringProposal(proposal.id, crypto.randomUUID());
      setProposal((await workflowApi.authoringProposal(proposal.id)).proposal);
    } catch (reason) {
      setLaunchError(String(reason));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!proposal) return;
    setBusy(true);
    setError("");
    try {
      await pending.current;
      const current = latest.current ?? proposal;
      const result = await workflowApi.saveAuthoringProposal(current.id, current.revision);
      setProposal(result.proposal);
      if (result.proposal.savedWorkflowId) onSaved(result.proposal.savedWorkflowId);
    } catch (reason) {
      setError(String(reason));
      setConflicted(jsonRequestStatus(reason) === 409);
    } finally {
      setBusy(false);
    }
  };
  const rebase = async () => {
    if (!proposal) return;
    setBusy(true);
    setError("");
    try {
      const result = await workflowApi.rebaseAuthoringProposal(proposal.id, proposal.revision);
      setProposal(result.proposal);
      setConflicted(false);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };
  // After an interrupted connection the only way back was Stop, then Resume,
  // then restoring the message by hand; Reconnect does the first two, and the
  // composer keeps unsent messages restorable.
  const reconnect = async () => {
    if (!activeSessionId || busy) return;
    await changeSessionState("stop");
    await changeSessionState("resume");
  };
  const changeSessionState = async (action: "stop" | "resume") => {
    if (!activeSessionId || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await routeRequest(
        action === "stop" ? SESSION_ROUTES.stopSession : SESSION_ROUTES.resumeSession,
        { params: { sessionId: activeSessionId } },
      );
      setSessionActionResult(result.session);
      window.dispatchEvent(
        new CustomEvent(CONVERSATION_REFRESH_EVENT, { detail: { sessionId: activeSessionId } }),
      );
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider padding={4}>
          <HStack gap={3} vAlign="center" wrap="wrap">
            <Button label="Back to workflows" variant="ghost" onClick={onClose} />
            <Heading level={2}>{proposal?.executable?.title ?? "Author a workflow"}</Heading>
            <StackItem size="fill" />
            {narrow && proposal && (
              <HStack gap={1}>
                <Button
                  label="Conversation"
                  variant={narrowPanel === "chat" ? "primary" : "ghost"}
                  onClick={() => setNarrowPanel("chat")}
                />
                <Button
                  label="Graph"
                  variant={narrowPanel === "graph" ? "primary" : "ghost"}
                  onClick={() => setNarrowPanel("graph")}
                />
              </HStack>
            )}
            {proposal && (
              <Button
                label="Save workflow"
                isDisabled={
                  busy ||
                  !proposal.executable ||
                  proposal.issues.some(
                    (issue) =>
                      issue.severity === "error" &&
                      !issue.stage &&
                      ![
                        "workflow_version_unresolved",
                        "handler_source_unresolved",
                        "handler_source_uncompiled",
                      ].includes(issue.code) &&
                      ![
                        "workflow_schema_v4_runtime_unavailable",
                        "workflow_schema_v5_runtime_unavailable",
                      ].includes(issue.code),
                  ) ||
                  !!proposal.savedWorkflowId
                }
                onClick={() => void save()}
              />
            )}
          </HStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={0} isScrollable={false}>
          {!proposal ? (
            <LayoutPanel width={640} padding={4} label="Describe workflow goal">
              <VStack gap={3}>
                <Heading level={3}>What should this workflow accomplish?</Heading>
                <Text type="supporting" color="secondary">
                  Describe what you want to happen. The agent will ask about any missing decisions
                  and put together a workflow for you to review.
                </Text>
                <HStack gap={2} vAlign="center">
                  <Text type="supporting" color="secondary">
                    Drafted by {activeProvider?.label ?? "no provider yet"}
                  </Text>
                  <Button
                    label="Change for this draft"
                    size="sm"
                    variant="ghost"
                    onClick={() => setProviderAdvanced(!providerAdvanced)}
                  />
                </HStack>
                {providerAdvanced && (
                  <Selector
                    label="Authoring provider"
                    value={providerId}
                    options={providerInstances
                      .filter((item) => item.enabled)
                      .map((item) => ({ value: item.id, label: item.label }))}
                    onChange={setProviderId}
                    width="100%"
                  />
                )}
                <CodingComposer
                  draftKey="workflow-authoring:goal"
                  inputLabel="Goal"
                  placeholder="Describe the result you want…"
                  externalText={initialGoal || undefined}
                  showModel={false}
                  maxLength={10_000}
                  isDisabled={busy || !activeProvider}
                  sendLabel="Start authoring"
                  hint="The agent asks about anything missing, then drafts a workflow for you to review."
                  onDraftChange={(value) => setGoal(value.text)}
                  onSubmit={async (input) => {
                    setGoal(input.text);
                    await start(input.text);
                  }}
                />
                {error && (
                  <Banner status="error" title="Could not start authoring" description={error} />
                )}
              </VStack>
            </LayoutPanel>
          ) : (
            <VStack height="100%" gap={0}>
              {error && (
                <Banner status="error" title="Proposal needs attention" description={error} />
              )}
              {(launchError || session?.status === "failed") && (
                <Banner
                  status="error"
                  title="Agent launch needs attention"
                  description={launchError || "The agent session failed. Your proposal is saved."}
                  endContent={
                    <Button label="Retry launch" size="sm" onClick={() => void retry()} />
                  }
                />
              )}
              {conflicted && proposal.workflowId && (
                <Button
                  label="Update proposal from latest draft"
                  variant="secondary"
                  isDisabled={busy}
                  onClick={() => void rebase()}
                />
              )}
              {!activeSessionId && !launchError && (
                <Text type="supporting" color="secondary">
                  Preparing agent session… Your proposal is saved and can be reopened.
                </Text>
              )}
              <HStack height="100%" gap={0} vAlign="stretch">
                {(!narrow || narrowPanel === "chat") && (
                  <LayoutPanel
                    width={narrow ? undefined : 440}
                    hasDivider
                    isScrollable={false}
                    padding={3}
                    label="Agent conversation"
                  >
                    <VStack height="100%" gap={2}>
                      <Text type="supporting" color="secondary">
                        {history.recovery
                          ? "Authoring paused"
                          : stopped
                            ? "Stopped"
                            : pendingQuestion || approvalTimeline.pendingApprovals.length
                              ? "Awaiting your response"
                              : history.loading && history.model.entries.length === 0
                                ? "Loading conversation"
                                : history.model.activeTurn &&
                                    !["finished", "stopped", "failed", "archived"].includes(
                                      session?.status ?? "",
                                    )
                                  ? "Working"
                                  : activeSessionId
                                    ? "Ready"
                                    : "Starting"}
                      </Text>
                      {history.recovery && (
                        <Banner
                          status="warning"
                          title="Authoring connection was interrupted"
                          description="The agent's last turn could not be confirmed. Nothing queued has been sent."
                          endContent={
                            <Button
                              label="Reconnect"
                              size="sm"
                              variant="secondary"
                              isLoading={busy}
                              onClick={() => void reconnect()}
                            />
                          }
                        />
                      )}
                      {!stopped &&
                        (history.recovery ||
                          history.model.activeTurn ||
                          pendingQuestion ||
                          approvalTimeline.pendingApprovals.length > 0) && (
                          <Button
                            label="Stop authoring"
                            size="sm"
                            variant="secondary"
                            isDisabled={busy}
                            onClick={() => void changeSessionState("stop")}
                          />
                        )}
                      {stopped && session?.runtimeAttachment?.recoverable && (
                        <Button
                          label="Resume authoring"
                          size="sm"
                          variant="secondary"
                          isDisabled={busy}
                          onClick={() => void changeSessionState("resume")}
                        />
                      )}
                      <StackItem size="fill">
                        <VStack height="100%" gap={0}>
                          <SessionRichView
                            sel={{
                              id: proposal.sessionId,
                              providerKind: proposal.runtimeAdapter,
                              timeline: history.model,
                              conversationHistory: history,
                            }}
                          />
                        </VStack>
                      </StackItem>
                      <ComposerApprovalPanel
                        sel={{
                          id: proposal.sessionId,
                          capabilities: { structuredApprovals: Boolean(activeSessionId) },
                          timeline: {
                            ...history.model,
                            pendingApprovals: approvalTimeline.pendingApprovals,
                            approvalHistory: approvalTimeline.approvalHistory,
                            unverifiedApprovals: approvalTimeline.unverifiedApprovals,
                          },
                          approvalRecovery:
                            approvalStore?.approvalRecovery[proposal.sessionId ?? ""],
                          refreshApprovals: () =>
                            proposal.sessionId &&
                            approvalStore?.seedRuntimeEvents(proposal.sessionId),
                          respondToApproval: (
                            requestId: string,
                            decision: "allow" | "deny",
                            note: string | undefined,
                            identity: Parameters<typeof respondToApproval>[5],
                          ) => {
                            if (!approvalStore || !proposal.sessionId)
                              throw new Error(
                                "Approval state is unavailable. Reopen the authoring pane.",
                              );
                            return respondToApproval(
                              {
                                store: approvalStore,
                                state: {
                                  get selectedId() {
                                    return authoringSessionId.current;
                                  },
                                },
                              },
                              proposal.sessionId,
                              requestId,
                              decision,
                              note,
                              identity,
                            );
                          },
                          respondToUserInput: async (requestId: string, text: string) => {
                            if (!proposal.sessionId) return;
                            await routeRequest(SESSION_ROUTES.respondToUserInput, {
                              params: { sessionId: proposal.sessionId },
                              body: { requestId, text },
                            });
                            window.dispatchEvent(
                              new CustomEvent(CONVERSATION_REFRESH_EVENT, {
                                detail: { sessionId: proposal.sessionId },
                              }),
                            );
                          },
                        }}
                      />
                      {activeSessionId && (
                        <CodingComposer
                          key={activeSessionId}
                          draftKey={`workflow-authoring:${activeSessionId}`}
                          inputLabel="Message to agent"
                          placeholder={
                            pendingQuestion
                              ? "Answer the questions above to continue…"
                              : "Answer a question or request a change…"
                          }
                          showModel={false}
                          isDisabled={busy || sendingBlocked || pendingQuestion}
                          hint={
                            history.recovery
                              ? "Reconnect to send. Your unsent messages are kept."
                              : stopped
                                ? "Authoring is stopped. Resume it to send."
                                : undefined
                          }
                          submissions={history.submissions}
                          onRestore={async (id) => {
                            const item = history.submissions.find((entry) => entry.id === id)!;
                            // A queued message has to be withdrawn first; a failed or
                            // cancelled one is simply put back into the draft.
                            return item.state === "queued"
                              ? (await conversationClient.cancel(activeSessionId, id)).submission
                              : item;
                          }}
                          onSubmit={async (input, _delivery, id) => {
                            await conversationClient.submit(activeSessionId, input, "queue", id);
                            window.dispatchEvent(
                              new CustomEvent(CONVERSATION_REFRESH_EVENT, {
                                detail: { sessionId: activeSessionId },
                              }),
                            );
                          }}
                        />
                      )}
                    </VStack>
                  </LayoutPanel>
                )}
                {(!narrow || narrowPanel === "graph") && (
                  <StackItem size="fill" isScrollable>
                    <VStack gap={3} padding={3}>
                      <WorkflowReadinessPanel
                        readiness={proposal.readiness}
                        issues={proposal.issues}
                        onCheckCommand={async (operation, checkId) => {
                          await workflowApi.proposalScriptChecks(
                            proposal.id,
                            operation === "run"
                              ? { operation, expectedRevision: proposal.revision }
                              : {
                                  operation,
                                  checkId: checkId!,
                                  expectedRevision: proposal.revision,
                                },
                          );
                          setProposal((await workflowApi.authoringProposal(proposal.id)).proposal);
                        }}
                      />
                      <VStack height="calc(var(--spacing-10) * 9)" gap={0}>
                        {proposal.executable ? (
                          <WorkflowGraphEditor
                            nodes={graph.nodes}
                            edges={graph.edges}
                            selection={selection}
                            callbacks={callbacks}
                          />
                        ) : (
                          <EmptyState
                            title="Waiting for a proposal"
                            description="Discuss the plan in the conversation. Your workflow will appear here once the key decisions are clear."
                          />
                        )}
                      </VStack>
                      {proposal.issues.length > 0 && (
                        <LayoutPanel hasDivider isScrollable padding={2} label="Graph validation">
                          <VStack gap={1}>
                            {proposal.issues.map((issue, index) => (
                              <Text
                                key={`${issue.code}:${index}`}
                                type="supporting"
                                color="secondary"
                              >
                                {issue.severity === "error" &&
                                ![
                                  "workflow_schema_v4_runtime_unavailable",
                                  "workflow_schema_v5_runtime_unavailable",
                                ].includes(issue.code)
                                  ? "Error: "
                                  : ""}
                                {issue.message}
                              </Text>
                            ))}
                          </VStack>
                        </LayoutPanel>
                      )}
                      {proposal.executable?.documentSchemaVersion === 5 && (
                        <LayoutPanel hasDivider isScrollable padding={3} label="Proposal handlers">
                          <WorkflowHandlersPanel
                            draft={{
                              workflowId: proposal.workflowId ?? `authored-${proposal.id}`,
                              executable: proposal.executable,
                              layout: proposal.layout ?? { steps: [], groups: [] },
                              revision: proposal.revision,
                              layoutRevision: proposal.revision,
                              createdAt: proposal.createdAt,
                              updatedAt: proposal.updatedAt,
                            }}
                            disabled={busy}
                            onMutate={mutate}
                          />
                        </LayoutPanel>
                      )}
                    </VStack>
                  </StackItem>
                )}
              </HStack>
            </VStack>
          )}
        </LayoutContent>
      }
    />
  );
}
