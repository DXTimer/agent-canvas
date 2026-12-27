import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Grid } from "@astryxdesign/core/Grid";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function LibraryImportConfigPanel({ model }: { model: any }) {
  return (
    <VStack gap={3}>
      <VStack gap={0.5}>
        <Heading level={3}>Bring in from a host</Heading>
        <Text type="supporting" color="secondary">
          Copy the skills and MCP servers a host's agents already use into the Library, so you can
          use them anywhere. Anything that clashes with a Library item is left for you to review.
        </Text>
      </VStack>
      <Grid columns={{ minWidth: 170, max: 4, repeat: "fit" }} gap={3}>
        <Selector
          label="Host"
          value={model.hostId}
          options={[
            { value: "", label: "Choose a host" },
            ...model.hostOptions.map((option: any) => ({
              value: option.value,
              label: option.label,
              isDisabled: option.disabled,
            })),
          ]}
          onChange={model.onHostValue}
          width="100%"
        />
        <Selector
          label="Agents"
          value={model.harness}
          options={[
            { value: "all", label: "Claude Code and Codex" },
            { value: "claude", label: "Claude Code" },
            { value: "codex", label: "Codex" },
          ]}
          onChange={model.onHarnessValue}
          width="100%"
        />
        <Selector
          label="From"
          value={model.scope}
          options={[
            { value: "all", label: "Everywhere and projects" },
            { value: "global", label: "Everywhere only" },
            { value: "project", label: "One project" },
          ]}
          onChange={model.onScopeValue}
          width="100%"
        />
        {model.scope === "project" && (
          <Selector
            label="Project"
            value={model.projectPath}
            options={[{ value: "", label: "Choose a project" }, ...model.projectOptions]}
            onChange={model.onProjectValue}
            width="100%"
          />
        )}
      </Grid>
      <HStack gap={3} wrap="wrap" vAlign="center">
        <CheckboxInput label="Skills" value={model.includeSkills} onChange={model.onSkillsValue} />
        <CheckboxInput label="MCP servers" value={model.includeMcps} onChange={model.onMcpsValue} />
        <CheckboxInput
          label="Remove the host's copies afterwards"
          description="Each one is removed only once the Library's copy is checked."
          value={model.removeSources}
          onChange={model.onRemoveValue}
        />
        <StackItem size="fill" />
        <Button
          label={model.removeSources ? "Bring in and remove copies" : "Bring in"}
          variant="primary"
          isLoading={model.busy}
          isDisabled={!model.canSubmit}
          onClick={model.onSubmit}
        />
      </HStack>
      {model.error && (
        <StatusNotice
          source="Library import"
          status="error"
          title="That didn't work"
          description={model.error}
        />
      )}
      {model.message && (
        <StatusNotice source="Library import" status="success" title={model.message} />
      )}
    </VStack>
  );
}
