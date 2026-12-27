import { useState } from "react";
import type {
  LibraryMcpDefinition,
  LibrarySnapshotResponse,
  SecretReference,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { updateLibraryMcpDefinition } from "../data/client-library";
import { SavedCredentialPicker } from "./SavedCredentialPicker";
import { linearSavedKeyRequest, mcpBearerReference } from "./mcp-saved-key-auth";

export function McpSavedKeyAuthentication({
  definition,
  onSaved,
}: {
  definition: LibraryMcpDefinition;
  onSaved(library: LibrarySnapshotResponse): void;
}) {
  let saved: SecretReference | undefined;
  try {
    const config = JSON.parse(definition.templates?.claude ?? "{}");
    const headers = Object.entries(config.headers ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
    saved = mcpBearerReference(headers, definition.secretReferences ?? {});
  } catch {
    /* The advanced editor reports unsupported configurations when saving. */
  }
  const [choice, setChoice] = useState<SecretReference>();
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const selected = changed ? choice : saved;
  const save = async () => {
    if (!selected) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await updateLibraryMcpDefinition(
        definition.id,
        linearSavedKeyRequest(definition, selected),
      );
      onSaved(result.library);
      setChanged(false);
      setMessage("Saved for new sessions. Running sessions keep their current connection.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Authentication could not be saved.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <VStack gap={3} data-testid="mcp-saved-key-authentication">
      <Heading level={4}>Authentication</Heading>
      <Text type="supporting">
        Use a saved Linear API key to authenticate new sessions automatically.
      </Text>
      <SavedCredentialPicker
        label="Linear API key"
        value={selected}
        suggestedKey="LINEAR_API_KEY"
        isDisabled={busy}
        onSelect={(reference) => {
          setChoice(reference);
          setChanged(true);
          setMessage("");
        }}
      />
      {saved && !changed && !message && (
        <Text type="supporting">Saved for new sessions: {saved.key}</Text>
      )}
      {(!saved || changed) && (
        <Button
          label="Save authentication"
          variant="primary"
          isLoading={busy}
          isDisabled={!selected || !changed}
          onClick={() => void save()}
        />
      )}
      {message && (
        <Text role="status" type="supporting">
          {message}
        </Text>
      )}
      {error && (
        <Banner status="error" title="Authentication could not be saved" description={error} />
      )}
    </VStack>
  );
}
