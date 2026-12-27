import { SkillsManagerView } from "./SkillsManagerView";
import { BookOpen, Plus, Search, X } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Layout, LayoutContent, LayoutHeader } from "@astryxdesign/core/Layout";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import {
  LibraryAddToBundleDialog,
  LibraryMcpProjectDialog,
  LibraryPluginsDialog,
} from "./LibraryDialogs";
import { WorkspaceInspector } from "./WorkspaceInspector";

/* eslint-disable @typescript-eslint/no-explicit-any */

type LibraryViewRenderers = {
  renderSkillsBoard: (lib: any) => any;
  renderSkillDetail: (lib: any) => any;
  renderMcpBoard: (lib: any) => any;
  renderMcpDetail: (lib: any) => any;
  renderBundles: (lib: any) => any;
  renderBundleDetail: (lib: any) => any;
};

/**
 * The Library: skills, MCP servers, and bundles of them. Each tab is a list;
 * an item opens as its own page beside the list, and the tab and item are in
 * the URL so a reload or a link lands on the same place.
 */
export function renderLibraryView(v: any, renderers: LibraryViewRenderers) {
  const lib = v.lib;
  const detail = lib.tabSkills
    ? renderers.renderSkillDetail
    : lib.tabMcp
      ? renderers.renderMcpDetail
      : renderers.renderBundleDetail;
  const board = lib.tabSkills
    ? renderers.renderSkillsBoard
    : lib.tabMcp
      ? renderers.renderMcpBoard
      : renderers.renderBundles;

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader padding={4} hasDivider>
          <VStack gap={3}>
            <HStack gap={3} vAlign="center" wrap="wrap">
              <Icon icon={BookOpen} size="md" color="secondary" />
              <VStack gap={0.5}>
                <Heading level={1}>Library</Heading>
                <Text type="supporting" color="secondary">
                  Skills and MCP servers your agents can use, and presets of them
                </Text>
              </VStack>
              <StackItem size="fill" />
              {!lib.tabSkills && (
                <TextInput
                  label="Search library"
                  isLabelHidden
                  startIcon={<Icon icon={Search} size="sm" />}
                  value={lib.query}
                  onChange={lib.onQueryValue}
                  placeholder="Search library"
                  hasClear
                  width={220}
                />
              )}
              <DropdownMenu
                button={{ label: "More", variant: "ghost" }}
                items={[
                  {
                    label: `Plugins found on your hosts (${lib.pluginCards.length})`,
                    onClick: lib.onOpenPlugins,
                  },
                  ...(!lib.tabSkills
                    ? [{ label: "Bring in from a host (Settings)", onClick: lib.onOpenImport }]
                    : []),
                ]}
                alignment="end"
              />
              {lib.primaryAction && (
                <Button
                  label={lib.primaryAction.label}
                  variant="primary"
                  icon={<Icon icon={Plus} size="sm" />}
                  onClick={lib.primaryAction.onClick}
                />
              )}
            </HStack>
            <TabList
              value={lib.tab}
              onChange={(value) => lib.selectTab(value)}
              size="sm"
              hasDivider={false}
              aria-label="Library sections"
            >
              {lib.tabs.map((tab: any) => (
                <Tab
                  key={tab.value}
                  value={tab.value}
                  label={tab.label}
                  endContent={
                    tab.count == null ? undefined : (
                      <Badge
                        label={String(tab.count)}
                        variant={tab.warning ? "warning" : "neutral"}
                      />
                    )
                  }
                />
              ))}
            </TabList>
          </VStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={0} isScrollable={false}>
          <VStack height="100%" gap={0}>
            {lib.libraryError && (
              <StatusNotice
                source="Library"
                key={lib.libraryError}
                container="section"
                status="error"
                title="Something in the Library didn't work"
                description={lib.libraryError}
                isDismissable
                onDismiss={lib.onDismissError}
              />
            )}
            {lib.notice && (
              <StatusNotice
                source="Library"
                key={lib.notice}
                container="section"
                status="success"
                title={lib.notice}
                isDismissable
                onDismiss={lib.onDismissNotice}
              />
            )}
            <StackItem size="fill">
              <HStack height="100%" gap={0} data-library-tab={lib.tab}>
                <StackItem size="fill">
                  {lib.tabSkills ? (
                    <SkillsManagerView
                      hosts={lib.skillHostOptions ?? []}
                      onChanged={lib.onSkillsManagerChanged}
                    />
                  ) : (
                    board(lib)
                  )}
                </StackItem>
                {!lib.tabSkills && lib.detailOpen && (
                  <WorkspaceInspector
                    id={`library-${lib.tab}`}
                    title={lib.detail?.name ?? "New preset"}
                    onClose={lib.onCloseDetail}
                  >
                    <VStack height="100%" gap={0}>
                      <HStack gap={2} paddingInline={4} paddingBlock={3} vAlign="center">
                        <Heading level={3}>{lib.detail?.name ?? "New preset"}</Heading>
                        <StackItem size="fill" />
                        <IconButton
                          label="Close"
                          variant="ghost"
                          icon={<Icon icon={X} size="sm" />}
                          onClick={lib.onCloseDetail}
                        />
                      </HStack>
                      <StackItem size="fill">{detail(lib)}</StackItem>
                    </VStack>
                  </WorkspaceInspector>
                )}
              </HStack>
            </StackItem>
          </VStack>
          <LibraryPluginsDialog lib={lib} />
          <LibraryAddToBundleDialog model={lib.addToBundle} />
          <LibraryMcpProjectDialog model={lib.mcpProject} />
        </LayoutContent>
      }
    />
  );
}
