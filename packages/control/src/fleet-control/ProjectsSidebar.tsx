import { FolderGit2, Plus } from "lucide-react";

import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { LayoutPanel } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";

/* eslint-disable @typescript-eslint/no-explicit-any */

type ProjectsSidebarOptions = {
  v: any;
};

export function ProjectsSidebar({ v }: ProjectsSidebarOptions) {
  return (
    <LayoutPanel
      width="100%"
      padding={0}
      hasDivider
      isScrollable={false}
      role="complementary"
      label="Projects"
    >
      <VStack height="100%" gap={0}>
        <HStack gap={2} padding={3} vAlign="center">
          <Text type="label" weight="semibold">
            Projects
          </Text>
          <Badge label={String(v.projectCount)} />
          <StackItem size="fill" />
          <Button
            label="Add"
            variant="primary"
            size="sm"
            icon={<Icon icon={Plus} size="sm" />}
            onClick={v.openAddProject}
          />
        </HStack>
        <StackItem size="fill" isScrollable>
          <VStack padding={2} gap={1}>
            <List density="compact">
              {v.projectList.map((project: any, index: number) => (
                <ListItem
                  key={project.id || project.name || index}
                  isSelected={project.selected}
                  onClick={project.onSelect}
                  startContent={<Icon icon={FolderGit2} size="md" color="secondary" />}
                  label={
                    <HStack gap={1.5} vAlign="center">
                      <Text type="body" weight="medium" maxLines={1}>
                        {project.name}
                      </Text>
                      {project.hasActive && <Badge variant="blue" label={project.activeText} />}
                    </HStack>
                  }
                  description={
                    <VStack gap={1}>
                      <Text type="supporting" color="secondary" maxLines={1}>
                        {project.repo}
                      </Text>
                      <HStack gap={1} vAlign="center">
                        {project.dots.map((deployment: any, deploymentIndex: number) => (
                          <StatusDot
                            key={`${deployment.machine}-${deploymentIndex}`}
                            variant={machineStatusVariant(deployment.status)}
                            label={`${deployment.machine} · ${deployment.status}`}
                            tooltip={`${deployment.machine} · ${deployment.status}`}
                          />
                        ))}
                        <Text type="supporting" color="disabled">
                          {project.spread}
                        </Text>
                      </HStack>
                    </VStack>
                  }
                />
              ))}
            </List>
            {!v.projectList.length && (
              <VStack gap={1} padding={5} hAlign="center" role="status">
                <Text type="label" weight="semibold">
                  No projects yet
                </Text>
                <Text type="supporting" color="secondary" justify="center">
                  Add a repository to begin.
                </Text>
              </VStack>
            )}
          </VStack>
        </StackItem>
      </VStack>
    </LayoutPanel>
  );
}

function machineStatusVariant(status: string): StatusDotVariant {
  if (status === "live") return "success";
  if (status === "flaky") return "warning";
  if (status === "offline") return "error";
  return "neutral";
}
