import type { AutomationDefinition, AutomationRun } from "@agent-canvas/shared";
import { MoreHorizontal, Pause, Play, Pencil, X } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Layout, LayoutContent, LayoutHeader } from "@astryxdesign/core/Layout";
import { Divider } from "@astryxdesign/core/Divider";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Table, proportional } from "@astryxdesign/core/Table";
import { Heading, Text } from "@astryxdesign/core/Text";
import type { AutomationFormResources } from "./AutomationForm";
import { AutomationLibrarySummary } from "./AutomationLibraryFields";
import { RUNTIME_MODE_COPY } from "../fleet-control/runtime-mode-copy";
import { providerMarkForKind } from "../ui/ProviderIcon";
import { providerBrandForKind } from "../fleet-control/provider-instance-picker";
import {
  automationDateLabel,
  automationRunDescription,
  automationRunPresentation,
  automationScheduleLabel,
} from "./automation-presentation";

export function AutomationInspector({
  definition,
  resources,
  runs,
  loading,
  busy,
  error,
  onAction,
  onEdit,
  onClose,
  onOpenSession,
}: {
  definition: AutomationDefinition;
  resources: AutomationFormResources;
  runs: AutomationRun[];
  loading: boolean;
  busy: boolean;
  error: string;
  onAction: (action: "pause" | "resume" | "complete" | "run" | "remove") => void;
  onEdit: () => void;
  onClose: () => void;
  onOpenSession: (id: string) => void;
}) {
  const target = definition.target;
  const host =
    resources.hosts.find((host) => host.id === definition.hostId)?.name ?? definition.hostId;
  const session =
    target.kind === "heartbeat"
      ? resources.sessions.find((session) => session.id === target.sessionId)
      : undefined;
  const context = resources.contexts.find(
    (context) => context.id === (target.kind === "job" ? target.contextId : session?.contextId),
  );
  const profile =
    target.kind === "job"
      ? resources.instances.find(
          (instance) =>
            instance.id === target.providerInstanceId && instance.hostId === definition.hostId,
        )
      : undefined;
  const completed = definition.status === "completed";
  const runtimeAdapter = target.kind === "job" ? target.runtimeAdapter : session?.runtimeAdapter;
  const providerMark = providerMarkForKind(runtimeAdapter);
  const timezone = "timezone" in definition.schedule ? definition.schedule.timezone : undefined;
  const presentation = (run: AutomationRun) =>
    automationRunPresentation(
      run,
      (resources.sessions.find((session) => session.id === run.sessionId)?.runtimeSummary
        ?.pendingInteractionCount ?? 0) > 0,
    );
  const latest = runs[0];
  const latestState = latest ? presentation(latest) : undefined;
  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader padding={4} hasDivider>
          <VStack gap={3}>
            <HStack gap={2} vAlign="start">
              <StackItem size="fill">
                <VStack gap={2}>
                  <Text type="supporting">
                    {target.kind === "job" ? "Fresh job" : "Conversation heartbeat"}
                  </Text>
                  <Heading level={2} style={{ overflowWrap: "anywhere" }}>
                    {definition.name}
                  </Heading>
                  <HStack gap={2} vAlign="center">
                    <StatusDot
                      variant={definition.status === "active" ? "success" : "neutral"}
                      label={definition.status}
                    />
                    <Text type="supporting">
                      {definition.status === "active"
                        ? "Active"
                        : completed
                          ? "Completed"
                          : "Paused"}{" "}
                      · {host}
                    </Text>
                  </HStack>
                </VStack>
              </StackItem>
              <Button
                label="Close details"
                icon={<X />}
                isIconOnly
                variant="ghost"
                onClick={onClose}
              />
            </HStack>
            {definition.pauseReason && <Text role="status">{definition.pauseReason}</Text>}
            <HStack gap={1} wrap="wrap">
              <Button
                label="Run now"
                icon={<Play />}
                variant="secondary"
                isDisabled={busy || completed}
                onClick={() => onAction("run")}
              />
              <Button
                label={definition.status === "paused" ? "Resume" : "Pause"}
                icon={definition.status === "paused" ? <Play /> : <Pause />}
                variant="ghost"
                isDisabled={busy || completed}
                onClick={() => onAction(definition.status === "paused" ? "resume" : "pause")}
              />
              <Button
                label="Edit"
                icon={<Pencil />}
                variant="ghost"
                isDisabled={busy || completed}
                onClick={onEdit}
              />
              <DropdownMenu
                hasChevron={false}
                alignment="end"
                menuWidth={200}
                button={{
                  label: "More actions",
                  icon: <MoreHorizontal />,
                  isIconOnly: true,
                  variant: "ghost",
                  isDisabled: busy,
                }}
                items={[
                  {
                    label: "Complete automation",
                    isDisabled: completed,
                    onClick: () => onAction("complete"),
                  },
                  { type: "divider" },
                  { label: "Delete automation…", onClick: () => onAction("remove") },
                ]}
              />
            </HStack>
            {error && <Text role="alert">{error}</Text>}
          </VStack>
        </LayoutHeader>
      }
    >
      <LayoutContent padding={4}>
        <VStack gap={4}>
          {latest && latestState && (
            <VStack gap={2} aria-live="polite">
              <Text type="supporting">
                Latest run · {automationDateLabel(latest.dueAt, timezone)}
              </Text>
              <HStack gap={2} vAlign="center">
                <StatusDot variant={latestState.variant} label={latestState.label} />
                <Text type="label">{latestState.label}</Text>
              </HStack>
              {automationRunDescription(latest) && (
                <Text type="supporting">{automationRunDescription(latest)}</Text>
              )}
            </VStack>
          )}

          <VStack gap={2}>
            <Text type="label">Schedule</Text>
            <Text type="supporting">{automationScheduleLabel(definition)}</Text>
            <Text>
              {definition.status === "paused"
                ? "Scheduled runs paused"
                : completed
                  ? "No further runs"
                  : definition.nextRunAt
                    ? `Next · ${automationDateLabel(definition.nextRunAt, timezone)}`
                    : "No future occurrence"}
            </Text>
          </VStack>
          <VStack gap={2}>
            <Text type="label">
              {target.kind === "job" ? "Workspace and agent" : "Conversation"}
            </Text>
            <HStack gap={2} vAlign="center">
              {providerMark && runtimeAdapter && (
                <Icon icon={providerMark} size="md" label={providerBrandForKind(runtimeAdapter)} />
              )}
              <Text>
                {target.kind === "job"
                  ? (profile?.label ?? "Provider unavailable")
                  : (session?.title ?? "Conversation unavailable")}
              </Text>
            </HStack>
            <Text type="supporting" style={{ overflowWrap: "anywhere" }}>
              {context?.label ?? "Workspace unavailable"}
              {target.kind === "job" && target.workspace === "worktree"
                ? " · New worktree each run"
                : ""}
            </Text>
            {target.kind === "heartbeat" && (
              <Button
                label="Open conversation"
                size="sm"
                variant="ghost"
                onClick={() => onOpenSession(target.sessionId)}
              />
            )}
          </VStack>
          <Collapsible trigger="Instructions" defaultIsOpen={false}>
            <Text display="block" style={{ whiteSpace: "pre-wrap" }}>
              {definition.prompt}
            </Text>
          </Collapsible>
          <AutomationLibrarySummary
            items={
              (target.kind === "job" ? target.launchOptions : session?.launchOptions)
                ?.libraryOverlay?.items ?? []
            }
            mcps={resources.mcps}
            managedSkills={resources.managedSkills}
            inherited={target.kind === "heartbeat"}
          />
          <Collapsible trigger="Execution settings" defaultIsOpen={false}>
            <VStack gap={2}>
              <Text type="supporting">Runs on {host}, even with Canvas closed.</Text>
              <Text type="supporting" style={{ overflowWrap: "anywhere" }}>
                {context?.path ?? "Workspace unavailable"}
              </Text>
              {target.kind === "job" ? (
                <>
                  <Text type="supporting">
                    Model: {target.launchOptions?.model ?? "Profile default"}
                  </Text>
                  <Text type="supporting">
                    Permissions:{" "}
                    {
                      RUNTIME_MODE_COPY[target.launchOptions?.runtimeMode ?? "approval-required"]
                        .label
                    }
                  </Text>
                  {target.workspace === "worktree" && (
                    <Text type="supporting">
                      Base: {target.baseRef ?? "Project default branch"} ·{" "}
                      {target.cleanup === "retain"
                        ? "Keep worktrees"
                        : "Clean successful unchanged worktrees"}
                    </Text>
                  )}
                </>
              ) : (
                <Text type="supporting">
                  Uses the conversation’s agent settings and permissions. Waits through active
                  turns, approvals and questions.
                </Text>
              )}
              <Text type="supporting">
                {definition.missedRuns?.policy === "latest"
                  ? `Catch up latest within ${definition.missedRuns.graceMinutes ?? 30} minutes`
                  : "Missed runs skipped"}
              </Text>
              <Text type="supporting">
                Dispatch attempts: {definition.starts}
                {definition.maxStarts ? ` / ${definition.maxStarts}` : " · No limit"}
              </Text>
              {definition.expiresAt && (
                <Text type="supporting">Expires: {automationDateLabel(definition.expiresAt)}</Text>
              )}
              <Text type="supporting">
                {definition.notifications === "failures"
                  ? "Notify for failures and attention only"
                  : "Notify for results and attention"}
              </Text>
              {definition.precheck && (
                <>
                  <Text type="label">
                    Precheck · {definition.precheck.timeoutSeconds ?? 30}s timeout
                  </Text>
                  <Text
                    type="code"
                    display="block"
                    style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                  >
                    {definition.precheck.command}
                  </Text>
                </>
              )}
            </VStack>
          </Collapsible>
          <Divider />
          <Heading level={3}>Run history</Heading>
          {loading ? (
            <Text type="supporting" role="status">
              Loading runs…
            </Text>
          ) : !runs.length ? (
            <VStack gap={2}>
              <Text color="secondary">No runs yet.</Text>
              <Text type="supporting">
                Your first result will appear here. Run now tests the same settings without changing
                the schedule.
              </Text>
            </VStack>
          ) : (
            <Table
              data={runs}
              idKey="id"
              density="balanced"
              columns={[
                {
                  key: "state",
                  header: "Result",
                  width: proportional(1),
                  renderCell: (run) => {
                    const state = presentation(run);
                    return (
                      <VStack gap={2}>
                        <HStack gap={2} vAlign="center" wrap="wrap">
                          <StatusDot variant={state.variant} label={state.label} />
                          <Text type="label">{state.label}</Text>
                          <Text type="supporting">{automationDateLabel(run.dueAt, timezone)}</Text>
                        </HStack>
                        {automationRunDescription(run) && (
                          <Text type="supporting">{automationRunDescription(run)}</Text>
                        )}
                        {run.state === "queued" && run.definition.target.kind === "heartbeat" && (
                          <Text type="supporting">
                            Waiting for the active turn, approval or question to finish.
                          </Text>
                        )}
                        {run.sessionId && (
                          <Button
                            label="Open conversation"
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenSession(run.sessionId!)}
                          />
                        )}
                        <Collapsible trigger="Run details" defaultIsOpen={false}>
                          <VStack gap={2}>
                            <Text type="supporting">
                              {run.source === "manual" ? "Manual run" : "Scheduled run"} · Settings
                              revision {run.revision}
                            </Text>
                            <Text type="supporting">{automationScheduleLabel(run.definition)}</Text>
                            <Text
                              type="code"
                              display="block"
                              style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                            >
                              {run.definition.prompt}
                            </Text>
                            {run.execution && (
                              <Text type="supporting" style={{ overflowWrap: "anywhere" }}>
                                {resources.instances.find(
                                  (instance) =>
                                    instance.id === run.execution!.providerInstanceId &&
                                    instance.hostId === run.hostId,
                                )?.label ?? run.execution.runtimeAdapter}
                                {" · "}
                                {resources.contexts.find(
                                  (context) => context.id === run.execution!.contextId,
                                )?.path ?? "Workspace unavailable"}
                              </Text>
                            )}
                            {run.definition.precheck && (
                              <Text
                                type="code"
                                display="block"
                                style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                              >
                                {run.definition.precheck.command}
                              </Text>
                            )}
                            {run.precheck && (
                              <>
                                <Text type="supporting">
                                  Precheck exit: {run.precheck.exitCode ?? "terminated"}
                                  {run.precheck.timedOut ? " · Timed out" : ""}
                                </Text>
                                <Text
                                  type="code"
                                  display="block"
                                  style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                                >
                                  {[run.precheck.stdout, run.precheck.stderr]
                                    .filter(Boolean)
                                    .join("\n") || "No output"}
                                </Text>
                              </>
                            )}
                            {run.cleanup && (
                              <Text type="supporting">
                                Workspace: {run.cleanup.state}
                                {run.cleanup.reason ? ` · ${run.cleanup.reason}` : ""}
                              </Text>
                            )}
                          </VStack>
                        </Collapsible>
                      </VStack>
                    );
                  },
                },
              ]}
            />
          )}
        </VStack>
      </LayoutContent>
    </Layout>
  );
}
