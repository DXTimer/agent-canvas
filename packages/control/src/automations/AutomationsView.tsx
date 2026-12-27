import { StatusNotice } from "../status/StatusCenter";
import { useCallback, useEffect, useState } from "react";
import type { AutomationDefinition, AutomationRun } from "@agent-canvas/shared";
import { Plus, Timer } from "lucide-react";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Icon } from "@astryxdesign/core/Icon";
import {
  Layout,
  LayoutContent,
  LayoutFooter,
  LayoutHeader,
  LayoutPanel,
} from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { AutomationForm, type AutomationFormResources } from "./AutomationForm";
import { AutomationInspector } from "./AutomationInspector";
import { automationDateLabel, automationScheduleLabel } from "./automation-presentation";
import { automationClient } from "../data/client-automations";
import { providerMarkForKind } from "../ui/ProviderIcon";
import { providerBrandForKind } from "../fleet-control/provider-instance-picker";

export { automationScheduleLabel } from "./automation-presentation";

export function AutomationsView({
  resources,
  heartbeatSessionId,
  onHeartbeatConsumed,
  onOpenSession,
}: {
  resources: AutomationFormResources;
  heartbeatSessionId?: string;
  onHeartbeatConsumed: () => void;
  onOpenSession: (id: string) => void;
}) {
  // Existing navigation is 280px; a 380px inspector leaves usable rows at 1024px.
  const narrow = useMediaQuery("(max-width: 950px)");
  const mobile = useMediaQuery("(max-width: 600px)");
  const [automations, setAutomations] = useState<AutomationDefinition[]>([]);
  const [selected, setSelected] = useState<string>();
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [creating, setCreating] = useState(Boolean(heartbeatSessionId));
  const [editing, setEditing] = useState<AutomationDefinition>();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [runsLoading, setRunsLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [failures, setFailures] = useState<string[]>([]);
  const definition = automations.find((automation) => automation.id === selected);
  const refresh = useCallback(async () => {
    const response = await automationClient.list();
    setAutomations(response.automations);
    setLoadError("");
    setFailures(
      response.failures?.map(
        (failure) =>
          `${resources.hosts.find((host) => host.id === failure.hostId)?.name ?? failure.hostId}: ${failure.error}`,
      ) ?? [],
    );
  }, [resources.hosts]);
  useEffect(() => {
    let disposed = false;
    const load = async () => {
      try {
        if (!disposed) await refresh();
      } catch (error) {
        if (!disposed) setLoadError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [refresh]);
  useEffect(() => {
    if (heartbeatSessionId) {
      setCreating(true);
      setSelected(undefined);
      setEditing(undefined);
    }
  }, [heartbeatSessionId]);
  const historyId = definition?.id;
  const historyHost = definition?.hostId;
  useEffect(() => {
    let disposed = false;
    setRuns([]);
    setError("");
    setHistoryError("");
    if (!historyId || !historyHost) {
      setRunsLoading(false);
      return;
    }
    setRunsLoading(true);
    const load = async () => {
      try {
        const response = await automationClient.history({ id: historyId, hostId: historyHost });
        if (!disposed) {
          setRuns(response.runs);
          setHistoryError("");
        }
      } catch (error) {
        if (!disposed) setHistoryError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!disposed) setRunsLoading(false);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [historyId, historyHost]);
  const cancelForm = () => {
    setCreating(false);
    setEditing(undefined);
    onHeartbeatConsumed();
  };
  const newAutomation = () => {
    onHeartbeatConsumed();
    setCreating(true);
    setEditing(undefined);
    setError("");
  };
  async function action(action: "pause" | "resume" | "complete" | "run" | "remove") {
    if (!definition || busy) return;
    setBusy(true);
    setError("");
    try {
      await automationClient.action(definition, action);
      if (action === "remove") {
        setSelected(undefined);
        setDeleting(false);
      }
      await refresh();
      const response = action === "remove" ? undefined : await automationClient.history(definition);
      if (response) setRuns(response.runs);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  if (creating || editing)
    return (
      <AutomationForm
        key={
          creating ? `new:${heartbeatSessionId ?? "job"}` : `${editing!.id}:${editing!.revision}`
        }
        resources={resources}
        definition={editing}
        heartbeatSessionId={creating ? heartbeatSessionId : undefined}
        onCancel={cancelForm}
        onSave={async (host, input) => {
          const response = editing
            ? await automationClient.edit(editing, input)
            : await automationClient.create(host, input);
          setAutomations((previous) => [
            response.automation,
            ...previous.filter((automation) => automation.id !== response.automation.id),
          ]);
          setSelected(response.automation.id);
          cancelForm();
          // Saving has succeeded; a failed list refresh must not invite a duplicate creation.
          void refresh().catch((error) => setLoadError(String(error)));
        }}
      />
    );
  const detail = definition ? (
    <AutomationInspector
      definition={definition}
      resources={resources}
      runs={runs}
      loading={runsLoading}
      busy={busy}
      error={error || historyError}
      onClose={() => setSelected(undefined)}
      onEdit={() => setEditing(definition)}
      onOpenSession={onOpenSession}
      onAction={(requested) =>
        requested === "remove" ? setDeleting(true) : void action(requested)
      }
    />
  ) : null;
  return (
    <>
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider padding={4}>
            <HStack gap={3} vAlign="center" wrap="wrap">
              <StackItem size="fill">
                <VStack gap={1}>
                  <Heading level={1}>Automations</Heading>
                  <Text type="supporting">
                    Fresh jobs and conversation heartbeats, on your schedule.
                  </Text>
                </VStack>
              </StackItem>
              <Button
                label="New automation"
                icon={<Plus />}
                variant="primary"
                onClick={newAutomation}
                isDisabled={busy}
              />
            </HStack>
          </LayoutHeader>
        }
        end={
          detail && !narrow ? (
            <LayoutPanel
              width={380}
              padding={0}
              isScrollable={false}
              hasDivider
              label="Automation details"
            >
              {detail}
            </LayoutPanel>
          ) : undefined
        }
      >
        <LayoutContent padding={0}>
          {loadError && (
            <StatusNotice
              source="Automations"
              status="error"
              title="Automations could not load"
              description={loadError}
              endContent={
                <Button
                  label="Retry"
                  variant="secondary"
                  onClick={() => void refresh().catch((error) => setLoadError(String(error)))}
                />
              }
            />
          )}
          {failures.map((failure) => (
            <StatusNotice
              key={failure}
              source="Automations"
              status="warning"
              title="Partial automation result"
              description={failure}
            />
          ))}
          {loading ? (
            <VStack padding={6}>
              <Text role="status" color="secondary">
                Loading automations…
              </Text>
            </VStack>
          ) : !automations.length && !loadError ? (
            <VStack gap={4} padding={6} hAlign="center">
              <Timer aria-hidden="true" size="2em" />
              <Heading level={2}>Make time for the work that repeats</Heading>
              <Text color="secondary" justify="center">
                Start a fresh job on a schedule, or give an existing conversation a heartbeat.
              </Text>
              <Text type="supporting">The owning host keeps it running with Canvas closed.</Text>
              <Button
                label="Create your first automation"
                icon={<Plus />}
                variant="secondary"
                onClick={newAutomation}
              />
            </VStack>
          ) : (
            automations.length > 0 && (
              <List
                density="spacious"
                hasDividers
                header={
                  <HStack gap={2} vAlign="center" padding={4}>
                    <StackItem size="fill">
                      <Text type="label">All automations · {automations.length}</Text>
                    </StackItem>
                    <Text type="supporting">Next run</Text>
                  </HStack>
                }
              >
                {automations.map((automation) => {
                  const target = automation.target;
                  const runtimeAdapter =
                    target.kind === "job"
                      ? target.runtimeAdapter
                      : resources.sessions.find((session) => session.id === target.sessionId)
                          ?.runtimeAdapter;
                  const providerMark = providerMarkForKind(runtimeAdapter);
                  return (
                    <ListItem
                      key={automation.id}
                      label={automation.name}
                      startContent={
                        providerMark && runtimeAdapter ? (
                          <Icon
                            icon={providerMark}
                            size="lg"
                            label={providerBrandForKind(runtimeAdapter)}
                          />
                        ) : undefined
                      }
                      isSelected={selected === automation.id}
                      isDisabled={busy}
                      onClick={() => {
                        setSelected(automation.id);
                        setError("");
                        onHeartbeatConsumed();
                      }}
                      description={
                        <VStack gap={1}>
                          <Text type="supporting" maxLines={2}>
                            {automationScheduleLabel(automation)}
                          </Text>
                          <Text type="supporting" maxLines={1}>
                            {automation.target.kind === "job" ? "Fresh job" : "Heartbeat"} ·{" "}
                            {resources.hosts.find((host) => host.id === automation.hostId)?.name ??
                              automation.hostId}
                          </Text>
                        </VStack>
                      }
                      endContent={
                        <VStack gap={2} hAlign="end">
                          <Text type="supporting">
                            {automation.status !== "active"
                              ? "—"
                              : automation.nextRunAt
                                ? automationDateLabel(
                                    automation.nextRunAt,
                                    "timezone" in automation.schedule
                                      ? automation.schedule.timezone
                                      : undefined,
                                  )
                                : "No future run"}
                          </Text>
                          <HStack gap={2} vAlign="center">
                            <StatusDot
                              variant={automation.status === "active" ? "success" : "neutral"}
                              label={automation.status}
                            />
                            <Text type="supporting">
                              {automation.status === "active"
                                ? "Active"
                                : automation.status === "paused"
                                  ? "Paused"
                                  : "Completed"}
                            </Text>
                          </HStack>
                        </VStack>
                      }
                    />
                  );
                })}
              </List>
            )
          )}
        </LayoutContent>
      </Layout>
      <Dialog
        isOpen={Boolean(detail && narrow) && !deleting}
        padding={0}
        variant={mobile ? "fullscreen" : "standard"}
        aria-label={definition?.name ?? "Automation details"}
        onOpenChange={(open) => {
          if (!open && !deleting) setSelected(undefined);
        }}
        width={380}
      >
        {detail}
      </Dialog>
      <Dialog padding={4} isOpen={deleting} onOpenChange={setDeleting} width={420}>
        <Layout
          header={<DialogHeader title="Delete automation?" onOpenChange={setDeleting} />}
          footer={
            <LayoutFooter>
              <HStack gap={2} paddingBlock={2} justify="end">
                <Button
                  label="Keep automation"
                  variant="secondary"
                  onClick={() => setDeleting(false)}
                  isDisabled={busy}
                />
                <Button
                  label="Delete automation"
                  variant="destructive"
                  onClick={() => void action("remove")}
                  isLoading={busy}
                />
              </HStack>
            </LayoutFooter>
          }
        >
          <LayoutContent style={{ paddingBlock: "var(--spacing-3)" }}>
            <VStack gap={3}>
              <Text>
                “{definition?.name}” and its run records will be deleted. Existing conversations and
                active turns are kept.
              </Text>
              {error && <Text role="alert">{error}</Text>}
            </VStack>
          </LayoutContent>
        </Layout>
      </Dialog>
    </>
  );
}
