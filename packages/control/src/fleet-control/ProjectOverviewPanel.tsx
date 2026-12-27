import { CircleDot, GitBranch, GitCommit, Play, Plus, Server } from "lucide-react";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { Grid } from "@astryxdesign/core/Grid";
import { Icon } from "@astryxdesign/core/Icon";
import { LayoutContent } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

type ProjectOverviewPanelOptions = {
  ov: any;
};

export function ProjectOverviewPanel({ ov }: ProjectOverviewPanelOptions) {
  return (
    <LayoutContent padding={5} isScrollable>
      <VStack width="100%" maxWidth={1120} gap={6}>
        <Grid columns={{ minWidth: 160, max: 4, repeat: "fit" }} gap={4}>
          <ProjectMetric value={ov.statMachines} label="Machines" />
          <ProjectMetric
            value={ov.statActive}
            label="Active sessions"
            isAccent={ov.statActive > 0}
          />
          <ProjectMetric value={ov.statWorktrees} label="Worktrees" />
          <ProjectMetric
            value={ov.statSync}
            label="Uncommitted"
            status={ov.statSync > 0 ? "warning" : "success"}
          />
        </Grid>

        <VStack gap={3}>
          <HStack gap={2} vAlign="center">
            <Heading level={2}>Across the fleet</Heading>
            <Text type="supporting" color="secondary">
              {ov.deployments.length} deployment{ov.deployments.length === 1 ? "" : "s"}
            </Text>
          </HStack>
          <Divider />
          <VStack gap={0}>
            {ov.deployments.map((deployment: any, index: number) => (
              <VStack
                key={`${deployment.machine}-${deployment.path}-${index}`}
                gap={3}
                paddingBlock={4}
              >
                <HStack gap={2} vAlign="center">
                  <StatusDot
                    variant={machineStatusVariant(deployment.machineStatus)}
                    label={`${deployment.machine} · ${deployment.statusLabel}`}
                    isPulsing={deployment.machineStatus === "live"}
                  />
                  <Heading level={3}>{deployment.machine}</Heading>
                  <Text type="supporting" color="secondary">
                    {deployment.statusLabel.toLowerCase()}
                  </Text>
                  <StackItem size="fill" />
                  <Text type="supporting" color="disabled">
                    synced {deployment.synced}
                  </Text>
                </HStack>

                <HStack gap={1.5} wrap="wrap" vAlign="center">
                  <Token label={deployment.path} size="sm" color="gray" />
                  <Token
                    label={deployment.branch}
                    size="sm"
                    icon={<Icon icon={GitBranch} size="sm" />}
                  />
                  <Token
                    label={deployment.commit}
                    size="sm"
                    icon={<Icon icon={GitCommit} size="sm" />}
                  />
                  <HStack gap={1} vAlign="center">
                    <StatusDot
                      variant={deployment.dirty ? "warning" : "success"}
                      label={deployment.dirtyLabel}
                    />
                    <Text type="supporting" color="secondary">
                      {deployment.dirtyLabel}
                    </Text>
                  </HStack>
                  {deployment.hasWorktrees && (
                    <Text type="supporting" color="secondary">
                      {deployment.worktreeText}
                    </Text>
                  )}
                </HStack>

                <HStack gap={1.5} wrap="wrap" vAlign="center">
                  {deployment.hasSessions ? (
                    deployment.sessions.map((session: any, sessionIndex: number) => (
                      <Button
                        key={`${session.name}-${sessionIndex}`}
                        label={session.name}
                        variant="secondary"
                        size="sm"
                        icon={<Icon icon={CircleDot} size="sm" />}
                        onClick={session.onOpen}
                      />
                    ))
                  ) : (
                    <Text type="supporting" color="disabled">
                      No active sessions
                    </Text>
                  )}
                  <StackItem size="fill" />
                  <Button
                    label="Start session here"
                    variant="ghost"
                    size="sm"
                    icon={<Icon icon={Play} size="sm" />}
                    onClick={deployment.onNew}
                  />
                </HStack>
                {index < ov.deployments.length - 1 && <Divider />}
              </VStack>
            ))}
            {!ov.deployments.length && (
              <VStack gap={1} padding={6} hAlign="center" role="status">
                <Icon icon={Server} size="lg" color="secondary" />
                <Text type="label" weight="semibold">
                  This project is not deployed yet
                </Text>
                <Text type="supporting" color="secondary" justify="center">
                  Set it up on an available machine to start sessions.
                </Text>
              </VStack>
            )}
          </VStack>
        </VStack>

        {ov.hasUnset && (
          <VStack gap={3}>
            <HStack gap={2} vAlign="center">
              <Heading level={2}>Available machines</Heading>
              <Text type="supporting" color="secondary">
                Not set up for this project
              </Text>
            </HStack>
            {ov.setupError && (
              <Banner status="error" title="Project setup failed" description={ov.setupError} />
            )}
            <List hasDividers density="balanced">
              {ov.unset.map((machine: any, index: number) => (
                <ListItem
                  key={`${machine.machine}-${index}`}
                  startContent={
                    <StatusDot
                      variant={machine.setupDisabled ? "neutral" : "success"}
                      label={machine.machine}
                    />
                  }
                  label={machine.machine}
                  description={
                    machine.setupDisabled ? machine.setupTitle : "Ready for project setup"
                  }
                  endContent={
                    <Button
                      label={machine.setupLabel}
                      variant="secondary"
                      size="sm"
                      icon={<Icon icon={Plus} size="sm" />}
                      isDisabled={machine.setupDisabled}
                      tooltip={machine.setupTitle}
                      onClick={machine.onSetup}
                    />
                  }
                />
              ))}
            </List>
          </VStack>
        )}
      </VStack>
    </LayoutContent>
  );
}

function ProjectMetric({
  value,
  label,
  isAccent = false,
  status,
}: {
  value: any;
  label: string;
  isAccent?: boolean;
  status?: StatusDotVariant;
}) {
  return (
    <VStack gap={1}>
      <Text type="display-3" color={isAccent ? "accent" : "primary"} hasTabularNumbers>
        {value}
      </Text>
      <HStack gap={1} vAlign="center">
        {status && <StatusDot variant={status} label={label} />}
        <Text type="supporting" color="secondary">
          {label}
        </Text>
      </HStack>
    </VStack>
  );
}

function machineStatusVariant(status: string): StatusDotVariant {
  if (status === "live") return "success";
  if (status === "flaky") return "warning";
  if (status === "offline") return "error";
  return "neutral";
}
