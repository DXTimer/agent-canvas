import type { ProviderCatalog, StructuredTurnInput } from "@agent-canvas/shared";
import type { ReactNode } from "react";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";

type ModelOptions = Pick<
  StructuredTurnInput,
  "model" | "reasoningEffort" | "serviceTier" | "config"
>;

/** The provider's catalog defines the controls for both sessions and automations. */
export function ProviderModelFields({
  catalog,
  value,
  onChange,
  disabled,
  allowDefault = false,
  size,
  showModel = true,
  layout = "stack",
}: {
  catalog?: ProviderCatalog;
  value: ModelOptions;
  onChange: (patch: ModelOptions) => void;
  disabled?: boolean;
  allowDefault?: boolean;
  size?: "sm" | "md";
  showModel?: boolean;
  layout?: "stack" | "rows";
}) {
  const selected = catalog?.models.find(
    (model) => model.id === (value.model ?? catalog.currentModel),
  );
  const field = (label: string, control: ReactNode, key = label) =>
    layout === "rows" ? (
      <HStack key={key} gap={2} vAlign="center" width="100%">
        <StackItem size="fill">
          <Text type="supporting" color="secondary">
            {label}
          </Text>
        </StackItem>
        <StackItem size="fill" style={{ minWidth: 0 }}>
          {control}
        </StackItem>
      </HStack>
    ) : (
      control
    );
  const optionPresentation =
    layout === "rows" ? ({ isLabelHidden: true, variant: "ghost" } as const) : {};
  return (
    <>
      {showModel &&
        (catalog?.models.length ? (
          <Selector
            label="Model"
            size={size}
            hasSearch={catalog.models.length > 8}
            value={value.model ?? (allowDefault ? "" : catalog.currentModel)}
            options={[
              ...(allowDefault ? [{ value: "", label: "Profile default" }] : []),
              ...catalog.models.map((model) => ({ value: model.id, label: model.name })),
            ]}
            isDisabled={disabled || !catalog.capabilities?.modelSelection}
            disabledMessage="This provider does not let you choose a model"
            onChange={(model) =>
              onChange({
                model: model || undefined,
                reasoningEffort: undefined,
                serviceTier: undefined,
              })
            }
            width="100%"
          />
        ) : allowDefault ? (
          <TextInput
            label="Model"
            size={size}
            isDisabled={disabled}
            isOptional
            placeholder="Profile default"
            value={value.model ?? ""}
            onChange={(model) =>
              onChange({
                model: model || undefined,
                reasoningEffort: undefined,
                serviceTier: undefined,
              })
            }
          />
        ) : null)}
      {!!selected?.reasoningEfforts?.length &&
        field(
          "Reasoning effort",
          <Selector
            label="Reasoning effort"
            {...optionPresentation}
            size={size}
            isDisabled={disabled}
            placeholder="Provider default"
            value={value.reasoningEffort}
            options={selected.reasoningEfforts}
            onChange={(reasoningEffort) => onChange({ reasoningEffort })}
            width="100%"
          />,
        )}
      {!!selected?.serviceTiers?.length &&
        field(
          "Service tier",
          <Selector
            label="Service tier"
            {...optionPresentation}
            size={size}
            isDisabled={disabled}
            placeholder="Provider default"
            value={value.serviceTier}
            options={selected.serviceTiers}
            onChange={(serviceTier) => onChange({ serviceTier })}
            width="100%"
          />,
        )}
      {catalog?.configOptions
        .filter((option) => option.options?.length)
        .map((option) =>
          field(
            option.name,
            <Selector
              key={option.id}
              label={option.name}
              {...optionPresentation}
              size={size}
              isDisabled={disabled}
              value={value.config?.[option.id] ?? String(option.currentValue)}
              options={option.options!.map((option) => ({
                value: option.value,
                label: option.name,
              }))}
              onChange={(setting) =>
                onChange({ config: { ...value.config, [option.id]: setting } })
              }
              width="100%"
            />,
            `config:${option.id}`,
          ),
        )}
    </>
  );
}
