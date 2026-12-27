import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Grid } from "@astryxdesign/core/Grid";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function LibrarySkillInstallPanel({ install }: { install: any }) {
  if (!install.open) return null;
  return (
    <VStack gap={4} padding={4}>
      <HStack gap={4} vAlign="start">
        <VStack gap={0.5}>
          <Heading level={3}>Make available on a host</Heading>
          <Text type="supporting" color="secondary">
            Install this skill for one agent on one host, everywhere or in one project. Nothing else
            changes.
          </Text>
        </VStack>
        <StackItem size="fill" />
        <Button label="Close" variant="ghost" onClick={install.onClose} />
      </HStack>

      <Grid columns={{ minWidth: 180, max: 3, repeat: "fit" }} gap={3}>
        <Selector
          label="Source copy"
          value={install.sourceVariantId}
          options={install.sourceOptions}
          onChange={install.onSourceValue}
          width="100%"
        />
        <Selector
          label="Host"
          value={install.hostId}
          options={install.hostOptions}
          onChange={install.onHostValue}
          width="100%"
        />
        <Selector
          label="Agent"
          value={install.harness}
          options={[
            { value: "claude", label: "Claude Code" },
            { value: "codex", label: "Codex" },
          ]}
          onChange={install.onHarnessValue}
          width="100%"
        />
        <Selector
          label="Where"
          value={install.scope}
          options={[
            { value: "global", label: "Everywhere" },
            { value: "project", label: "One project" },
          ]}
          onChange={install.onScopeValue}
          width="100%"
        />
        {install.scope === "project" && (
          <Selector
            label="Project"
            value={install.projectPath}
            options={[
              { value: "", label: "Choose a project" },
              ...install.projectOptions.map((option: any) => ({
                value: option.path,
                label: option.label,
              })),
            ]}
            onChange={install.onProjectValue}
            width="100%"
          />
        )}
      </Grid>

      <HStack gap={2} wrap="wrap" vAlign="center">
        <Text type="label" weight="semibold">
          Destination
        </Text>
        <Token label={install.targetPath} color="blue" size="sm" />
      </HStack>

      {install.existingTarget && (
        <VStack gap={2}>
          <Banner
            status="warning"
            title="Existing destination"
            description={install.existingTarget}
          />
          <CheckboxInput
            label="Replace the existing files at this destination"
            value={install.overwrite}
            onChange={install.onOverwriteValue}
          />
        </VStack>
      )}
      {install.error && (
        <Banner status="error" title="Install failed" description={install.error} />
      )}

      <HStack gap={2} vAlign="center">
        <StackItem size="fill" />
        <Button label="Cancel" variant="ghost" onClick={install.onClose} />
        <Button
          label="Install"
          variant="primary"
          isLoading={install.busy}
          isDisabled={!install.canSubmit || install.busy}
          onClick={install.onSubmit}
        />
      </HStack>
    </VStack>
  );
}
