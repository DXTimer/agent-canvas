import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { List, ListItem } from "@astryxdesign/core/List";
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

export function LibrarySetupApplyPanel({ model }: { model: any }) {
  if (!model.open) return null;
  return (
    <VStack gap={4} padding={4}>
      <VStack gap={1}>
        <HStack gap={2} wrap="wrap" vAlign="center">
          <Heading level={3}>Apply {model.name} again</Heading>
          <Token label={model.target} color="blue" size="sm" />
        </HStack>
        <Text type="supporting" color="secondary">
          Checked against the host just now. Applying only touches what this preset put there.
        </Text>
      </VStack>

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
            <ListItem label="Nothing to change" description="The host already matches." />
          )}
        </List>
      )}

      {model.busy && !model.preview && <Banner status="info" title="Checking the host…" />}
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

      <HStack gap={2} vAlign="center">
        <StackItem size="fill" />
        <Button label="Cancel" variant="ghost" isDisabled={model.busy} onClick={model.onClose} />
        <Button
          label="Apply"
          variant="primary"
          isLoading={model.busy}
          isDisabled={!model.canApply}
          onClick={model.onApply}
        />
      </HStack>
    </VStack>
  );
}
