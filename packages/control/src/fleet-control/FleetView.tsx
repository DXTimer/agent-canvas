import {
  CirclePlus,
  Edit3,
  Laptop,
  Link2,
  Play,
  RefreshCw,
  RotateCcw,
  ServerCog,
  Settings2,
  TerminalSquare,
} from "lucide-react";

import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutHeader } from "@astryxdesign/core/Layout";
import { Table, proportional, pixel } from "@astryxdesign/core/Table";
import { ProgressBar, type ProgressBarVariant } from "@astryxdesign/core/ProgressBar";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { Token } from "@astryxdesign/core/Token";
import { PreviewEnvironmentsPanel } from "./PreviewEnvironmentsPanel";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderFleetView(v: any) {
  const liveCount = v.machines.filter((machine: any) => machine.status === "live").length;
  const attentionCount = v.machines.filter(
    (machine: any) => machine.status === "flaky" || machine.status === "offline",
  ).length;
  const setupCount = v.machines.filter((machine: any) => machine.status === "new").length;

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider padding={4}>
          <HStack gap={3} wrap="wrap" vAlign="center">
            <Icon icon={ServerCog} size="lg" color="secondary" />
            <VStack gap={0.5}>
              <Heading level={1}>Fleet</Heading>
              <Text type="supporting" color="secondary">
                {v.fleetSummary}
              </Text>
            </VStack>
            <StackItem size="fill" />
            <FleetMetric label="Live" value={liveCount} variant="success" />
            <FleetMetric
              label="Attention"
              value={attentionCount}
              variant={attentionCount ? "warning" : "neutral"}
            />
            <FleetMetric
              label="Setup"
              value={setupCount}
              variant={setupCount ? "accent" : "neutral"}
            />
            <HStack gap={1.5} vAlign="center">
              <StatusDot
                variant={machineStatusVariant(v.daemonPill.status)}
                label={v.daemonPill.label}
                isPulsing={v.daemonPill.status === "live"}
              />
              <Text type="supporting" color="secondary">
                {v.daemonPill.label}
              </Text>
            </HStack>
            <Button
              label="Register machine"
              variant="primary"
              icon={<Icon icon={CirclePlus} size="sm" />}
              onClick={v.openRegister}
            />
          </HStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={4} isScrollable>
          <VStack width="100%" gap={4}>
            <HStack gap={2} wrap="wrap" vAlign="center">
              <Heading level={2}>Machines</Heading>
              <Badge label={String(v.machines.length)} />
              <StackItem size="fill" />
              <Text type="supporting" color="secondary">
                Runtime availability, trust boundaries, and host diagnostics
              </Text>
            </HStack>

            {v.machines.length === 0 ? (
              <EmptyState
                icon={<Icon icon={Laptop} size="lg" color="secondary" />}
                title="No machines registered"
                description="Register this controller or another host to begin managing work across the fleet."
                actions={
                  <Button
                    label="Register machine"
                    variant="primary"
                    icon={<Icon icon={CirclePlus} size="sm" />}
                    onClick={v.openRegister}
                  />
                }
              />
            ) : (
              <Table
                data={v.machines}
                idKey="id"
                density="compact"
                hasHover
                columns={[
                  {
                    key: "name",
                    header: "Host",
                    width: proportional(2),
                    renderCell: (machine: any) => (
                      <VStack gap={1}>
                        <HStack gap={2} vAlign="center">
                          <StatusDot
                            variant={machineStatusVariant(machine.status)}
                            label={machine.statusLabel.toLowerCase()}
                          />
                          <Text weight="semibold">{machine.name}</Text>
                        </HStack>
                        <Text type="supporting" color="secondary">
                          {machine.local ? "This Mac" : machine.addr}
                        </Text>
                      </VStack>
                    ),
                  },
                  {
                    key: "details",
                    header: "Runtime and access",
                    width: proportional(3),
                    renderCell: (machine: any) => (
                      <MachineDetails machine={{ ...machine, showLoad: false }} />
                    ),
                  },
                  {
                    key: "capacity",
                    header: "Capacity",
                    width: proportional(2),
                    renderCell: (machine: any) => (
                      <VStack gap={1}>
                        <Text type="supporting">{machine.sessText}</Text>
                        {machine.showLoad && (
                          <ProgressBar
                            label={`${machine.name} load`}
                            value={Math.round(machine.load * 100)}
                            variant={loadVariant(machine.load)}
                            hasValueLabel
                          />
                        )}
                        <Text type="supporting" color="secondary">
                          {machine.diagnosticText}
                        </Text>
                      </VStack>
                    ),
                  },
                  {
                    key: "actions",
                    header: "Actions",
                    width: pixel(220),
                    renderCell: (machine: any) => <MachineActions machine={machine} />,
                  },
                ]}
              />
            )}

            <PreviewEnvironmentsPanel />
          </VStack>
        </LayoutContent>
      }
    />
  );
}

function MachineDetails({ machine }: { machine: any }) {
  return (
    <VStack gap={2} paddingBlock={1}>
      <HStack gap={1.5} wrap="wrap" vAlign="center">
        <Text type="supporting" color="secondary">
          {machine.addr}
        </Text>
        <Text type="supporting" color="disabled">
          ·
        </Text>
        <Text type="supporting" color="secondary">
          {machine.os}
        </Text>
        <Text type="supporting" color="disabled">
          ·
        </Text>
        <Tooltip content={machine.releaseTitle} placement="below" alignment="start">
          <Text type="supporting" color="secondary">
            Daemon {machine.releaseText}
          </Text>
        </Tooltip>
        {machine.showUpdate && <Badge variant="warning" label="Update available" />}
      </HStack>

      <HStack gap={1} wrap="wrap" vAlign="center">
        {machine.tools.map((tool: any) => (
          <Token
            key={tool.name}
            label={tool.name}
            size="sm"
            color={tool.enabled ? toolTokenColor(tool.name) : "gray"}
            isDisabled={!tool.enabled}
            description={
              tool.enabled
                ? `${tool.name} is installed and allowed`
                : tool.on
                  ? `${tool.name} is installed but not allowed`
                  : `${tool.name} is unavailable`
            }
            icon={<Icon icon={TerminalSquare} size="sm" />}
          />
        ))}
        {machine.trustBadges.map((badge: any, index: number) => (
          <Badge
            key={`${badge.label}-${index}`}
            variant={
              badge.label === "read-only" || badge.label === "terminal off" ? "warning" : "blue"
            }
            label={badge.label}
          />
        ))}
      </HStack>

      {machine.showLoad && (
        <VStack gap={1}>
          <ProgressBar
            label={`${machine.name} load`}
            value={Math.round(machine.load * 100)}
            variant={loadVariant(machine.load)}
            hasValueLabel
          />
          <HStack gap={2} wrap="wrap" vAlign="center">
            <Text type="supporting" color="secondary" hasTabularNumbers>
              {machine.sessText}
            </Text>
            {machine.diagnosticText && (
              <Text type="supporting" color="disabled">
                {machine.diagnosticText}
              </Text>
            )}
          </HStack>
        </VStack>
      )}

      {machine.showHint && (
        <HStack gap={1.5} vAlign="center">
          <StatusDot variant={machineStatusVariant(machine.status)} label={machine.hint} />
          <Text type="supporting" color="secondary">
            {machine.hint}
          </Text>
        </HStack>
      )}
    </VStack>
  );
}

function MachineActions({ machine }: { machine: any }) {
  return (
    <HStack gap={1.5} wrap="wrap" vAlign="center">
      {machine.showEdit && (
        <Button
          label="Edit"
          variant="ghost"
          size="sm"
          icon={<Icon icon={Edit3} size="sm" />}
          onClick={machine.edit}
        />
      )}
      {machine.showPair && (
        <Button
          label="Pair"
          variant="secondary"
          size="sm"
          icon={<Icon icon={Link2} size="sm" />}
          onClick={machine.manualPair}
        />
      )}
      {machine.showUpdate && (
        <Button
          label={machine.updateLabel}
          variant="secondary"
          size="sm"
          icon={<Icon icon={RefreshCw} size="sm" />}
          onClick={machine.update}
        />
      )}
      {machine.showRestartDaemon && (
        <Button
          label="Restart daemon"
          variant="ghost"
          size="sm"
          icon={<Icon icon={RotateCcw} size="sm" />}
          tooltip="Restart the remote Agent Canvas daemon"
          onClick={machine.restartDaemon}
        />
      )}
      <Button
        label={machine.btnLabel}
        variant={machine.status === "new" ? "primary" : "secondary"}
        size="sm"
        icon={
          <Icon
            icon={
              machine.status === "offline" ? RefreshCw : machine.status === "new" ? Settings2 : Play
            }
            size="sm"
          />
        }
        onClick={machine.action}
      />
    </HStack>
  );
}

function FleetMetric({
  label,
  value,
  variant,
}: {
  label: string;
  value: number;
  variant: "neutral" | "success" | "warning" | "accent";
}) {
  return (
    <VStack gap={0} hAlign="end">
      <HStack gap={1} vAlign="center">
        {variant !== "neutral" && (
          <StatusDot variant={variant} label={label} isPulsing={variant === "success"} />
        )}
        <Text type="label" weight="semibold" hasTabularNumbers>
          {value}
        </Text>
      </HStack>
      <Text type="supporting" color="secondary">
        {label}
      </Text>
    </VStack>
  );
}

function machineStatusVariant(status: string): StatusDotVariant {
  if (status === "live") return "success";
  if (status === "flaky") return "warning";
  if (status === "offline") return "error";
  return "neutral";
}

function loadVariant(load: number): ProgressBarVariant {
  if (load > 0.8) return "error";
  if (load > 0.55) return "warning";
  return "success";
}

function toolTokenColor(name: string): "green" | "orange" | "blue" | "purple" {
  if (name === "codex") return "green";
  if (name === "claude") return "orange";
  if (name === "gemini") return "blue";
  return "purple";
}
