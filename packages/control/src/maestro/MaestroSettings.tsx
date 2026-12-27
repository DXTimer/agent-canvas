import { useEffect, useState } from "react";
import {
  SESSION_RUNTIME_MODES,
  type MaestroConfiguration,
  type ProviderInstanceRecord,
} from "@agent-canvas/shared";
import { VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { StatusNotice } from "../status/StatusCenter";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Text } from "@astryxdesign/core/Text";
import { loadAllProviderInstances, loadSnapshot } from "../data/client";
import { maestroClient } from "../data/client-maestro";

export function MaestroSettings() {
  const [providers, setProviders] = useState<ProviderInstanceRecord[]>([]);
  const [configuration, setConfiguration] = useState<MaestroConfiguration>({
    providerInstanceId: "",
    model: "",
  });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    void Promise.all([maestroClient.snapshot(), loadAllProviderInstances(), loadSnapshot()])
      .then(([snapshot, providers, fleet]) => {
        const allowed = fleet.host?.pairing?.allowedRuntimeAdapters ?? ["codex-cli", "claude-code"];
        setProviders(
          providers.instances.filter(
            (p) => p.enabled && p.hostId === fleet.host?.id && allowed.includes(p.kind),
          ),
        );
        if (snapshot.conversation) setConfiguration(snapshot.conversation.configuration);
      })
      .catch((error) => setError(String(error)));
  }, []);
  return (
    <VStack gap={4}>
      <Text>
        Maestro keeps a native conversation and coordinates workers through daemon tools. Changing
        its provider starts a fresh chat; accepted messages finish in their original chat.
      </Text>
      <Selector
        label="Maestro provider"
        value={configuration.providerInstanceId}
        options={providers
          .filter((p) => ["codex-app-server", "claude-sdk"].includes(p.transport))
          .map((p) => ({ value: p.id, label: p.label }))}
        onChange={(value) =>
          setConfiguration((c) => ({
            ...c,
            providerInstanceId: value,
            model: String(providers.find((p) => p.id === value)?.config.model ?? ""),
          }))
        }
      />
      <TextInput
        label="Maestro model"
        value={configuration.model}
        onChange={(model) => setConfiguration((c) => ({ ...c, model }))}
      />
      <Selector
        label="Default worker provider"
        value={configuration.workerProviderInstanceId ?? configuration.providerInstanceId}
        options={providers.map((p) => ({ value: p.id, label: p.label }))}
        onChange={(value) =>
          setConfiguration((c) => ({
            ...c,
            workerProviderInstanceId: value,
            workerModel:
              String(providers.find((p) => p.id === value)?.config.model ?? "") || undefined,
          }))
        }
      />
      <TextInput
        label="Default worker model"
        value={configuration.workerModel ?? ""}
        onChange={(workerModel) =>
          setConfiguration((c) => ({ ...c, workerModel: workerModel || undefined }))
        }
      />
      <Selector
        label="Worker permissions"
        description="Applies to new workers. Integration access and native questions still use their human approval flow."
        value={configuration.workerRuntimeMode ?? "provider"}
        options={[
          { value: "provider", label: "Inherit provider permissions" },
          { value: "approval-required", label: "Require approvals" },
          { value: "auto-accept-edits", label: "Allow workspace edits" },
          { value: "auto", label: "Automatic review" },
          { value: "full-access", label: "Full access" },
        ]}
        onChange={(value) =>
          setConfiguration((c) => ({
            ...c,
            workerRuntimeMode: SESSION_RUNTIME_MODES.find((mode) => mode === value),
          }))
        }
      />
      <Button
        label="Save Maestro settings"
        isDisabled={!configuration.model || !configuration.providerInstanceId}
        onClick={async () => {
          setError("");
          try {
            await maestroClient.chat(configuration);
            setMessage("Maestro is ready.");
          } catch (error) {
            setError(String(error));
          }
        }}
      />
      {error && (
        <StatusNotice
          source="Maestro settings"
          status="error"
          title="Could not save Maestro settings"
          description={error}
        />
      )}
      {message && <Text>{message}</Text>}
    </VStack>
  );
}
