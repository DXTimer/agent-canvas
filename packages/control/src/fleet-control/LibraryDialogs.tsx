import { Boxes, Plus } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

function Swatch({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      style={{
        display: "inline-block",
        width: 12,
        height: 12,
        borderRadius: 4,
        background: color,
        flexShrink: 0,
      }}
    />
  );
}

/** Plugins discovered on hosts: read-only, for reference. */
export function LibraryPluginsDialog({ lib }: { lib: any }) {
  if (!lib.pluginsOpen) return null;
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && lib.onClosePlugins()}
      width={560}
      maxHeight="80vh"
      purpose="info"
    >
      <Layout
        height="fill"
        header={
          <DialogHeader
            title="Plugins found on your hosts"
            subtitle="Presets your agents installed themselves. Their skills and MCP servers also appear in their own tabs."
            onOpenChange={(open) => !open && lib.onClosePlugins()}
          />
        }
        content={
          <LayoutContent padding={4}>
            {lib.pluginCards.length ? (
              <List hasDividers density="balanced">
                {lib.pluginCards.map((plugin: any) => (
                  <ListItem
                    key={plugin.id}
                    startContent={<Icon icon={Boxes} size="md" color="secondary" />}
                    label={plugin.name}
                    description={
                      <VStack gap={1}>
                        <Text type="supporting" color="secondary" maxLines={2}>
                          {plugin.desc}
                        </Text>
                        <HStack gap={1} wrap="wrap">
                          {plugin.skillNames.map((name: string) => (
                            <Token key={`skill-${name}`} label={name} size="sm" />
                          ))}
                          {plugin.mcpNames.map((name: string) => (
                            <Token key={`mcp-${name}`} label={name} color="blue" size="sm" />
                          ))}
                        </HStack>
                      </VStack>
                    }
                    endContent={
                      <Text type="supporting" color="secondary">
                        {plugin.installed ? "Installed" : "Not installed"}
                      </Text>
                    }
                  />
                ))}
              </List>
            ) : (
              <EmptyState
                isCompact
                icon={<Icon icon={Boxes} size="lg" color="secondary" />}
                title="No plugins found"
                description="Plugins installed on your hosts appear here."
              />
            )}
          </LayoutContent>
        }
      />
    </Dialog>
  );
}

/** "Add to bundle…": pick a bundle, or start a new one with this item. */
export function LibraryAddToBundleDialog({ model }: { model: any }) {
  if (!model.open) return null;
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && model.onClose()}
      width={420}
      maxHeight="70vh"
      purpose="form"
    >
      <Layout
        height="fill"
        header={
          <DialogHeader
            title="Add to preset"
            subtitle={`Put ${model.name} in a preset you can reuse.`}
            onOpenChange={(open) => !open && model.onClose()}
          />
        }
        content={
          <LayoutContent padding={4}>
            {model.options.length ? (
              <List hasDividers density="compact" header="Presets">
                {model.options.map((option: any) => (
                  <ListItem
                    key={option.id}
                    startContent={<Swatch color={option.color} />}
                    label={option.name}
                    endContent={
                      option.contains ? (
                        <Text type="supporting" color="secondary">
                          Already in it
                        </Text>
                      ) : undefined
                    }
                    onClick={option.contains ? undefined : option.onPick}
                  />
                ))}
              </List>
            ) : (
              <Text type="supporting" color="secondary">
                You have no presets yet.
              </Text>
            )}
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2}>
              <StackItem size="fill" />
              <Button label="Cancel" variant="ghost" onClick={model.onClose} />
              <Button
                label="New preset with it"
                variant="secondary"
                icon={<Icon icon={Plus} size="sm" />}
                onClick={model.onNew}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}

/** "Add to project…" for an MCP server: one agent, one project. */
export function LibraryMcpProjectDialog({ model }: { model: any }) {
  if (!model.open) return null;
  return (
    <Dialog isOpen onOpenChange={(open) => !open && model.onClose()} width={440} purpose="form">
      <Layout
        height="fill"
        header={
          <DialogHeader
            title={`Add ${model.name} to a project`}
            subtitle="Agents started in that project get this MCP server."
            onOpenChange={(open) => !open && model.onClose()}
          />
        }
        content={
          <LayoutContent padding={4}>
            <VStack gap={4}>
              {model.projects.length ? (
                <Selector
                  label="Project"
                  value={model.projectId}
                  options={model.projects.map((project: any) => ({
                    value: project.id,
                    label: project.label,
                  }))}
                  onChange={model.onProjectValue}
                  width="100%"
                />
              ) : (
                <Text type="supporting" color="secondary">
                  No projects are set up on your hosts yet.
                </Text>
              )}
              <SegmentedControl
                label="Agent"
                value={model.harness}
                onChange={(value) => model.onHarnessValue(value)}
              >
                <SegmentedControlItem value="claude" label="Claude Code" />
                <SegmentedControlItem value="codex" label="Codex" />
              </SegmentedControl>
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2}>
              <StackItem size="fill" />
              <Button label="Cancel" variant="ghost" onClick={model.onClose} />
              <Button
                label="Add to project"
                variant="primary"
                isDisabled={!model.projects.length}
                onClick={model.onSubmit}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
