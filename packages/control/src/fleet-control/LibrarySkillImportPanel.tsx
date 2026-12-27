import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function LibrarySkillImportPanel({ model }: { model: any }) {
  if (!model.open) return null;
  return (
    <VStack gap={3} padding={4}>
      <VStack gap={0.5}>
        <Heading level={3}>
          {model.needsReplace ? "Update the Library copy" : "Add to Library"}
        </Heading>
        <Text type="supporting" color="secondary">
          The Library keeps its own copy, so sessions and presets can use this skill on any host.
          The copy on the host stays where it is unless you choose to remove it.
        </Text>
      </VStack>

      {model.sourceOptions.length > 1 && (
        <Selector
          label="Copy from"
          value={model.sourceVariantId}
          options={model.sourceOptions}
          onChange={model.onSourceValue}
          width="100%"
        />
      )}

      <HStack gap={2} wrap="wrap" vAlign="center">
        <Text type="label" weight="semibold">
          Copying
        </Text>
        <Token label={model.sourceLabel} color="blue" size="sm" />
      </HStack>

      {model.needsReplace && (
        <CheckboxInput
          label="Replace the Library's copy with this one"
          description="The Library has a different version of this skill. The host's copy stays where it is."
          value={model.replace}
          onChange={model.onReplaceValue}
        />
      )}
      <CheckboxInput
        label="Remove the host's copy afterwards"
        description="Only this copy is removed, once the Library's copy is checked. Other copies stay."
        value={model.removeSource}
        onChange={model.onRemoveSourceValue}
      />

      {model.error && <Banner status="error" title="Import failed" description={model.error} />}

      <HStack gap={2} vAlign="center">
        <StackItem size="fill" />
        <Button label="Cancel" variant="ghost" isDisabled={model.busy} onClick={model.onClose} />
        <Button
          label={
            model.removeSource
              ? "Add and remove the host's copy"
              : model.needsReplace
                ? "Update the Library copy"
                : "Add to Library"
          }
          variant="primary"
          isLoading={model.busy}
          isDisabled={!model.canSubmit}
          onClick={model.onSubmit}
        />
      </HStack>
    </VStack>
  );
}
