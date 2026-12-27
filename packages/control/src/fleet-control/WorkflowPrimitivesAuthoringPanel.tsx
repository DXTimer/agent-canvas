import { useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import {
  workflowPrimitiveDeclarationsSchema,
  workflowExecutableDocumentV5Schema,
  type WorkflowAuthoredDraft,
  type WorkflowDraftMutation,
} from "@agent-canvas/shared";

/** Draft mutations use the editor's existing revision checks and activation boundary. */
export function WorkflowPrimitivesAuthoringPanel({
  draft,
  selectedStepId,
  disabled,
  onMutate,
}: {
  draft: WorkflowAuthoredDraft;
  selectedStepId?: string;
  disabled: boolean;
  onMutate: (mutations: WorkflowDraftMutation[]) => void;
}) {
  const document = draft.executable;
  const selected = document.steps.find((step) => step.id === selectedStepId);
  const [declarations, setDeclarations] = useState(() =>
    document.documentSchemaVersion === 5 ? JSON.stringify(document.primitives, null, 2) : "",
  );
  const [stepJson, setStepJson] = useState(() =>
    selected?.kind === "script" || selected?.kind === "event_loop"
      ? JSON.stringify(selected, null, 2)
      : "",
  );
  const [error, setError] = useState("");
  const [loadedRevision, setLoadedRevision] = useState(draft.revision);
  const stale = loadedRevision !== draft.revision;
  if (document.documentSchemaVersion !== 4 && document.documentSchemaVersion !== 5) return null;
  return (
    <VStack gap={3}>
      <Heading level={4}>Persistent workflow primitives</Heading>
      {error && (
        <Banner status="error" title="Draft definition needs correction" description={error} />
      )}
      {stale && (
        <Banner
          status="warning"
          title="Draft revision changed"
          description="Reload the primitive editors before saving so an older local definition cannot overwrite the current draft."
        />
      )}
      {document.documentSchemaVersion === 4 ? (
        <>
          <Text type="supporting">
            Opt this draft into scripts, durable state, typed events, and event loops. Production
            activation remains unavailable until provider acceptance passes.
          </Text>
          <Button
            label="Enable schema v5 in this draft"
            variant="secondary"
            isDisabled={disabled}
            clickAction={() => onMutate([{ type: "upgrade_document_schema", targetVersion: 5 }])}
          />
        </>
      ) : (
        <>
          <TextArea
            label="State, events, schedules, and admission"
            value={declarations}
            changeAction={setDeclarations}
            rows={8}
          />
          <HStack gap={2}>
            <Button
              label="Save primitive declarations"
              variant="secondary"
              isDisabled={disabled || stale}
              clickAction={() => {
                try {
                  onMutate([
                    {
                      type: "replace_primitives",
                      primitives: workflowPrimitiveDeclarationsSchema.parse(
                        JSON.parse(declarations),
                      ),
                    },
                  ]);
                  setError("");
                } catch (error) {
                  setError(String(error));
                }
              }}
            />
            <Button
              label="Reload primitive editors"
              variant="ghost"
              isDisabled={disabled}
              clickAction={() => {
                setDeclarations(JSON.stringify(document.primitives, null, 2));
                setStepJson(
                  selected?.kind === "script" || selected?.kind === "event_loop"
                    ? JSON.stringify(selected, null, 2)
                    : "",
                );
                setLoadedRevision(draft.revision);
              }}
            />
          </HStack>
          <TextArea
            label="Script or event loop step"
            description="Select an existing step to edit it, or paste a new definition using the discovered primitive contracts."
            value={stepJson}
            changeAction={setStepJson}
            rows={8}
          />
          <Button
            label={
              selected?.kind === "script" || selected?.kind === "event_loop"
                ? "Save selected primitive step"
                : "Add primitive step"
            }
            variant="secondary"
            isDisabled={disabled || stale || !stepJson.trim()}
            clickAction={() => {
              try {
                const step = workflowExecutableDocumentV5Schema.shape.steps.element.parse(
                  JSON.parse(stepJson),
                );
                if (step.kind !== "script" && step.kind !== "event_loop")
                  throw new Error("Use this editor for script and event_loop steps.");
                if (selected?.kind === "script" || selected?.kind === "event_loop") {
                  if (step.id !== selected.id)
                    throw new Error("Keep the selected step identity unchanged.");
                  onMutate([{ type: "replace_step_v5", stepId: selected.id, step }]);
                } else onMutate([{ type: "add_step_v5", step }]);
                setError("");
              } catch (error) {
                setError(String(error));
              }
            }}
          />
        </>
      )}
    </VStack>
  );
}
