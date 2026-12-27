import { useState } from "react";
import type { SecretReference } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { SavedCredentialPicker } from "./SavedCredentialPicker";
import { credentialScopeId, savedCredentialId, useSavedCredentials } from "./use-saved-credentials";

export function SecretCatalogBrowser({
  value,
  onSelect,
  label = "Saved API key",
}: {
  value?: SecretReference;
  onSelect?: (reference: SecretReference | undefined) => void;
  label?: string;
}) {
  return onSelect ? (
    <SavedCredentialPicker value={value} onSelect={onSelect} label={label} />
  ) : (
    <SavedCredentialsInventory />
  );
}

/** The settings frame owns scrolling; key names lead, storage identifiers are optional detail. */
function SavedCredentialsInventory() {
  const { references, busy, error, refresh } = useSavedCredentials();
  const [query, setQuery] = useState("");
  const filtered = references.filter((ref) =>
    `${ref.key} ${ref.environment} ${ref.path}`.toLowerCase().includes(query.toLowerCase()),
  );
  const scopes = new Map(references.map((ref) => [credentialScopeId(ref), ref]));
  return (
    <VStack gap={3} data-testid="secret-catalog-browser">
      <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
        <Heading level={3}>Saved credentials</Heading>
        <Button label="Refresh keys" size="sm" variant="ghost" isLoading={busy} onClick={refresh} />
      </HStack>
      <TextInput
        label="Search saved keys"
        placeholder="Search by key name"
        value={query}
        onChange={setQuery}
        hasClear
        width="100%"
      />
      {error && (
        <Text role="alert" type="supporting">
          {error}
        </Text>
      )}
      <List
        header={
          query
            ? `Keys (${filtered.length} of ${references.length})`
            : `Keys (${references.length})`
        }
        density="compact"
        hasDividers
      >
        {filtered.map((ref) => (
          <ListItem
            key={savedCredentialId(ref)}
            label={ref.key}
            description={`${ref.environment} · ${ref.path} · ${ref.connection}`}
          />
        ))}
      </List>
      {!busy && !error && !references.length && (
        <Text type="supporting">
          No saved keys are available on this host. Configure a credential store below, then
          refresh.
        </Text>
      )}
      {!busy && references.length > 0 && !filtered.length && (
        <Text type="supporting">No keys match this search.</Text>
      )}
      <Text type="supporting" color="secondary">
        Choose these keys from an MCP server's Authentication section. Secret values are never shown
        here.
      </Text>
      {scopes.size > 0 && (
        <Collapsible trigger="Storage locations" defaultIsOpen={false}>
          <List header="Infisical locations" density="compact" hasDividers>
            {[...scopes].map(([id, scope]) => (
              <ListItem
                key={id}
                label={`${scope.connection} · ${scope.environment}${scope.path}`}
                description={scope.projectId}
              />
            ))}
          </List>
        </Collapsible>
      )}
    </VStack>
  );
}
