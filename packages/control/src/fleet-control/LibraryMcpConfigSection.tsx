import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { McpSecretReferences } from "./McpSecretReferences";
import { McpSavedKeyAuthentication } from "./McpSavedKeyAuthentication";
import { isLinearMcpUrl } from "./mcp-saved-key-auth";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The secrets this server needs, and which hosts still lack them. */
export function LibraryMcpConfigSection({ d }: { d: any }) {
  const linear = isLinearMcpUrl(d.definition.url ?? "");
  const additional = (d.definition.secretRequirements ?? []).filter(
    (item: { key: string }) =>
      item.key !== "LINEAR_API_KEY" && item.key.toLowerCase() !== "authorization",
  );
  return (
    <VStack gap={3}>
      {linear ? (
        <>
          <McpSavedKeyAuthentication
            key={d.id}
            definition={d.definition}
            onSaved={d.onReferencesSaved}
          />
          {additional.length > 0 && (
            <McpSecretReferences
              key={`${d.id}-additional`}
              definition={{ ...d.definition, secretRequirements: additional }}
              onSaved={d.onReferencesSaved}
            />
          )}
        </>
      ) : (
        <McpSecretReferences key={d.id} definition={d.definition} onSaved={d.onReferencesSaved} />
      )}
      <Collapsible trigger="Host readiness" defaultIsOpen={false}>
        <List hasDividers density="compact" header="On each host">
          {d.bindingRows.map((row: any) => (
            <ListItem
              key={row.hostId}
              startContent={
                <StatusDot
                  variant={row.state === "missing_secrets" ? "warning" : "success"}
                  label={row.state === "missing_secrets" ? "Secrets missing" : "Secrets set"}
                />
              }
              label={row.name}
              description={
                row.state === "missing_secrets"
                  ? "Some secrets aren't set for this host"
                  : "All secrets set. The host checks it can read them when the server starts."
              }
              endContent={
                <HStack gap={1} wrap="wrap" hAlign="end">
                  {row.missing.map((slot: any) => (
                    <Token key={slot.slotId} label={slot.label} color="yellow" size="sm" />
                  ))}
                </HStack>
              }
            />
          ))}
        </List>
        <Text type="supporting" color="secondary">
          Each host reads its secrets with its own access, set in Settings → Credentials.
        </Text>
      </Collapsible>
    </VStack>
  );
}
