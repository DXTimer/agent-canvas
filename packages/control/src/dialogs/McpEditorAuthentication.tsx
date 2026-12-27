import type { SecretReference } from "@agent-canvas/shared";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { SavedCredentialPicker } from "../fleet-control/SavedCredentialPicker";
import { mcpBearerReference, mcpSavedKeyPatch } from "../fleet-control/mcp-saved-key-auth";

export function McpEditorAuthentication({
  headers,
  env,
  references,
  onChange,
}: {
  headers: string;
  env: string;
  references: Record<string, SecretReference>;
  onChange(patch: ReturnType<typeof mcpSavedKeyPatch>): void;
}) {
  return (
    <VStack gap={2}>
      <Heading level={4}>Authentication</Heading>
      <SavedCredentialPicker
        label="Linear API key"
        suggestedKey="LINEAR_API_KEY"
        value={mcpBearerReference(headers, references)}
        onSelect={(reference) =>
          onChange(
            mcpSavedKeyPatch(
              { mcpHeaders: headers, mcpEnv: env, mcpSecretReferences: references },
              reference,
            ),
          )
        }
      />
      <Text type="supporting">New sessions will use this key automatically after you save.</Text>
    </VStack>
  );
}
