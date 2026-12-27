import { LaunchCodingComposer } from "./LaunchCodingComposer";
import { CodingConversationColumn } from "./CodingConversationColumn";
import {
  Bot,
  ChevronDown,
  FolderGit2,
  GitBranch,
  Laptop,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  SquarePen,
} from "lucide-react";

import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@astryxdesign/core/DropdownMenu";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { Heading, Text } from "@astryxdesign/core/Text";
import { MONO } from "../ui/fonts";
import { ChromeMark, providerMarkForKind } from "../ui/ProviderIcon";
import {
  ComposerSourcesDrawer,
  ComposerSourcesProvider,
  useComposerSourcesAttachItem,
} from "./ComposerSources";
import type { SessionComposerLaunchRenderModel } from "./session-composer-model";

/* eslint-disable @typescript-eslint/no-explicit-any */

// Permission mode is the composer's one genuinely dangerous control, so each
// step gets its own glyph instead of every mode sharing a single shield.
const runtimeModeIcons: Record<string, typeof ShieldCheck> = {
  "approval-required": ShieldCheck,
  "auto-accept-edits": SquarePen,
  auto: ShieldQuestion,
  "full-access": ShieldAlert,
};

export function renderComposeView(v: any) {
  return (
    // Frame: shared 768px column; top-aligned content can grow without clipping
    // its heading when launch history is taller than the viewport.
    <VStack width="100%" paddingInline={4} paddingBlock={10}>
      <CodingConversationColumn gap={6}>
        <VStack gap={2}>
          <Heading level={1}>What do you want to work on?</Heading>
          <Text type="body" color="secondary">
            Choose a project and agent, then describe the work.
          </Text>
        </VStack>

        {v.sourceContext && (
          <Banner
            status={v.sourceContext.hasWarnings ? "warning" : "info"}
            title={`Canvas context · ${v.sourceContext.nodeCount} node${v.sourceContext.nodeCount === 1 ? "" : "s"}`}
            description={
              v.sourceContext.hasWarnings
                ? v.sourceContext.warnings.join(" · ")
                : v.sourceContext.hasPinnedSource
                  ? "Source revision pinned for this session."
                  : "Canvas lineage will be included in the session."
            }
            isDismissable
            onDismiss={v.sourceContext.onClear}
          />
        )}

        {v.wtProvisioning && (
          <Banner
            status="warning"
            title="Worktree setup required"
            description={v.wtProvisioning.message}
            endContent={
              <Button
                label="Configure wt"
                size="sm"
                variant="secondary"
                onClick={v.wtProvisioning.configure}
              />
            }
          />
        )}

        <ComposerSourcesProvider {...v.sources}>
          <LaunchComposer v={v} />
        </ComposerSourcesProvider>

        {v.runtimeModeWarning && (
          <Banner
            status="error"
            title="Runtime mode unavailable"
            description={v.runtimeModeWarning}
          />
        )}

        <SessionLaunchQueue
          operations={(v.launchOperations ?? []).filter(
            (operation: SessionComposerLaunchRenderModel) =>
              !["ready", "canceled"].includes(operation.phase),
          )}
        />
        {(v.launchOperations ?? []).some((operation: SessionComposerLaunchRenderModel) =>
          ["ready", "canceled"].includes(operation.phase),
        ) && (
          <Collapsible trigger="Recent launches" defaultIsOpen={false}>
            <SessionLaunchQueue
              operations={v.launchOperations.filter((operation: SessionComposerLaunchRenderModel) =>
                ["ready", "canceled"].includes(operation.phase),
              )}
            />
          </Collapsible>
        )}
      </CodingConversationColumn>
    </VStack>
  );
}

/**
 * The launch composer. Where the work runs (machine, project, profile) sits
 * above the input; how it runs (permissions, worktree, Chrome) sits on the
 * toolbar as controls that always show their current state. Nothing that
 * changes per task hides behind an overflow menu.
 */
function LaunchComposer({ v }: { v: any }) {
  const sourcesItem = useComposerSourcesAttachItem();
  const runtimeModeIcon = v.runtimeModeSupported
    ? (runtimeModeIcons[v.runtimeMode] ?? ShieldCheck)
    : ShieldAlert;
  return (
    <LaunchCodingComposer
      v={v}
      drawer={<ComposerSourcesDrawer />}
      attachItems={[sourcesItem]}
      footerActions={
        <HStack gap={2} wrap="wrap" vAlign="center">
          <Button
            label={v.cHost}
            variant="ghost"
            size="sm"
            icon={<Icon icon={Laptop} size="sm" />}
            endContent={<Icon icon={ChevronDown} size="sm" />}
            onClick={v.menu.toggleHost}
          />
          <Button
            label={v.cProject}
            variant="ghost"
            size="sm"
            icon={<Icon icon={FolderGit2} size="sm" />}
            endContent={<Icon icon={ChevronDown} size="sm" />}
            isDisabled={v.projectDisabled}
            tooltip={v.projectDisabled ? "Select a machine first" : undefined}
            onClick={v.menu.toggleProject}
          />
          {!v.composeProviders?.length && (
            <Button
              label={v.cProfileLabel}
              variant="ghost"
              size="sm"
              icon={<Icon icon={providerMarkForKind(v.cProfileKind) ?? Bot} size="sm" />}
              endContent={<Icon icon={ChevronDown} size="sm" />}
              tooltip={v.cProfileTooltip}
              onClick={v.menu.toggleTool}
            />
          )}
        </HStack>
      }
      toolbar={
        <>
          {v.runtimeModeVisible && (
            // Permission mode is the composer's one expensive-if-wrong control:
            // its tone escalates with the mode, and picking one shows what each
            // mode still asks about instead of cycling blind through four states.
            <DropdownMenu
              button={{
                label: v.runtimeModeLabel,
                tooltip: `Permissions: ${v.runtimeModeTitle}`,
                icon: <Icon icon={runtimeModeIcon} size="sm" />,
                variant: "ghost",
                size: "sm",
                isIconOnly: true,
                style: {
                  color: `var(--color-text-${runtimeModeTextTone[v.runtimeModeTone as string] ?? "secondary"})`,
                },
              }}
              placement="above"
              menuWidth={300}
            >
              <DropdownMenuRadioGroup
                label="Permissions"
                value={v.runtimeMode}
                onChange={(mode: string) => v.setRuntimeMode(mode)}
              >
                {v.runtimeModeOptions.map((option: any) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                    label={option.label}
                    description={option.description}
                    icon={<Icon icon={runtimeModeIcons[option.value] ?? ShieldCheck} size="sm" />}
                  />
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenu>
          )}
          <ToggleButton
            label="Worktree"
            tooltip={
              v.worktree
                ? "Worktree on: this session gets an isolated copy of the repository"
                : "Worktree off: the session works in the project checkout"
            }
            icon={<Icon icon={GitBranch} size="sm" />}
            isIconOnly
            size="sm"
            isPressed={v.worktree}
            onPressedChange={() => v.toggleWorktree()}
          />
          {v.chromeVisible && (
            <ToggleButton
              label="Chrome"
              tooltip={
                v.chrome
                  ? "Chrome on: the agent can use the connected browser"
                  : "Chrome off: turn on to let the agent use the connected browser"
              }
              icon={<Icon icon={ChromeMark} size="sm" />}
              isIconOnly
              size="sm"
              isPressed={v.chrome}
              onPressedChange={() => v.toggleClaudeChrome()}
              style={v.chrome ? undefined : { opacity: 0.55 }}
            />
          )}
        </>
      }
    />
  );
}

// Token colors for the permission tone. The chip is a ghost button so it sits
// quietly in the toolbar; its text color carries the escalation instead.
const runtimeModeTextTone: Record<string, string> = {
  gray: "secondary",
  green: "success",
  blue: "accent",
  red: "error",
};

const launchPhaseLabels: Record<SessionComposerLaunchRenderModel["phase"], string> = {
  queued: "Queued",
  resolving_context: "Resolving context",
  naming_session: "Naming session",
  provisioning_worktree: "Provisioning worktree",
  starting_runtime: "Starting runtime",
  ready: "Ready",
  failed: "Failed",
  canceling: "Canceling",
  canceled: "Canceled",
};

function launchPhaseVariant(phase: SessionComposerLaunchRenderModel["phase"]): StatusDotVariant {
  if (phase === "ready") return "success";
  if (phase === "failed") return "error";
  if (phase === "queued" || phase === "canceling") return "warning";
  if (phase === "canceled") return "neutral";
  return "accent";
}

function launchStatusDescription(operation: SessionComposerLaunchRenderModel) {
  return [
    launchPhaseLabels[operation.phase],
    operation.message,
    operation.queuePosition !== undefined ? `Queue position ${operation.queuePosition}` : undefined,
    operation.attempt > 1 ? `Attempt ${operation.attempt}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function SessionLaunchQueue({
  operations,
}: {
  operations: SessionComposerLaunchRenderModel[];
}) {
  if (operations.length === 0) return null;

  return (
    <List
      header="Session launch queue"
      density="compact"
      hasDividers
      style={{ maxHeight: "calc(var(--spacing-12) * 8)", overflowY: "auto" }}
    >
      {operations.map((operation) => {
        const phaseLabel = launchPhaseLabels[operation.phase];
        const phaseVariant = launchPhaseVariant(operation.phase);
        const isActive = !["queued", "ready", "failed", "canceled"].includes(operation.phase);
        return (
          <ListItem
            key={operation.operationId}
            label={`${operation.hostLabel} · ${operation.projectLabel}`}
            startContent={
              <StatusDot variant={phaseVariant} label={phaseLabel} isPulsing={isActive} />
            }
            description={
              <VStack gap={0.5}>
                <Text type="supporting" maxLines={1}>
                  {operation.prompt}
                </Text>
                <Text type="supporting" color="secondary">
                  {launchStatusDescription(operation)}
                </Text>
                {/*
                  Rendered on `error` rather than on phase === "failed": a
                  cancel whose cleanup fails also carries detail worth reading.
                  Monospace + pre-wrap because this is verbatim setup stderr,
                  and it scrolls in its own bounded box so a 20-line excerpt
                  cannot push the rest of the queue off screen.
                */}
                {operation.error && (
                  <Collapsible trigger="Setup error details" defaultIsOpen={false}>
                    <Text
                      type="supporting"
                      color="secondary"
                      style={{
                        whiteSpace: "pre-wrap",
                        fontFamily: MONO,
                        maxHeight: "calc(var(--spacing-12) * 4)",
                        overflowY: "auto",
                      }}
                    >
                      {operation.error}
                    </Text>
                  </Collapsible>
                )}
                {operation.actionError && (
                  <HStack gap={1} vAlign="center">
                    <StatusDot variant="error" label="Launch action failed" />
                    <Text type="supporting">{operation.actionError}</Text>
                  </HStack>
                )}
              </VStack>
            }
            endContent={
              <HStack gap={1} vAlign="center">
                {operation.open && (
                  <Button
                    label="Open"
                    aria-label={`Open ${operation.projectLabel} session on ${operation.hostLabel}`}
                    size="sm"
                    variant="secondary"
                    onClick={operation.open}
                  />
                )}
                {operation.cancelable && (
                  <Button
                    label="Cancel"
                    aria-label={`Cancel ${operation.projectLabel} launch on ${operation.hostLabel}`}
                    size="sm"
                    variant="ghost"
                    isLoading={operation.actionPending}
                    onClick={operation.cancel}
                  />
                )}
                {operation.retryable && (
                  <Button
                    label="Retry"
                    aria-label={`Retry ${operation.projectLabel} launch on ${operation.hostLabel}`}
                    size="sm"
                    variant="secondary"
                    icon={<Icon icon={RotateCw} size="sm" />}
                    isLoading={operation.actionPending}
                    onClick={operation.retry}
                  />
                )}
              </HStack>
            }
          />
        );
      })}
    </List>
  );
}
