import { useEffect, useMemo, useState } from "react";
import type {
  WorkflowAuthoringStep,
  WorkflowDraft,
  WorkflowDraftMutation,
  WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import {
  workflowBrowserTargetsApi,
  type WorkflowBrowserTargetCatalogEntryV1,
} from "../data/client-workflow-browser-targets";
import {
  browserCaptureAuthoringMutations,
  browserCaptureWorkflowInputs,
  isBrowserCaptureStep,
} from "./workflow-browser-capture-authoring-model";

export type WorkflowBrowserCaptureAuthoringPanelProps = {
  draft: WorkflowDraft;
  selectedStep?: WorkflowAuthoringStep;
  disabled?: boolean;
  onMutate: (mutations: readonly WorkflowDraftMutation[], stepId: string, isNew: boolean) => void;
};

export type WorkflowBrowserCaptureSelection = {
  scope: string;
  targetId: string;
  workflowInputId: string;
};

export type ScopedBrowserTargetCatalog = {
  scope: string;
  targets: readonly WorkflowBrowserTargetCatalogEntryV1[];
  loadIssue: string;
};

const EMPTY_TARGETS: readonly WorkflowBrowserTargetCatalogEntryV1[] = [];

export function workflowBrowserCaptureAuthoringScope(
  workflowId: string,
  step: WorkflowAuthoringStep | undefined,
) {
  return JSON.stringify([workflowId, isBrowserCaptureStep(step) ? step.id : null]);
}

export function currentWorkflowBrowserCaptureSelection(
  scope: string,
  selection: WorkflowBrowserCaptureSelection,
) {
  return selection.scope === scope ? selection : undefined;
}

export function currentWorkflowBrowserTargetCatalog(
  scope: string,
  catalog: ScopedBrowserTargetCatalog,
) {
  return catalog.scope === scope ? catalog : undefined;
}

export function workflowBrowserCaptureBoundInputId(
  executable: WorkflowExecutableDocument,
  stepId: string | undefined,
) {
  if (!stepId) return "";
  const binding = executable.dataBindings.find(
    (candidate) =>
      candidate.target.kind === "step_input" &&
      candidate.target.stepId === stepId &&
      candidate.target.inputId === "targetId" &&
      candidate.source.kind === "workflow_input",
  );
  return binding?.source.kind === "workflow_input" ? binding.source.inputId : "";
}

export function scopeWorkflowBrowserCaptureSelection(input: {
  scope: string;
  current: WorkflowBrowserCaptureSelection;
  targetHint: string;
  targets: readonly WorkflowBrowserTargetCatalogEntryV1[];
  boundWorkflowInputId: string;
  workflowInputIds: readonly string[];
}): WorkflowBrowserCaptureSelection {
  const current = currentWorkflowBrowserCaptureSelection(input.scope, input.current);
  return {
    scope: input.scope,
    targetId:
      current && input.targets.some((target) => target.targetId === current.targetId)
        ? current.targetId
        : input.targets.some((target) => target.targetId === input.targetHint)
          ? input.targetHint
          : "",
    workflowInputId:
      current && input.workflowInputIds.includes(current.workflowInputId)
        ? current.workflowInputId
        : input.workflowInputIds.includes(input.boundWorkflowInputId)
          ? input.boundWorkflowInputId
          : input.workflowInputIds.includes("targetId")
            ? "targetId"
            : (input.workflowInputIds[0] ?? ""),
  };
}

function selectedTargetHint(step: WorkflowAuthoringStep | undefined) {
  if (!isBrowserCaptureStep(step)) return "";
  const title = step.inputPorts.find((port) => port.id === "targetId")?.title;
  return title?.startsWith("Target · ") ? title.slice("Target · ".length) : "";
}

export function workflowBrowserTargetOptions(
  targets: readonly WorkflowBrowserTargetCatalogEntryV1[],
) {
  return targets.map((candidate) => ({
    value: candidate.targetId,
    label: candidate.targetId,
    description: candidate.trackedHtmlPath,
    isDisabled: candidate.availability === "context_unavailable",
  }));
}

/**
 * Catalog-backed browser.capture authoring. The chosen catalog entry is only a
 * trusted identity hint; executable data still reaches targetId through a
 * declared workflow-input binding.
 */
export function WorkflowBrowserCaptureAuthoringPanel({
  draft,
  selectedStep,
  disabled = false,
  onMutate,
}: WorkflowBrowserCaptureAuthoringPanelProps) {
  const existing = isBrowserCaptureStep(selectedStep) ? selectedStep : undefined;
  const scope = workflowBrowserCaptureAuthoringScope(draft.workflowId, existing);
  const [loadedCatalog, setLoadedCatalog] = useState<ScopedBrowserTargetCatalog>({
    scope: "",
    targets: EMPTY_TARGETS,
    loadIssue: "",
  });
  const [selection, setSelection] = useState<WorkflowBrowserCaptureSelection>({
    scope: "",
    targetId: "",
    workflowInputId: "",
  });
  const [configurationIssue, setConfigurationIssue] = useState("");
  const existingId = existing?.id;
  const existingTargetIdHint = selectedTargetHint(existing);
  const workflowInputs = useMemo(
    () => browserCaptureWorkflowInputs(draft.executable),
    [draft.executable],
  );
  const boundWorkflowInputId = useMemo(
    () => workflowBrowserCaptureBoundInputId(draft.executable, existingId),
    [draft.executable, existingId],
  );
  const activeCatalog = currentWorkflowBrowserTargetCatalog(scope, loadedCatalog);
  const targets = activeCatalog?.targets ?? EMPTY_TARGETS;
  const loadIssue = activeCatalog?.loadIssue ?? "";
  const loadingTargets = !activeCatalog;
  const activeSelection = currentWorkflowBrowserCaptureSelection(scope, selection);
  const targetId = activeSelection?.targetId ?? "";
  const workflowInputId = activeSelection?.workflowInputId ?? "";

  useEffect(() => {
    let current = true;
    void workflowBrowserTargetsApi
      .list()
      .then((catalog) => {
        if (!current) return;
        setLoadedCatalog({ scope, targets: catalog.targets, loadIssue: "" });
      })
      .catch(() => {
        if (!current) return;
        setLoadedCatalog({
          scope,
          targets: EMPTY_TARGETS,
          loadIssue:
            "Trusted browser targets could not be read. Try again when the daemon is reachable.",
        });
      });
    return () => {
      current = false;
    };
  }, [existingId, existingTargetIdHint, scope]);

  useEffect(() => {
    setSelection((current) =>
      scopeWorkflowBrowserCaptureSelection({
        scope,
        current,
        targetHint: existingTargetIdHint,
        targets,
        boundWorkflowInputId,
        workflowInputIds: workflowInputs.map((input) => input.id),
      }),
    );
    setConfigurationIssue("");
  }, [boundWorkflowInputId, existingTargetIdHint, scope, targets, workflowInputs]);

  const target = targets.find((candidate) => candidate.targetId === targetId);
  const actionableTarget = target?.availability === "context_available" ? target : undefined;
  const addIssue = loadingTargets
    ? "Loading trusted browser targets."
    : loadIssue
      ? loadIssue
      : !targets.length
        ? "No configured browser targets are available."
        : !actionableTarget
          ? "Choose an available browser target."
          : !workflowInputId
            ? "This draft needs a required string workflow input that can supply targetId."
            : "";

  const apply = () => {
    if (addIssue || !actionableTarget) {
      setConfigurationIssue(addIssue);
      return;
    }
    const stepId = existing?.id ?? `browser-capture-${globalThis.crypto.randomUUID()}`;
    try {
      const mutations = browserCaptureAuthoringMutations({
        executable: draft.executable,
        target: actionableTarget,
        workflowInputId,
        stepId,
        bindingId: `browser-target-${globalThis.crypto.randomUUID()}`,
        existing,
      });
      onMutate(mutations, stepId, !existing);
      setConfigurationIssue("");
    } catch (reason) {
      setConfigurationIssue(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return (
    <VStack gap={3}>
      <VStack gap={0.5}>
        <Heading level={3}>{existing ? "Browser capture settings" : "Add browser capture"}</Heading>
        <Text type="supporting" color="secondary">
          Choose a daemon-configured tracked page. The action receives only its target id from an
          explicit required workflow input; serving details remain daemon-owned. Browser capture
          permits one attempt, so a higher workflow retry default is reduced to one.
        </Text>
      </VStack>
      {loadIssue && (
        <Banner status="error" title="Browser targets could not load" description={loadIssue} />
      )}
      {configurationIssue && configurationIssue !== loadIssue && (
        <Banner
          status="error"
          title="Browser capture is incomplete"
          description={configurationIssue}
        />
      )}
      <Selector
        label="Tracked browser target"
        description="Unavailable contexts remain visible but cannot be selected."
        placeholder="Choose a tracked page"
        value={targetId}
        options={workflowBrowserTargetOptions(targets)}
        onChange={(value) => {
          setSelection((current) => ({
            ...(currentWorkflowBrowserCaptureSelection(scope, current) ?? {
              scope,
              targetId: "",
              workflowInputId: "",
            }),
            targetId: value,
          }));
          setConfigurationIssue("");
        }}
        isDisabled={disabled || loadingTargets || Boolean(loadIssue) || targets.length === 0}
        disabledMessage={
          (loadingTargets ? "Loading trusted browser targets." : loadIssue) ||
          (targets.length === 0 ? "No configured browser targets are available." : undefined)
        }
        hasSearch={targets.length > 8}
      />
      <Selector
        label="Target id workflow input"
        description="The selected input must be supplied when the workflow starts."
        placeholder="Choose a string workflow input"
        value={workflowInputId}
        options={workflowInputs.map((input) => ({
          value: input.id,
          label: input.title?.trim() || input.id,
          description: input.id,
        }))}
        onChange={(value) => {
          setSelection((current) => ({
            ...(currentWorkflowBrowserCaptureSelection(scope, current) ?? {
              scope,
              targetId: "",
              workflowInputId: "",
            }),
            workflowInputId: value,
          }));
          setConfigurationIssue("");
        }}
        isDisabled={disabled || workflowInputs.length === 0}
        disabledMessage={
          workflowInputs.length
            ? undefined
            : "This draft has no required string workflow input for browser targetId."
        }
      />
      <Button
        label={existing ? "Apply browser capture" : "Add browser capture"}
        isDisabled={disabled || Boolean(addIssue)}
        onClick={apply}
      />
    </VStack>
  );
}
