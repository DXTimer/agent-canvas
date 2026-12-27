import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { LayoutContent } from "@astryxdesign/core/Layout";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { LibraryMcpActivationsSection } from "./LibraryMcpActivationsSection";
import { LibraryMcpConfigSection } from "./LibraryMcpConfigSection";
import { LibraryMcpFleetSection } from "./LibraryMcpFleetSection";
import { isLinearMcpUrl } from "./mcp-saved-key-auth";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * One MCP server, as a page beside the list. It leads with using it; what it
 * still needs (secrets) comes next; where it is installed is below; and the
 * actions that change hosts live in More.
 */
export function renderLibraryMcpDetailView(lib: any) {
  const d = lib.detail;
  const missingSecrets = d.bindingRows.some((row: any) => row.state === "missing_secrets");
  const needsCredentials = (d.definition.secretRequirements ?? []).some(
    (item: { id: string }) => !d.definition.secretReferences?.[item.id],
  );
  return (
    <LayoutContent padding={4} isScrollable>
      <VStack gap={5} data-library-mcp-page={d.id}>
        <VStack gap={2}>
          <HStack gap={1.5} wrap="wrap" vAlign="center">
            {d.version && <Badge label={d.version} />}
            <Token label={d.transport} size="sm" />
            <Token label={d.statusText} size="sm" />
            {missingSecrets && d.hasSecretRequirements && (
              <Token label="Needs secrets" color="yellow" size="sm" />
            )}
          </HStack>
          {d.desc && (
            <Text type="body" color="secondary" maxLines={4}>
              {d.desc}
            </Text>
          )}
          <Text type="supporting" color="secondary">
            {d.runningText} · {d.coverNote}
          </Text>
        </VStack>
        <HStack gap={2} wrap="wrap">
          <Button
            label="Use in session"
            variant={needsCredentials ? "secondary" : "primary"}
            isDisabled={needsCredentials}
            onClick={d.onUseInSession}
          />
          <Button label="Add to preset…" variant="secondary" onClick={d.onAddToBundle} />
          <DropdownMenu
            button={{ label: "More", variant: "ghost" }}
            items={[
              { label: "Install for Claude Code everywhere", onClick: d.onDeployClaudeGlobal },
              { label: "Install for Codex everywhere", onClick: d.onDeployCodexGlobal },
              {
                label: "Add to a project…",
                isDisabled: !d.hasDeployProjects,
                onClick: d.onAddToProject,
              },
              { label: d.syncLabel, onClick: d.onSyncAll },
              { label: "Edit definition", onClick: d.onEdit },
              { label: "Remove from Library…", onClick: d.onRemove },
            ]}
          />
        </HStack>
        {needsCredentials && (
          <Text type="supporting" color="secondary">
            Choose and save the credentials below to use this server in a session.
          </Text>
        )}
        {(d.hasSecretRequirements || isLinearMcpUrl(d.definition.url ?? "")) && (
          <LibraryMcpConfigSection d={d} />
        )}
        <Collapsible trigger="Where it's installed" defaultIsOpen>
          <VStack gap={4}>
            <LibraryMcpActivationsSection d={d} />
            <LibraryMcpFleetSection d={d} />
          </VStack>
        </Collapsible>
      </VStack>
    </LayoutContent>
  );
}
