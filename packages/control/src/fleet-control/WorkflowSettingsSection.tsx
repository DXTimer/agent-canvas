import { useEffect, useState } from "react";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import { Divider } from "@astryxdesign/core/Divider";
import { Selector } from "@astryxdesign/core/Selector";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { loadAllProviderInstances } from "../data/client";
import {
  readWorkflowAuthoringTargetPreference,
  writeWorkflowAuthoringTargetPreference,
} from "./workflow-authoring-target";
import { WorkflowExternalTriggersPanel } from "./WorkflowExternalTriggersPanel";

/**
 * Settings → Workflows. The authoring provider used to be a permanent
 * selector in every workflow's inspector, and trigger sources a peer tab of
 * Runs; both are set once.
 */
export function WorkflowSettingsSection() {
  const [providers, setProviders] = useState<ProviderInstanceRecord[]>([]);
  const [providerInstanceId, setProviderInstanceId] = useState(
    () => readWorkflowAuthoringTargetPreference().providerInstanceId ?? "",
  );
  useEffect(() => {
    loadAllProviderInstances()
      .then((value) => setProviders(value.instances.filter((provider) => provider.enabled)))
      .catch(() => undefined);
  }, []);
  return (
    <VStack gap={6}>
      <VStack gap={2}>
        <Heading level={3}>Authoring agent</Heading>
        <Text type="supporting" color="secondary">
          The agent that drafts workflows with you when you create one or ask for a change, and runs
          the agent steps you add by hand. You can still switch it for a single draft before it
          starts.
        </Text>
        <Selector
          label="Authoring provider"
          placeholder="First available provider"
          value={providerInstanceId}
          options={providers.map((provider) => ({ value: provider.id, label: provider.label }))}
          onChange={(value) => {
            setProviderInstanceId(value);
            writeWorkflowAuthoringTargetPreference({ providerInstanceId: value });
          }}
          width="100%"
        />
      </VStack>
      <Divider />
      <VStack gap={2}>
        <Heading level={3}>Event sources</Heading>
        <Text type="supporting" color="secondary">
          Event sources that can start workflows. Attach one to a workflow from its page under More
          → External triggers.
        </Text>
        <WorkflowExternalTriggersPanel
          workflowId=""
          showHeading={false}
          onOpenRun={() => undefined}
        />
      </VStack>
    </VStack>
  );
}
