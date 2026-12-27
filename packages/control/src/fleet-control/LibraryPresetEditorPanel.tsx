import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Grid } from "@astryxdesign/core/Grid";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

function AssetOptions({ label, options }: { label: string; options: any[] }) {
  return (
    <VStack gap={2}>
      {options.length ? (
        <List header={label} hasDividers density="compact">
          {options.map((option) => (
            <ListItem
              key={option.id}
              startContent={
                <CheckboxInput
                  label={`Include ${option.name}`}
                  isLabelHidden
                  size="sm"
                  value={option.selected}
                  onChange={option.onToggle}
                />
              }
              label={option.name}
              endContent={<Token label={option.detail} color="gray" size="sm" />}
            />
          ))}
        </List>
      ) : (
        <Banner
          status="info"
          title={`No ${label.toLowerCase()} in the Library yet`}
          description="Add one to the Library first, then put it in a preset."
        />
      )}
    </VStack>
  );
}

export function LibraryPresetEditorPanel({ model }: { model: any }) {
  if (!model.open) return null;
  return (
    <VStack gap={4} padding={4}>
      <VStack gap={0.5}>
        <Heading level={3}>{model.editing ? "Edit preset" : "New preset"}</Heading>
        <Text type="supporting" color="secondary">
          A preset points at Library items. It never copies skill files or secrets.
        </Text>
      </VStack>

      <Grid columns={{ minWidth: 180, max: 3, repeat: "fit" }} gap={3}>
        <TextInput
          label="Name"
          value={model.name}
          onChange={model.onNameValue}
          placeholder="Team essentials"
          width="100%"
        />
        <TextInput
          label="Description"
          value={model.desc}
          onChange={model.onDescValue}
          placeholder="What it's for"
          width="100%"
        />
        <VStack gap={1}>
          <Text type="label">Color</Text>
          <HStack gap={1} wrap="wrap" role="radiogroup" aria-label="Preset color">
            {model.colors.map((color: any) => (
              <button
                key={color.value}
                type="button"
                role="radio"
                aria-checked={color.selected}
                aria-label={`Color ${color.value}`}
                onClick={color.onPick}
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 6,
                  background: color.value,
                  border: color.selected
                    ? "2px solid var(--color-text-primary, currentColor)"
                    : "2px solid transparent",
                  cursor: "pointer",
                }}
              />
            ))}
          </HStack>
        </VStack>
        <Selector
          label="For agent"
          value={model.targetHarness}
          options={[
            { value: "any", label: "Any agent" },
            { value: "claude", label: "Claude Code" },
            { value: "codex", label: "Codex" },
          ]}
          onChange={model.onHarnessValue}
          width="100%"
        />
        <Selector
          label="Installs"
          value={model.targetScope}
          options={[
            { value: "any", label: "Wherever applied" },
            { value: "global", label: "Everywhere" },
            { value: "project", label: "In one project" },
          ]}
          onChange={model.onScopeValue}
          width="100%"
        />
      </Grid>

      <Grid columns={{ minWidth: 280, max: 2, repeat: "fit" }} gap={4}>
        <AssetOptions label="Skills" options={model.skillOptions} />
        <AssetOptions label="MCP servers" options={model.mcpOptions} />
      </Grid>

      {model.error && (
        <Banner status="error" title="The preset couldn't be saved" description={model.error} />
      )}

      <HStack gap={2} vAlign="center">
        {model.onDelete && (
          <Button
            label="Delete preset"
            variant="destructive"
            isDisabled={model.busy}
            onClick={model.onDelete}
          />
        )}
        <StackItem size="fill" />
        <Button label="Cancel" variant="ghost" isDisabled={model.busy} onClick={model.onClose} />
        <Button
          label="Save preset"
          variant="primary"
          isLoading={model.busy}
          isDisabled={!model.canSubmit}
          onClick={model.onSubmit}
        />
      </HStack>
    </VStack>
  );
}
