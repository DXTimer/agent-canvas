import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Grid } from "@astryxdesign/core/Grid";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import { changeActionLabel } from "./library-labels";

/* eslint-disable @typescript-eslint/no-explicit-any */

const actionColor: Record<string, TokenColor> = {
  add: "green",
  remove: "red",
  keep: "gray",
  conflict: "yellow",
  missing: "red",
};

export function LibrarySetupComposerPanel({ model }: { model: any }) {
  if (!model.open) return null;
  return (
    <VStack gap={4} padding={4}>
      <VStack gap={0.5}>
        <Heading level={3}>Apply {model.presetName} to a host</Heading>
        <Text type="supporting" color="secondary">
          Check what will change first. Nothing on the host changes until you apply.
        </Text>
      </VStack>

      <Grid columns={{ minWidth: 180, max: 3, repeat: "fit" }} gap={3}>
        <Selector
          label="Host"
          value={model.hostId}
          options={model.hostOptions.map((option: any) => ({
            value: option.value,
            label: option.label,
            isDisabled: option.disabled,
          }))}
          onChange={model.onHostValue}
          width="100%"
        />
        <Selector
          label="Agent"
          value={model.harness}
          options={[
            { value: "claude", label: "Claude Code" },
            { value: "codex", label: "Codex" },
          ]}
          onChange={model.onHarnessValue}
          width="100%"
        />
        <Selector
          label="Where"
          value={model.scope}
          options={[
            { value: "global", label: "Everywhere" },
            { value: "project", label: "One project" },
          ]}
          onChange={model.onScopeValue}
          width="100%"
        />
        {model.scope === "project" && (
          <Selector
            label="Project"
            value={model.projectPath}
            options={[{ value: "", label: "Choose project" }, ...model.projectOptions]}
            onChange={model.onProjectValue}
            width="100%"
          />
        )}
      </Grid>

      {model.preview && (
        <List hasDividers density="compact" header="What will change">
          {model.preview.changes.map((change: any) => (
            <ListItem
              key={`${change.item.kind}:${change.item.assetId}`}
              startContent={
                <Token
                  label={changeActionLabel(change.action)}
                  color={actionColor[change.action] ?? "gray"}
                  size="sm"
                />
              }
              label={change.name}
              description={change.reason ?? (change.item.kind === "skill" ? "Skill" : "MCP server")}
            />
          ))}
          {!model.preview.changes.length && (
            <ListItem label="Nothing to change" description="The host already has all of it." />
          )}
        </List>
      )}

      {model.hasConflicts && (
        <CheckboxInput
          label="Replace the different copies on the host"
          description="Otherwise applying stops at the first one."
          value={model.overwrite}
          onChange={model.onOverwriteValue}
        />
      )}
      {model.hasMissing && (
        <Banner
          status="error"
          title="Something in the preset can't be installed yet"
          description="The reason is shown next to it above."
        />
      )}
      {model.error && <Banner status="error" title="That didn't work" description={model.error} />}

      <HStack gap={2} vAlign="center" wrap="wrap">
        <StackItem size="fill" />
        <Button label="Cancel" variant="ghost" isDisabled={model.busy} onClick={model.onClose} />
        <Button
          label={model.preview ? "Check again" : "Check what will change"}
          variant="secondary"
          isLoading={model.busy && !model.preview}
          isDisabled={!model.canPreview}
          onClick={model.onPreview}
        />
        <Button
          label="Apply"
          variant="primary"
          isLoading={model.busy && Boolean(model.preview)}
          isDisabled={!model.canApply}
          onClick={model.onApply}
        />
      </HStack>
    </VStack>
  );
}
