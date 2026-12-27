import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { LayoutContent } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { BundleSwatch } from "./LibraryBundlesPanel";
import { LibraryPresetEditorPanel } from "./LibraryPresetEditorPanel";
import { LibrarySetupApplyPanel } from "./LibrarySetupApplyPanel";
import { LibrarySetupComposerPanel } from "./LibrarySetupComposerPanel";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A bundle's page: what's in it, using it, and where it's applied. Also hosts the editor. */
export function renderLibraryBundlePage(lib: any) {
  if (lib.presetEditor.open)
    return (
      <LayoutContent padding={0} isScrollable>
        <LibraryPresetEditorPanel model={lib.presetEditor} />
      </LayoutContent>
    );
  const d = lib.detail;
  if (!d) return null;
  return (
    <LayoutContent padding={4} isScrollable>
      <VStack gap={5} data-library-bundle-page={d.id}>
        <VStack gap={2}>
          <HStack gap={2} vAlign="center">
            <BundleSwatch color={d.color} />
            <Text type="supporting" color="secondary">
              {d.countText}
            </Text>
          </HStack>
          {d.desc && (
            <Text type="body" color="secondary" maxLines={4}>
              {d.desc}
            </Text>
          )}
        </VStack>
        <HStack gap={2} wrap="wrap">
          <Button label="Use in session" variant="primary" onClick={d.onUse} />
          <Button label="Apply to a host…" variant="secondary" onClick={d.onApplyToHost} />
          <DropdownMenu
            button={{ label: "More", variant: "ghost" }}
            items={[{ label: "Edit preset", onClick: d.onEdit }]}
          />
        </HStack>
        <LibrarySetupComposerPanel model={lib.setupComposer} />
        <LibrarySetupApplyPanel model={lib.setupApply} />
        <List hasDividers density="compact" header="In this preset">
          {d.items.map((item: any) => (
            <ListItem
              key={item.key}
              label={item.name}
              endContent={
                <Text type="supporting" color="secondary">
                  {item.kindLabel}
                </Text>
              }
            />
          ))}
        </List>
        <Collapsible trigger={`Where it's applied (${d.applied.length})`} defaultIsOpen>
          {d.applied.length ? (
            <List hasDividers density="compact">
              {d.applied.map((setup: any) => (
                <ListItem
                  key={setup.id}
                  startContent={
                    <StatusDot
                      variant={
                        setup.status === "applied"
                          ? "success"
                          : setup.status === "drift"
                            ? "warning"
                            : "neutral"
                      }
                      label={setup.statusLabel}
                    />
                  }
                  label={setup.target}
                  description={`${setup.statusLabel} · updated ${setup.updatedAt} ago`}
                  endContent={
                    <Button
                      label="Review and apply"
                      variant="secondary"
                      size="sm"
                      onClick={setup.onReview}
                    />
                  }
                />
              ))}
            </List>
          ) : (
            <Text type="supporting" color="secondary">
              Not applied to any host yet.
            </Text>
          )}
        </Collapsible>
      </VStack>
    </LayoutContent>
  );
}
