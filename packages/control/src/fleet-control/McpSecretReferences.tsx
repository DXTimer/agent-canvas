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
import { emptySecretReference, SecretReferenceFields } from "./SecretReferenceFields";

/** Every required key is shown inline, with one save for the whole server. */
export function McpSecretReferences({
  definition,
  onSaved,
}: {
  definition: LibraryMcpDefinition;
  onSaved(library: LibrarySnapshotResponse): void;
}) {
  const [drafts, setDrafts] = useState<Record<string, SecretReference>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const requirements = definition.secretRequirements ?? [];
  if (!requirements.length) return null;
  const save = async () => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const secretReferences = { ...definition.secretReferences };
      for (const [slot, reference] of Object.entries(drafts)) {
        if (reference.key) secretReferences[slot] = reference;
        else delete secretReferences[slot];
      }
      const result = await updateLibraryMcpDefinition(definition.id, {
        kind: "references",
        expectedUpdatedAt: definition.updatedAt,
        secretReferences,
      });
      onSaved(result.library);
      setDrafts({});
      setMessage("Saved for new sessions. Running sessions keep their current credentials.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Credentials could not be saved.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <VStack gap={3} data-testid="mcp-secret-references">
      <Heading level={4}>Authentication</Heading>
      <Text type="supporting">
        Choose the saved key for each field this server needs. New sessions will use these choices
        automatically.
      </Text>
      {requirements.map((item) => (
        <SecretReferenceFields
          key={item.id}
          label={item.key}
          isDisabled={busy}
          value={
            drafts[item.id] ?? definition.secretReferences?.[item.id] ?? emptySecretReference()
          }
          onChange={(reference) => {
            setDrafts((current) => ({ ...current, [item.id]: reference }));
            setMessage("");
          }}
        />
      ))}
      <Button
        label="Save credentials"
        variant="primary"
        isLoading={busy}
        isDisabled={!Object.keys(drafts).length}
        onClick={() => void save()}
      />
      {message && (
        <Text role="status" type="supporting">
          {message}
        </Text>
      )}
      {error && (
        <Banner status="error" title="Credentials could not be saved" description={error} />
      )}
    </VStack>
  );
}
