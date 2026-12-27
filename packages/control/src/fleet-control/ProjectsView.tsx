import { useState } from "react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { FolderGit2, GitBranch, Plus } from "lucide-react";

import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutHeader } from "@astryxdesign/core/Layout";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { ProjectOverviewPanel } from "./ProjectOverviewPanel";
import { ProjectsSidebar } from "./ProjectsSidebar";

/* eslint-disable @typescript-eslint/no-explicit-any */

type ProjectsViewOptions = {
  v: any;
  renderSecrets: (v: any) => any;
};

export function renderProjectsView(options: ProjectsViewOptions) {
  return <ProjectsView {...options} />;
}

function ProjectsView({ v, renderSecrets }: ProjectsViewOptions) {
  const [browsing, setBrowsing] = useState(false);
  const ov = v.ov;
  const currentTab = ov.tabSecrets ? "secrets" : "overview";

  return (
    <>
      <Dialog isOpen={browsing} onOpenChange={setBrowsing} width={400} maxHeight="85vh">
        <DialogHeader title="Projects" onOpenChange={setBrowsing} />
        <ProjectsSidebar
          v={{
            ...v,
            openAddProject: () => {
              setBrowsing(false);
              v.openAddProject();
            },
            projectList: v.projectList.map((project: any) => ({
              ...project,
              onSelect: () => {
                project.onSelect();
                setBrowsing(false);
              },
            })),
          }}
        />
      </Dialog>
      <Layout
        height="fill"
        header={
          <LayoutHeader padding={0}>
            <VStack gap={3} paddingInline={4} paddingBlock={3}>
              <HStack gap={3} vAlign="center" wrap="wrap">
                <Icon icon={FolderGit2} size="lg" color="secondary" />
                <VStack gap={0.5}>
                  <HStack gap={1.5} wrap="wrap" vAlign="center">
                    <Heading level={1}>{ov.name}</Heading>
                    <Token label={ov.branch} size="sm" icon={<Icon icon={GitBranch} size="sm" />} />
                  </HStack>
                  <Text type="supporting" color="secondary" maxLines={1}>
                    {ov.repo}
                  </Text>
                </VStack>
                <StackItem size="fill" />
                <Button label="Browse projects" variant="ghost" onClick={() => setBrowsing(true)} />
                <Button label="Add project" variant="secondary" onClick={v.openAddProject} />
                <Button
                  label={ov.setupLabel}
                  variant="secondary"
                  size="md"
                  icon={<Icon icon={Plus} size="sm" />}
                  isLoading={ov.setupBusy}
                  isDisabled={ov.setupDisabled}
                  tooltip={ov.setupTitle}
                  onClick={ov.onSetup}
                />
              </HStack>
              <TabList
                value={currentTab}
                onChange={(tab) => (tab === "secrets" ? ov.goSecrets() : ov.goOverview())}
                size="sm"
                hasDivider
              >
                <Tab value="overview" label="Overview" />
                <Tab
                  value="secrets"
                  label="Secrets"
                  endContent={
                    <HStack gap={1} vAlign="center">
                      <Badge label={String(ov.secCount)} />
                    </HStack>
                  }
                />
              </TabList>
            </VStack>
          </LayoutHeader>
        }
        content={
          ov.tabOverview ? (
            <ProjectOverviewPanel ov={ov} />
          ) : (
            <LayoutContent padding={0} isScrollable={false}>
              <VStack height="100%" gap={0}>
                {renderSecrets(v)}
              </VStack>
            </LayoutContent>
          )
        }
      />
    </>
  );
}
