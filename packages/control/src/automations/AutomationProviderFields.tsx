import { useEffect, useState } from "react";
import { Selector } from "@astryxdesign/core/Selector";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { ProviderModelFields } from "../fleet-control/ProviderModelFields";
import {
  runtimeModesForTransport,
  type ProviderInstanceRecord,
  type ProviderCatalog,
  type SessionLaunchOptions,
  type AutomationInputOptions,
} from "@agent-canvas/shared";
import { RUNTIME_MODE_COPY } from "../fleet-control/runtime-mode-copy";
import { jsonRequest } from "../data/client-request";

/** Uses the same provider catalog and permission labels as session creation. */
export function AutomationProviderFields({
  instance,
  contextId,
  value,
  onChange,
  disabled,
  inputOptions,
  onInputOptionsChange,
}: {
  instance: ProviderInstanceRecord;
  contextId: string;
  value: SessionLaunchOptions;
  onChange: (value: SessionLaunchOptions) => void;
  disabled?: boolean;
  inputOptions: AutomationInputOptions;
  onInputOptionsChange: (value: AutomationInputOptions) => void;
}) {
  const [catalog, setCatalog] = useState<ProviderCatalog>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let disposed = false;
    setCatalog(undefined);
    setError("");
    const query = new URLSearchParams({ hostId: instance.hostId, contextId });
    void jsonRequest<ProviderCatalog>(
      `/api/provider-instances/${encodeURIComponent(instance.id)}/conversation-catalog?${query}`,
    )
      .then((value) => {
        if (!disposed) setCatalog(value);
      })
      .catch((error) => {
        if (!disposed) setError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      disposed = true;
    };
  }, [instance.id, instance.hostId, contextId, retry]);
  return (
    <FormLayout>
      {error ? (
        <>
          <Text role="alert">Agent settings could not load: {error}</Text>
          <Button
            label="Retry agent settings"
            variant="ghost"
            onClick={() => setRetry((value) => value + 1)}
          />
        </>
      ) : (
        !catalog && (
          <Text type="supporting" role="status">
            Loading agent settings…
          </Text>
        )
      )}
      <ProviderModelFields
        catalog={catalog}
        value={{ ...inputOptions, model: value.model }}
        disabled={disabled}
        allowDefault
        onChange={(patch) => {
          const { model, ...inputPatch } = patch;
          if (Object.hasOwn(patch, "model")) onChange({ ...value, model });
          onInputOptionsChange({ ...inputOptions, ...inputPatch });
        }}
      />
      {catalog?.capabilities?.planMode && (
        <Selector
          label="Mode"
          isDisabled={disabled}
          value={inputOptions.mode ?? "default"}
          options={[
            { value: "default", label: "Default" },
            { value: "plan", label: "Plan" },
          ]}
          onChange={(mode) =>
            onInputOptionsChange({ ...inputOptions, mode: mode as AutomationInputOptions["mode"] })
          }
        />
      )}
      <Selector
        label="Permissions"
        isDisabled={disabled}
        value={value.runtimeMode ?? "approval-required"}
        options={runtimeModesForTransport(instance.transport).map((mode) => ({
          value: mode,
          label: RUNTIME_MODE_COPY[mode].label,
        }))}
        onChange={(runtimeMode) =>
          onChange({ ...value, runtimeMode: runtimeMode as SessionLaunchOptions["runtimeMode"] })
        }
        description={RUNTIME_MODE_COPY[value.runtimeMode ?? "approval-required"].description}
      />
    </FormLayout>
  );
}
