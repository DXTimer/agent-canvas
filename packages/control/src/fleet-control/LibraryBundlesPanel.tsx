import { Plus, Shapes } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { LibrarySetupApplyPanel } from "./LibrarySetupApplyPanel";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function BundleSwatch({ color, size = 14 }: { color: string; size?: number }) {
  return (
    <span
      aria-hidden
      style={{
        display: "inline-block",
        width: size,
        height: size,
        borderRadius: 4,
        background: color,
        flexShrink: 0,
      }}
    />
  );
}

/**
 * Bundles: skills and MCP servers kept together, used in a session or applied
 * to a host in one go. Host setups made without a bundle are listed after them.
 */
export function renderLibraryBundlesPanel(lib: any) {
  return (
    <VStack height="100%" gap={0}>
      <StackItem size="fill" isScrollable>
        <VStack gap={4} padding={4}>
          <Text type="supporting" color="secondary">
            Keep skills and MCP servers that go together in a preset, then use it in a session or
            install it on a host in one step.
          </Text>
          {lib.bundleCards.length ? (
            <List hasDividers density="balanced">
              {lib.bundleCards.map((bundle: any) => (
                <ListItem
                  key={bundle.id}
                  isSelected={bundle.selected}
                  onClick={bundle.onOpen}
                  startContent={<BundleSwatch color={bundle.color} />}
                  label={bundle.name}
                  description={[bundle.countText, bundle.appliedText].filter(Boolean).join(" · ")}
                  endContent={
                    bundle.drifted ? (
                      <Token label="Changed on a host" color="yellow" size="sm" />
                    ) : undefined
                  }
                />
              ))}
            </List>
          ) : (
            <EmptyState
              icon={<Icon icon={Shapes} size="lg" color="secondary" />}
              title="No presets yet"
              description="Group skills and MCP servers you use together. Presets only point at Library items; they never copy files or secrets."
              actions={
                <Button
                  label="New preset"
                  variant="primary"
                  icon={<Icon icon={Plus} size="sm" />}
                  onClick={lib.onNewBundle}
                />
              }
            />
          )}
          {lib.unbundledSetups.length > 0 && (
            <VStack gap={2}>
              <LibrarySetupApplyPanel model={lib.setupApply} />
              <List hasDividers density="balanced" header="Applied without a preset">
                {lib.unbundledSetups.map((setup: any) => (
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
                    label={setup.name}
                    description={`${setup.target} · ${setup.statusLabel} · ${setup.itemNames.join(", ")}`}
                    endContent={
                      <HStack gap={1}>
                        <Button
                          label="Save as preset"
                          variant="ghost"
                          size="sm"
                          onClick={setup.onSaveAsBundle}
                        />
                        <Button
                          label="Review and apply"
                          variant="secondary"
                          size="sm"
                          onClick={setup.onReview}
                        />
                      </HStack>
                    }
                  />
                ))}
              </List>
            </VStack>
          )}
        </VStack>
      </StackItem>
    </VStack>
  );
}
