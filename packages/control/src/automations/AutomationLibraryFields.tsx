import { useState } from "react";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import type {
  LibraryAssetRef,
  LibraryMcp,
  LibraryManagedSkill,
  LibraryPreset,
  SessionLibraryOverlay,
  RuntimeAdapter,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutHeader, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { BookOpen, Check, Layers, Paperclip, Plug, Plus, TextCursorInput, X } from "lucide-react";
import { providerMarkForKind } from "../ui/ProviderIcon";
import { providerBrandForKind } from "../fleet-control/provider-instance-picker";
import {
  withLibraryOverlayItem,
  withLibraryBundle,
  withoutLibraryOverlayItem,
} from "../fleet-control/library-session-handoff";
import {
  automationLibraryAssets,
  automationLibrarySelection,
  automationBundleIssue,
  sameAutomationAsset,
} from "./automation-library-model";

type LibraryResources = {
  mcps: LibraryMcp[];
  managedSkills: LibraryManagedSkill[];
  presets: LibraryPreset[];
};

export function AutomationLibrarySummary({
  items,
  mcps,
  managedSkills,
  inherited = false,
}: Omit<LibraryResources, "presets"> & { items: LibraryAssetRef[]; inherited?: boolean }) {
  if (!items.length) return null;
  return (
    <List
      header={<Text type="label">{inherited ? "Inherited skills & tools" : "Skills & tools"}</Text>}
      density="compact"
    >
      {items.map((item) => (
        <ListItem
          key={`${item.kind}:${item.assetId}`}
          label={
            (item.kind === "skill" ? managedSkills : mcps).find(
              (asset) => asset.id === item.assetId,
            )?.name ?? item.assetId
          }
          description={item.kind === "skill" ? "Skill" : "MCP server"}
          startContent={
            item.kind === "skill" ? (
              <BookOpen aria-hidden="true" size="1em" />
            ) : (
              <Plug aria-hidden="true" size="1em" />
            )
          }
        />
      ))}
    </List>
  );
}

export function AutomationLibraryFields({
  hostId,
  runtimeAdapter,
  targetLabel,
  value,
  onChange,
  mcps,
  managedSkills,
  presets,
  ensureLibrary,
  reloadLibrary,
  libraryLoading,
  libraryError,
  onManageLibrary,
  onUseSkill,
  disabled,
}: LibraryResources & {
  hostId: string;
  runtimeAdapter: RuntimeAdapter;
  targetLabel: string;
  value?: SessionLibraryOverlay;
  onChange: (value: SessionLibraryOverlay | undefined) => void;
  ensureLibrary: () => void;
  reloadLibrary: () => void;
  libraryLoading: boolean;
  libraryError: string;
  onManageLibrary: () => void;
  onUseSkill: (name: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState("skill");
  const [query, setQuery] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const compact = useMediaQuery("(max-width: 600px)");
  const compactActions = useMediaQuery("(max-width: 1100px)");
  const attached = value?.items ?? [];
  const providerMark = providerMarkForKind(runtimeAdapter);
  const assets = automationLibraryAssets({ hostId, runtimeAdapter, mcps, managedSkills });
  const selected = automationLibrarySelection(attached, assets);
  const hasUnavailable = !libraryLoading && selected.some((asset) => asset.unavailable);
  const matches = (name: string, description: string) =>
    `${name} ${description}`.toLowerCase().includes(query.trim().toLowerCase());
  const rows = assets.filter(
    (asset) => asset.item.kind === tab && matches(asset.name, asset.description),
  );
  const bundles = presets.filter((preset) => matches(preset.name, preset.desc));
  function remove(item: LibraryAssetRef, name: string) {
    onChange(withoutLibraryOverlayItem(value, item) ?? undefined);
    setAnnouncement(`${name} removed.`);
  }
  const openLibrary = () => {
    setOpen(false);
    onManageLibrary();
  };
  return (
    <VStack gap={2}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <StackItem size="fill">
          <Text type="label">Skills & tools</Text>
        </StackItem>
        <Button
          label="Add from Library"
          variant="ghost"
          size="sm"
          icon={<Paperclip />}
          isDisabled={disabled}
          onClick={() => {
            setQuery("");
            setOpen(true);
            ensureLibrary();
          }}
        />
      </HStack>
      <Text type="supporting">
        Available to every fresh run. Add a skill to the instructions when you want the agent to use
        it.
      </Text>
      {hasUnavailable && (
        <Banner
          status="warning"
          title="Review attachments for this target"
          description="Your selections are kept. Remove unavailable items or choose a compatible host and provider before saving."
        />
      )}
      {selected.length > 0 && (
        <List
          density="compact"
          hasDividers
          header={<Text type="supporting">{selected.length} attached</Text>}
        >
          {selected.map((asset) => (
            <ListItem
              key={`${asset.item.kind}:${asset.item.assetId}`}
              label={asset.name}
              startContent={
                asset.item.kind === "skill" ? (
                  <BookOpen aria-hidden="true" size="1em" />
                ) : (
                  <Plug aria-hidden="true" size="1em" />
                )
              }
              description={
                <Text type="supporting">
                  {!libraryLoading && asset.unavailable
                    ? asset.unavailable
                    : asset.item.kind === "skill"
                      ? "Skill"
                      : "MCP server"}
                </Text>
              }
              endContent={
                <HStack gap={1}>
                  {asset.item.kind === "skill" && (
                    <Button
                      label={`Use ${asset.name} in instructions`}
                      size="sm"
                      variant="ghost"
                      icon={compactActions ? <TextCursorInput /> : undefined}
                      isIconOnly={compactActions}
                      tooltip={`Use ${asset.name} in instructions`}
                      isDisabled={disabled || Boolean(asset.unavailable)}
                      onClick={() => onUseSkill(asset.name)}
                    >
                      Use in instructions
                    </Button>
                  )}
                  <Button
                    label={`Remove ${asset.name}`}
                    tooltip={`Remove ${asset.name}`}
                    size="sm"
                    variant="ghost"
                    icon={<X />}
                    isIconOnly
                    isDisabled={disabled}
                    onClick={() => remove(asset.item, asset.name)}
                  />
                </HStack>
              }
            />
          ))}
        </List>
      )}
      <VisuallyHidden>
        <Text role="status">{announcement}</Text>
      </VisuallyHidden>
      <Dialog isOpen={open} onOpenChange={setOpen} width={560} maxHeight="85vh" purpose="info">
        <Layout
          height="fill"
          header={
            <LayoutHeader padding={0}>
              <DialogHeader
                title="Add skills & tools"
                subtitle="Choose once. Available to every fresh run."
                onOpenChange={setOpen}
              />
              <VStack gap={3} padding={4}>
                <TabList layout="fill" value={tab} onChange={setTab}>
                  <Tab value="skill" label="Skills" icon={<BookOpen />} />
                  <Tab value="mcp" label="MCP servers" icon={<Plug />} />
                  <Tab value="bundle" label="Bundles" icon={<Layers />} />
                </TabList>
                <TextInput
                  label="Search Library"
                  isLabelHidden
                  placeholder={
                    tab === "skill"
                      ? "Search skills…"
                      : tab === "mcp"
                        ? "Search MCP servers…"
                        : "Search bundles…"
                  }
                  value={query}
                  onChange={setQuery}
                  hasClear
                  hasAutoFocus
                  onKeyDown={(event) => {
                    // The picker is inside the automation form. Search must never save it.
                    if (event.key === "Enter") event.preventDefault();
                  }}
                />
                <HStack gap={2} vAlign="center">
                  {providerMark && (
                    <Icon
                      icon={providerMark}
                      size="sm"
                      label={providerBrandForKind(runtimeAdapter)}
                    />
                  )}
                  <Text type="supporting">{targetLabel}</Text>
                </HStack>
              </VStack>
            </LayoutHeader>
          }
          footer={
            <LayoutFooter padding={3} hasDivider>
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Button label="Manage Library" variant="ghost" size="sm" onClick={openLibrary} />
                <StackItem size="fill">
                  <Text type="supporting" role="status">
                    {attached.length} attached
                  </Text>
                </StackItem>
                <Button label="Done" variant="primary" onClick={() => setOpen(false)} />
              </HStack>
            </LayoutFooter>
          }
        >
          <LayoutContent padding={4}>
            {libraryLoading ? (
              <Spinner label="Loading Library…" />
            ) : libraryError ? (
              <Banner
                status="error"
                title="Couldn’t load Library"
                description={libraryError}
                endContent={<Button label="Retry" variant="secondary" onClick={reloadLibrary} />}
              />
            ) : (
              <>
                {(tab === "bundle" ? bundles : rows).length === 0 ? (
                  <EmptyState
                    isCompact
                    title={
                      query.trim()
                        ? "No matches"
                        : tab === "skill"
                          ? "No managed skills yet"
                          : tab === "mcp"
                            ? "No MCP servers yet"
                            : "No bundles yet"
                    }
                    description={
                      query.trim()
                        ? "Try another name or clear your search."
                        : tab === "skill"
                          ? "Import a skill into Library to attach it to an automation."
                          : tab === "mcp"
                            ? "Add a server definition in Library, then attach it here."
                            : "Create a bundle in Library to attach several skills and servers together."
                    }
                    actions={
                      <Button
                        label={query.trim() ? "Clear search" : "Manage Library"}
                        variant="secondary"
                        onClick={query.trim() ? () => setQuery("") : openLibrary}
                      />
                    }
                  />
                ) : (
                  <List
                    density="balanced"
                    hasDividers
                    header={
                      <Text type="supporting">
                        {tab === "skill"
                          ? "Managed skills"
                          : tab === "mcp"
                            ? "MCP servers"
                            : "Library bundles"}
                      </Text>
                    }
                  >
                    {tab === "bundle"
                      ? bundles.map((bundle) => {
                          const issue = automationBundleIssue(bundle, assets, runtimeAdapter);
                          const taken =
                            bundle.items.length > 0 &&
                            bundle.items.every((item) =>
                              attached.some((candidate) => sameAutomationAsset(candidate, item)),
                            );
                          const count = bundle.items.filter(
                            (item) =>
                              !attached.some((candidate) => sameAutomationAsset(candidate, item)),
                          ).length;
                          return (
                            <ListItem
                              key={bundle.id}
                              label={bundle.name}
                              startContent={<Layers aria-hidden="true" size="1em" />}
                              description={
                                <Text type="supporting">
                                  {issue ??
                                    (taken
                                      ? "All items attached"
                                      : `${bundle.items.length} items · ${count} to add`)}
                                  {bundle.desc && !issue ? ` · ${bundle.desc}` : ""}
                                </Text>
                              }
                              endContent={
                                <Button
                                  label={`Add ${bundle.name}`}
                                  size="sm"
                                  variant="ghost"
                                  icon={taken ? <Check /> : compact ? <Plus /> : undefined}
                                  isIconOnly={compact}
                                  tooltip={taken ? "All items attached" : `Add ${bundle.name}`}
                                  isDisabled={disabled || taken || Boolean(issue)}
                                  onClick={() => {
                                    onChange(withLibraryBundle(value, bundle));
                                    setAnnouncement(`${bundle.name} attached.`);
                                  }}
                                >
                                  {taken ? "Attached" : "Add"}
                                </Button>
                              }
                            />
                          );
                        })
                      : rows.map((asset) => {
                          const taken = attached.some((item) =>
                            sameAutomationAsset(item, asset.item),
                          );
                          return (
                            <ListItem
                              key={asset.item.assetId}
                              label={asset.name}
                              description={
                                <Text type="supporting">
                                  {asset.unavailable ??
                                    (asset.description ||
                                      (tab === "skill"
                                        ? "Available to Claude and Codex"
                                        : "Available on this host"))}
                                </Text>
                              }
                              startContent={
                                tab === "skill" ? (
                                  <BookOpen aria-hidden="true" size="1em" />
                                ) : (
                                  <Plug aria-hidden="true" size="1em" />
                                )
                              }
                              endContent={
                                <Button
                                  label={`${taken ? "Remove" : "Add"} ${asset.name}`}
                                  variant="ghost"
                                  size="sm"
                                  icon={taken ? <Check /> : compact ? <Plus /> : undefined}
                                  isIconOnly={compact}
                                  tooltip={`${taken ? "Remove" : "Add"} ${asset.name}`}
                                  isDisabled={disabled || (!taken && Boolean(asset.unavailable))}
                                  onClick={() => {
                                    if (taken) remove(asset.item, asset.name);
                                    else {
                                      onChange(withLibraryOverlayItem(value, asset.item));
                                      setAnnouncement(`${asset.name} attached.`);
                                    }
                                  }}
                                >
                                  {taken ? "Attached" : "Add"}
                                </Button>
                              }
                            />
                          );
                        })}
                  </List>
                )}
              </>
            )}
          </LayoutContent>
        </Layout>
      </Dialog>
    </VStack>
  );
}
