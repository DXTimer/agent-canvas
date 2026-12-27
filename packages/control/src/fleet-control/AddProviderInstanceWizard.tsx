import React from "react";
import type { CreateProviderInstanceRequest } from "@agent-canvas/shared";
import { ClaudeProfileFields } from "./ClaudeProfileFields";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Grid } from "@astryxdesign/core/Grid";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import {
  PROVIDER_ACCENT_SWATCHES,
  buildCreateRequest,
  defaultTransportForKind,
  emptyWizardDraft,
  validateWizard,
  wizardDriverOptions,
  wizardInstanceId,
  type WizardDraft,
} from "./provider-instance-wizard-model";

const WIZARD_STEPS = ["Driver", "Identity", "Config"] as const;

type AddProviderInstanceWizardProps = {
  existingIds: Set<string>;
  hostId?: string;
  hostName?: string;
  onCancel: () => void;
  onCreate: (request: CreateProviderInstanceRequest) => Promise<unknown>;
};

export function AddProviderInstanceWizard({
  existingIds,
  hostId,
  hostName,
  onCancel,
  onCreate,
}: AddProviderInstanceWizardProps) {
  const [step, setStep] = React.useState(0);
  const [draft, setDraft] = React.useState<WizardDraft>(emptyWizardDraft);
  const [attempted, setAttempted] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [submitError, setSubmitError] = React.useState("");

  const patch = (next: Partial<WizardDraft>) => setDraft((current) => ({ ...current, ...next }));
  const drivers = wizardDriverOptions();
  const driver = drivers.find((option) => option.kind === draft.kind) ?? drivers[0];
  const instanceId = wizardInstanceId(draft);
  const validation = validateWizard(draft, existingIds);

  const chooseKind = (kind: WizardDraft["kind"]) =>
    patch({ kind, transport: defaultTransportForKind(kind) });

  const submit = async () => {
    setAttempted(true);
    const request = buildCreateRequest({ ...draft, hostId }, existingIds);
    if (!request) {
      setStep(
        validation.idError || validation.transportError ? (validation.transportError ? 0 : 1) : 2,
      );
      return;
    }
    setBusy(true);
    setSubmitError("");
    try {
      await onCreate(request);
      onCancel();
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <VStack gap={4}>
      <Text type="supporting">Execution host: {hostName ?? hostId ?? "Connected daemon"}</Text>
      <SegmentedControl
        label="Profile setup steps"
        value={String(step)}
        onChange={(value) => setStep(Number(value))}
      >
        {WIZARD_STEPS.map((label, index) => (
          <SegmentedControlItem
            key={label}
            value={String(index)}
            label={`${index + 1}. ${label}`}
          />
        ))}
      </SegmentedControl>

      {step === 0 && (
        <VStack gap={4}>
          <VStack gap={2}>
            <Heading level={3}>Choose a driver</Heading>
            <SegmentedControl
              label="Provider driver"
              value={draft.kind}
              onChange={(value) => chooseKind(value as WizardDraft["kind"])}
            >
              {drivers.map((option) => (
                <SegmentedControlItem key={option.kind} value={option.kind} label={option.label} />
              ))}
            </SegmentedControl>
          </VStack>
          <VStack gap={2}>
            <Heading level={3}>Transport</Heading>
            <SegmentedControl
              label="Provider transport"
              value={draft.transport}
              onChange={(transport) => patch({ transport: transport as WizardDraft["transport"] })}
            >
              {driver.transports.map((transport) => (
                <SegmentedControlItem key={transport} value={transport} label={transport} />
              ))}
            </SegmentedControl>
            <Text type="supporting" color="secondary">
              How this profile talks to the agent.
            </Text>
          </VStack>
        </VStack>
      )}

      {step === 1 && (
        <VStack gap={3}>
          <TextInput
            label="Label"
            description="Shown in the picker and profile list."
            value={draft.label}
            onChange={(label) => patch({ label })}
            placeholder="Work"
            hasAutoFocus
            width="100%"
          />
          <TextInput
            label="Instance ID"
            description="Routing key using lowercase letters, digits, and dashes."
            value={instanceId}
            onChange={(idOverride) => patch({ idOverride })}
            placeholder={`${draft.kind}-work`}
            status={
              attempted && validation.idError
                ? { type: "error", message: validation.idError }
                : undefined
            }
            width="100%"
          />
          <Selector
            label="Accent color"
            description="Optional marker used in provider pickers."
            value={draft.accentColor}
            options={[
              { value: "", label: "No accent" },
              ...PROVIDER_ACCENT_SWATCHES.map((swatch) => ({ value: swatch, label: swatch })),
            ]}
            onChange={(accentColor) => patch({ accentColor })}
            width="100%"
          />
          {draft.accentColor && (
            <HStack gap={2} vAlign="center">
              <Text type="label" weight="semibold">
                Selected accent
              </Text>
              <Token label={draft.accentColor} color="blue" size="sm" />
            </HStack>
          )}
        </VStack>
      )}

      {step === 2 && (
        <VStack gap={3}>
          {draft.kind === "claude-code" && <ClaudeProfileFields value={draft} onChange={patch} />}
          <Grid columns={2} gap={3}>
            <TextInput
              label="Model override"
              value={draft.model}
              onChange={(model) => patch({ model })}
              placeholder="Optional"
              width="100%"
            />
            {draft.transport === "codex-app-server" && (
              <TextInput
                label="Launch arguments"
                description="Quote-aware arguments passed after app-server."
                value={draft.launchArgs}
                onChange={(launchArgs) => patch({ launchArgs })}
                placeholder={'--strict-config --enable "feature"'}
                width="100%"
              />
            )}
          </Grid>
          <Collapsible trigger="Advanced configuration" defaultIsOpen={false}>
            <TextArea
              label="Extra config"
              description="Optional JSON object merged into the instance configuration."
              value={draft.extraConfigJson}
              onChange={(extraConfigJson) => patch({ extraConfigJson })}
              placeholder={'{ "key": "value" }'}
              rows={4}
              status={
                attempted && validation.configError
                  ? { type: "error", message: validation.configError }
                  : undefined
              }
              width="100%"
            />
          </Collapsible>
          {attempted && validation.configError && (
            <Text role="alert">{validation.configError}</Text>
          )}
        </VStack>
      )}

      {submitError && (
        <Banner status="error" title="Profile could not be added" description={submitError} />
      )}

      <HStack gap={2} vAlign="center">
        <Button
          label={step === 0 ? "Cancel" : "Back"}
          variant="ghost"
          isDisabled={busy}
          onClick={() => (step === 0 ? onCancel() : setStep((current) => Math.max(0, current - 1)))}
        />
        <StackItem size="fill" />
        {step < WIZARD_STEPS.length - 1 ? (
          <Button
            label="Next"
            variant="primary"
            onClick={() => setStep((current) => Math.min(WIZARD_STEPS.length - 1, current + 1))}
          />
        ) : (
          <Button
            label="Add profile"
            variant="primary"
            isLoading={busy}
            isDisabled={busy}
            onClick={() => void submit()}
          />
        )}
      </HStack>
    </VStack>
  );
}
