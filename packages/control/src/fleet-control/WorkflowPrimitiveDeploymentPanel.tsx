import { useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { List, ListItem } from "@astryxdesign/core/List";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { type WorkflowPrimitiveDeployment, type WorkflowVersion } from "@agent-canvas/shared";
import { workflowPrimitivesApi } from "../data/client-workflow-primitives";

/** Shares the inspector's existing width and scrolling region. */
export function WorkflowPrimitiveDeploymentPanel({
  workflowId,
  activeVersion,
  deployments,
  onChanged,
}: {
  workflowId: string;
  activeVersion?: WorkflowVersion;
  deployments: WorkflowPrimitiveDeployment[];
  onChanged: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await onChanged();
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <VStack gap={3}>
      {error && <Banner status="error" title="Workflow needs attention" description={error} />}
      <List header="Processing" density="compact" hasDividers>
        {deployments
          .filter(
            (deployment) => deployment.version === activeVersion?.version || deployment.enabled,
          )
          .map((deployment) => (
            <ListItem
              key={deployment.version}
              label={`Version ${deployment.version} · ${deployment.enabled ? "Enabled" : "Paused"}`}
              description={
                deployment.enabled
                  ? "Processing is enabled."
                  : "Use Activate workflow to check setup and resume."
              }
              endContent={
                deployment.enabled ? (
                  <Button
                    label="Pause workflow"
                    size="sm"
                    variant="ghost"
                    isDisabled={busy}
                    clickAction={() =>
                      perform(() =>
                        workflowPrimitivesApi.deploymentStatus(workflowId, {
                          version: deployment.version,
                          expectedDigest: deployment.digest,
                          enabled: false,
                          reason: "Operator paused workflow",
                        }),
                      )
                    }
                  />
                ) : undefined
              }
            />
          ))}
      </List>
      <Text type="supporting">
        {deployments.length
          ? "Pausing stops new processing. An attempt already running can finish."
          : "Prepare this workflow, then click Activate workflow to enable processing."}
      </Text>
    </VStack>
  );
}
