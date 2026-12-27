/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useState } from "react";
import { Blocks, BookOpen } from "lucide-react";
import type { LibraryAssetRef } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { sameLibraryAsset } from "./library-session-handoff";

/**
 * Attach or detach Library MCP servers on a session that already exists.
 *
 * The draft is local and only leaves on Apply, because applying is not free:
 * one of the two buttons kills and relaunches the agent. Toggling a row must
 * not do that by itself.
 */
export function SessionLibraryOverlayDialog({
  sel,
  isOpen,
  onClose,
}: {
  sel: any;
  isOpen: boolean;
  onClose: () => void;
}) {
  const overlay = sel.libraryOverlay;
  const [draft, setDraft] = useState<LibraryAssetRef[]>(overlay?.attached ?? []);

  // Same reason as the composer picker: the Library snapshot is fetched when
  // the Library view opens, so this dialog would list nothing for a user who
  // has not been there.
  useEffect(() => {
    if (isOpen) overlay?.ensureLoaded?.();
  }, [isOpen, overlay]);

  const attached = (assetId: string) =>
    draft.some((item) => sameLibraryAsset(item, { kind: "mcp", assetId }));

  const toggle = (assetId: string) =>
    setDraft((current) =>
      current.some((item) => sameLibraryAsset(item, { kind: "mcp", assetId }))
        ? current.filter((item) => !sameLibraryAsset(item, { kind: "mcp", assetId }))
        : [...current, { kind: "mcp", assetId }],
    );

  const apply = (mode: "restart" | "next-start") => {
    overlay.apply(draft, mode);
    onClose();
  };

  // Skills can be on the overlay (attached from the Library skill page) but are
  // not offered here. Showing them read-only beats letting Apply silently drop
  // them, which is what sending a MCP-only draft would otherwise do.
  const skills = draft.filter((item) => item.kind === "skill");
  const changed =
    draft.length !== (overlay?.attached?.length ?? 0) ||
    draft.some(
      (item) =>
        !(overlay?.attached ?? []).some((existing: LibraryAssetRef) =>
          sameLibraryAsset(existing, item),
        ),
    );

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={(nextOpen) => !nextOpen && onClose()}
      width={430}
      maxHeight="75vh"
      purpose="info"
    >
      <Layout
        height="fill"
        header={
          <DialogHeader
            title="Session MCP servers"
            subtitle="Library servers this session runs, for this session only"
            onOpenChange={(nextOpen) => !nextOpen && onClose()}
          />
        }
        content={
          <LayoutContent padding={3}>
            <VStack gap={3}>
              {overlay?.disabledReason && (
                <Banner status="warning" title={overlay.disabledReason} />
              )}

              {overlay?.options?.length ? (
                <List hasDividers density="compact">
                  {overlay.options.map((option: any) => (
                    <ListItem
                      key={option.assetId}
                      label={option.label}
                      description={
                        option.ready
                          ? option.description
                          : `Needs ${option.missingSecrets} secret${option.missingSecrets === 1 ? "" : "s"} bound on this machine`
                      }
                      startContent={
                        <StatusDot
                          variant={option.ready ? "accent" : "warning"}
                          label={option.ready ? "Ready" : "Missing secrets"}
                        />
                      }
                      endContent={
                        <Token
                          label={attached(option.assetId) ? "Attached" : "Add"}
                          color={attached(option.assetId) ? "purple" : "blue"}
                          size="sm"
                        />
                      }
                      onClick={() => toggle(option.assetId)}
                    />
                  ))}
                </List>
              ) : (
                <EmptyState
                  isCompact
                  title="No Library MCP servers for this machine"
                  description="Import an MCP server into the Library, on this machine and harness, to attach it here."
                />
              )}

              {skills.length > 0 && (
                <VStack gap={1}>
                  <Text type="supporting" color="secondary">
                    Also attached
                  </Text>
                  <HStack gap={1} wrap="wrap" vAlign="center">
                    {skills.map((item) => (
                      <Token
                        key={`${item.kind}:${item.assetId}`}
                        label={overlay.labelFor(item)}
                        size="sm"
                        color="gray"
                        icon={<Icon icon={item.kind === "skill" ? BookOpen : Blocks} size="sm" />}
                        description="Kept as-is"
                      />
                    ))}
                  </HStack>
                </VStack>
              )}

              <Text type="supporting" color="secondary">
                {overlay?.restartable
                  ? "An agent loads MCP servers when it starts. Restart now relaunches it against the same conversation."
                  : "An agent loads MCP servers when it starts, so this takes effect the next time the session starts."}
              </Text>
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} vAlign="center">
              <Text type="supporting" color="secondary">
                {draft.length} attached
              </Text>
              <StackItem size="fill" />
              <Button label="Cancel" variant="ghost" onClick={onClose} />
              <Button
                label="Save for next start"
                variant="secondary"
                isDisabled={!changed || Boolean(overlay?.disabledReason)}
                onClick={() => apply("next-start")}
              />
              {overlay?.restartable && (
                <Button
                  label="Restart now"
                  variant="primary"
                  isDisabled={!changed || Boolean(overlay?.disabledReason)}
                  tooltip="Relaunch the agent against the same conversation so it loads these servers"
                  onClick={() => apply("restart")}
                />
              )}
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
