import { useEffect, useState } from "react";
import {
  applyWorkflowDraftMutations,
  type WorkflowAuthoredDraft,
  type WorkflowDraftMutation,
  type WorkflowHandlerLibraryVersion,
  type WorkflowAuthoringReadiness,
} from "@agent-canvas/shared";
import { List, ListItem } from "@astryxdesign/core/List";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Banner } from "@astryxdesign/core/Banner";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Selector } from "@astryxdesign/core/Selector";
import { workflowApi } from "../data/client-workflows";
import { WorkflowPrimitivesAuthoringPanel } from "./WorkflowPrimitivesAuthoringPanel";
import { WorkflowGraphEditor, type WorkflowGraphSelection } from "./WorkflowGraphEditor";
import { graphFromDraft } from "./WorkflowsView";

export function WorkflowReadinessPanel({
  readiness,
  issues = [],
  onCheckCommand,
}: {
  readiness?: WorkflowAuthoringReadiness;
  issues?: readonly import("@agent-canvas/shared").WorkflowValidationIssue[];
  onCheckCommand?: (operation: "run" | "retry" | "cancel", checkId?: string) => Promise<unknown>;
}) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState<string>();
  if (!readiness) return null;
  const manage = async (operation: "run" | "retry" | "cancel", checkId?: string) => {
    setError("");
    setPending(checkId ?? "all");
    try {
      await onCheckCommand?.(operation, checkId);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(undefined);
    }
  };
  return (
    <VStack gap={2}>
      <HStack gap={2} wrap="wrap">
        <Token
          label={`Definition ${readiness.definition}`}
          color={readiness.definition === "valid" ? "green" : "red"}
        />
        <Token
          label={`Isolated checks ${readiness.isolatedChecks.replaceAll("_", " ")}`}
          color={readiness.isolatedChecks === "passed" ? "green" : "orange"}
        />
      </HStack>
      {Boolean(readiness.preparation?.length) && (
        <List header="Setup" density="compact" hasDividers>
          {readiness.preparation!.map((check) => (
            <ListItem
              key={check.id}
              label={check.title}
              startContent={
                <StatusDot
                  variant={check.status === "ready" ? "success" : "warning"}
                  label={check.status === "ready" ? "Prepared" : "Needs setup"}
                />
              }
              description={<Text type="supporting">{check.message}</Text>}
            />
          ))}
        </List>
      )}
      <Text type="supporting">
        {readiness.readyToActivate
          ? "Ready to activate. Its first real run is what proves provider behavior."
          : "Resolve the definition, setup, or check blockers before activation. You can save this draft."}
      </Text>
      {error && <Banner status="error" title="Check action failed" description={error} />}
      {issues.some((issue) => issue.code === "connection_setup_required") && (
        <Button
          label="Set up connection"
          size="sm"
          variant="secondary"
          onClick={() => {
            // Open Settings → Connections over the workflow; drafts and state stay.
            const url = new URL(window.location.href);
            url.searchParams.set("settings", "connections");
            window.history.pushState(null, "", url);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }}
        />
      )}
      {onCheckCommand && (
        <Button
          label="Run isolated checks"
          size="sm"
          variant="secondary"
          isDisabled={Boolean(pending)}
          onClick={() => void manage("run")}
        />
      )}
      {readiness.checks.length > 0 && (
        <Collapsible
          trigger={<Text type="label">{readiness.checks.length} isolated check receipts</Text>}
          defaultIsOpen={readiness.checks.some(
            (check) => check.status === "failed" || check.status === "blocked",
          )}
        >
          {readiness.checks.map((check) => (
            <Collapsible
              key={check.id}
              trigger={
                <Text type="label">
                  {check.request.script.id.split(":").at(-1)?.replaceAll("-", " ")} · {check.status}
                </Text>
              }
              defaultIsOpen={false}
            >
              <Text
                type="code"
                display="block"
                style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
              >
                {JSON.stringify(
                  {
                    receipt: check.id,
                    script: check.request.script.id,
                    source: check.request.script.digest,
                    environment: check.request.environment,
                    harness: check.request.harness,
                    result: check.result,
                  },
                  null,
                  2,
                )}
              </Text>
              {onCheckCommand && (
                <Button
                  label={check.status === "running" ? "Cancel check" : "Retry check"}
                  size="sm"
                  variant="secondary"
                  isDisabled={pending === check.id}
                  onClick={() =>
                    void manage(check.status === "running" ? "cancel" : "retry", check.id)
                  }
                />
              )}
            </Collapsible>
          ))}
        </Collapsible>
      )}
    </VStack>
  );
}

/** The owning inspector supplies its width; handler steps use a 360px graph region. */
export function WorkflowHandlersPanel({
  draft,
  onMutate,
  onReload,
  onAuthorHandler,
  disabled = false,
}: {
  draft: WorkflowAuthoredDraft;
  onMutate: (mutations: WorkflowDraftMutation[]) => void;
  onReload?: () => Promise<void>;
  onAuthorHandler?: (
    handlerId: string,
    selection: WorkflowGraphSelection | undefined,
    objective: string,
  ) => void;
  disabled?: boolean;
}) {
  const [selectedId, setSelectedId] = useState("");
  const [selection, setSelection] = useState<WorkflowGraphSelection>();
  const [title, setTitle] = useState("");
  const [library, setLibrary] = useState<WorkflowHandlerLibraryVersion[]>([]);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [libraryDestination, setLibraryDestination] = useState("");
  const [objective, setObjective] = useState("");
  useEffect(() => {
    void workflowApi
      .handlerLibrary()
      .then((result) => setLibrary(result.handlers))
      .catch((reason) => setError(String(reason)));
  }, [draft.revision]);
  if (draft.executable.documentSchemaVersion !== 5) return null;
  const source = draft.executable;
  const selected = source.localHandlers?.find((handler) => handler.id === selectedId);
  const localDraft = selected
    ? {
        ...draft,
        executable: selected.document,
        layout: selected.layout ?? { steps: [], groups: [] },
      }
    : undefined;
  const graph = localDraft ? graphFromDraft(localDraft) : { nodes: [], edges: [] };
  const mutate = (mutations: WorkflowDraftMutation[]) => {
    if (!selected || !localDraft) return;
    try {
      const next = applyWorkflowDraftMutations(localDraft, mutations);
      if (next.executable.documentSchemaVersion !== 5) throw new Error("Handler schema changed.");
      onMutate([
        {
          type: "upsert_local_handler",
          handler: { ...selected, document: next.executable, layout: next.layout },
        },
      ]);
      setError("");
    } catch (reason) {
      setError(String(reason));
    }
  };
  const action = async (work: () => Promise<unknown>) => {
    setPending(true);
    setError("");
    try {
      await work();
      await onReload?.();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(false);
    }
  };
  const references = source.steps.flatMap((step) =>
    step.kind === "event_loop" ? step.handlers.map((handler) => ({ step, handler })) : [],
  );
  const latestLibrary = [
    ...new Map(
      [...library].sort((a, b) => a.version - b.version).map((item) => [item.id, item]),
    ).values(),
  ];
  const publicationTarget = latestLibrary.find((item) => item.id === libraryDestination);
  return (
    <VStack gap={3}>
      <Heading level={4}>Handlers</Heading>
      {error && <Banner status="error" title="Handler needs attention" description={error} />}
      <List header={<Text type="label">Local to this workflow</Text>} density="compact" hasDividers>
        {(source.localHandlers ?? []).map((handler) => (
          <ListItem
            key={handler.id}
            label={handler.title}
            description={`${handler.document.steps.length} steps`}
            isSelected={selectedId === handler.id}
            onClick={() => {
              setSelectedId(handler.id);
              setTitle(handler.title);
              setSelection(undefined);
            }}
          />
        ))}
      </List>
      {references
        .filter(({ handler }) => "kind" in handler.target && handler.target.kind === "library")
        .map(({ step, handler }) => {
          const target = handler.target;
          if (!("kind" in target) || target.kind !== "library") return null;
          const pinned = library.find(
            (item) =>
              item.id === target.id &&
              item.version === target.version &&
              item.digest === target.digest,
          );
          const latest = library
            .filter((item) => item.id === target.id)
            .sort((a, b) => b.version - a.version)[0];
          return (
            <VStack gap={1} key={`${step.id}:${handler.eventType}`}>
              <Text type="label">
                {pinned?.title ?? "Unavailable library handler"} · version {target.version}
              </Text>
              <Text type="supporting">
                {handler.eventType} · Explicitly pinned for this workflow
              </Text>
              <HStack gap={2} wrap="wrap">
                {onReload && (
                  <Button
                    label="Edit a local copy"
                    size="sm"
                    variant="secondary"
                    isDisabled={disabled || pending}
                    onClick={() =>
                      void action(() =>
                        workflowApi.copyHandler(draft.workflowId, {
                          stepId: step.id,
                          eventType: handler.eventType,
                          expectedRevision: draft.revision,
                          expectedLayoutRevision: draft.layoutRevision,
                          idempotencyKey: crypto.randomUUID(),
                        }),
                      )
                    }
                  />
                )}
                {latest && latest.version > target.version && (
                  <Button
                    label={`Adopt version ${latest.version}`}
                    size="sm"
                    variant="secondary"
                    isDisabled={disabled || pending}
                    onClick={() =>
                      onMutate([
                        {
                          type: "replace_step_v5",
                          stepId: step.id,
                          step: {
                            ...step,
                            handlers: step.handlers.map((item) =>
                              item.eventType === handler.eventType
                                ? {
                                    ...item,
                                    target: {
                                      ...target,
                                      version: latest.version,
                                      digest: latest.digest,
                                    },
                                  }
                                : item,
                            ),
                          },
                        },
                      ])
                    }
                  />
                )}
              </HStack>
            </VStack>
          );
        })}
      {selected && localDraft && (
        <>
          <Heading level={4}>{selected.title}</Heading>
          <VStack height="calc(var(--spacing-10) * 9)">
            <WorkflowGraphEditor
              key={selected.id}
              nodes={graph.nodes}
              edges={graph.edges}
              selection={selection}
              callbacks={{
                onSelect: setSelection,
                onAddNode: () =>
                  setError("Ask the authoring agent to add a typed step to this handler."),
                onMoveNode: (stepId, position) =>
                  mutate([{ type: "move_step", stepId, ...position }]),
                onRemoveNode: (stepId) => mutate([{ type: "remove_step", stepId }]),
                onConnect: (edge) =>
                  mutate([
                    {
                      type: "connect_dependency_v4",
                      stepId: edge.targetId,
                      dependency: { stepId: edge.sourceId, availability: { kind: "always" } },
                    },
                  ]),
                onDisconnect: (id) => {
                  const edge = graph.edges.find((item) => item.id === id);
                  if (edge)
                    mutate(
                      edge.kind === "binding"
                        ? [{ type: "disconnect_binding", bindingId: id.slice(8) }]
                        : [
                            {
                              type: "disconnect_dependency",
                              stepId: edge.targetId,
                              dependsOnStepId: edge.sourceId,
                            },
                          ],
                    );
                },
                onReconnect: () => setError("Reconnect typed handler ports through authoring."),
              }}
            />
          </VStack>
          <WorkflowPrimitivesAuthoringPanel
            key={`${selected.id}:${selection?.id ?? ""}`}
            draft={localDraft}
            selectedStepId={selection?.kind === "node" ? selection.id : undefined}
            disabled={disabled || pending}
            onMutate={mutate}
          />
          <Text type="supporting">
            Inputs: {selected.document.inputs.map((port) => port.id).join(", ")}. Outputs:{" "}
            {selected.document.outputs.map((port) => port.id).join(", ")}.
          </Text>
          {onAuthorHandler && (
            <>
              <TextInput
                label="Change this handler"
                value={objective}
                onChange={setObjective}
                placeholder="Describe the behavior you want"
              />
              <Button
                label={selection ? "Edit selected element with agent" : "Edit handler with agent"}
                variant="secondary"
                isDisabled={disabled || pending || !objective.trim()}
                onClick={() => onAuthorHandler(selected.id, selection, objective.trim())}
              />
            </>
          )}
          {onReload ? (
            <>
              <TextInput label="Library name" value={title} onChange={setTitle} />
              {latestLibrary.length > 0 && (
                <Selector
                  label="Publication destination"
                  value={libraryDestination}
                  onChange={setLibraryDestination}
                  options={[
                    { value: "", label: "Publish a new library handler" },
                    ...latestLibrary.map((item) => ({
                      value: item.id,
                      label: `Update ${item.title} (current version ${item.version})`,
                    })),
                  ]}
                />
              )}
              <Text type="supporting">
                Publishes an immutable reusable definition. Consumers choose their own connections
                and execution access. The parent remains a draft.
              </Text>
              <Button
                label={
                  publicationTarget
                    ? `Publish library version ${publicationTarget.version + 1}`
                    : "Publish to library"
                }
                variant="secondary"
                isDisabled={disabled || pending || !title.trim()}
                onClick={() =>
                  void action(() =>
                    workflowApi.publishHandler(draft.workflowId, {
                      handlerId: selected.id,
                      title: title.trim(),
                      ...(publicationTarget ? { libraryId: publicationTarget.id } : {}),
                      expectedLibraryVersion: publicationTarget?.version ?? 0,
                      expectedRevision: draft.revision,
                      expectedLayoutRevision: draft.layoutRevision,
                      idempotencyKey: crypto.randomUUID(),
                    }),
                  )
                }
              />
              {publicationTarget && (
                <Text type="supporting">
                  Other consumers keep their current versions until they explicitly adopt this
                  update.
                </Text>
              )}
            </>
          ) : (
            <Text type="supporting">Save this workflow to publish a handler to the library.</Text>
          )}
        </>
      )}
    </VStack>
  );
}
