import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Clock3, Laptop } from "lucide-react";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import type {
  AutomationDefinition,
  AutomationInput,
  AutomationSchedule,
  FilesystemContextRecord,
  HostRecord,
  ProviderInstanceRecord,
  SessionRecord,
  SessionLaunchOptions,
  AutomationInputOptions,
  LibraryMcp,
  LibraryManagedSkill,
  LibraryPreset,
} from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { DateTimeInput, type ISODateTimeString } from "@astryxdesign/core/DateTimeInput";
import { TimeInput } from "@astryxdesign/core/TimeInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Icon } from "@astryxdesign/core/Icon";
import {
  Layout,
  LayoutContent,
  LayoutHeader,
  LayoutPanel,
  LayoutFooter,
} from "@astryxdesign/core/Layout";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Heading, Text } from "@astryxdesign/core/Text";
import { AutomationProviderFields } from "./AutomationProviderFields";
import { AutomationLibraryFields, AutomationLibrarySummary } from "./AutomationLibraryFields";
import {
  automationLibraryAssets,
  automationLibrarySelection,
  automationOptionsForTargetChange,
  automationSkillInstruction,
} from "./automation-library-model";
import { automationSchedulePreview } from "./automation-presentation";
import { providerMarkForKind } from "../ui/ProviderIcon";
import { providerBrandForKind } from "../fleet-control/provider-instance-picker";
import type { ComponentProps, CSSProperties } from "react";

export type AutomationFormResources = {
  hosts: HostRecord[];
  contexts: FilesystemContextRecord[];
  instances: ProviderInstanceRecord[];
  sessions: SessionRecord[];
  mcps: LibraryMcp[];
  managedSkills: LibraryManagedSkill[];
  presets: LibraryPreset[];
  ensureLibrary: () => void;
  reloadLibrary: () => void;
  libraryLoading: boolean;
  libraryError: string;
  onManageLibrary: () => void;
};
export function AutomationForm({
  resources,
  definition,
  heartbeatSessionId,
  onSave,
  onCancel,
}: {
  resources: AutomationFormResources;
  definition?: AutomationDefinition;
  heartbeatSessionId?: string;
  onSave: (hostId: string, input: AutomationInput) => Promise<void>;
  onCancel: () => void;
}) {
  const { hosts, contexts, instances, sessions } = resources;
  const stacked = useMediaQuery("(max-width: 1000px)");
  const target = definition?.target;
  const initialSession = sessions.find(
    (session) =>
      session.id === (target?.kind === "heartbeat" ? target.sessionId : heartbeatSessionId),
  );
  const [kind, setKind] = useState(target?.kind ?? (heartbeatSessionId ? "heartbeat" : "job"));
  const [hostId, setHostId] = useState(
    definition?.hostId ??
      initialSession?.hostId ??
      hosts.find((h) => h.reachableVia === "local")?.id ??
      hosts[0]?.id ??
      "",
  );
  const [sessionId, setSessionId] = useState(
    target?.kind === "heartbeat" ? target.sessionId : (initialSession?.id ?? ""),
  );
  const [contextId, setContextId] = useState(
    target?.kind === "job"
      ? target.contextId
      : (contexts.find((c) => c.hostId === hostId)?.id ?? ""),
  );
  const [instanceId, setInstanceId] = useState(
    target?.kind === "job"
      ? target.providerInstanceId
      : (instances.find(
          (i) =>
            i.hostId === hostId &&
            i.enabled &&
            ["claude-sdk", "codex-app-server"].includes(i.transport),
        )?.id ?? ""),
  );
  const [launchOptions, setLaunchOptions] = useState<SessionLaunchOptions>(
    target?.kind === "job" ? (target.launchOptions ?? {}) : {},
  );
  const [inputOptions, setInputOptions] = useState<AutomationInputOptions>(
    target?.kind === "job" ? (target.inputOptions ?? {}) : {},
  );
  const [worktree, setWorktree] = useState(
    target?.kind === "job" && target.workspace === "worktree",
  );
  const [baseRef, setBaseRef] = useState(target?.kind === "job" ? (target.baseRef ?? "") : "");
  const [cleanup, setCleanup] = useState(target?.kind !== "job" || target.cleanup !== "retain");
  const [name, setName] = useState(
    definition?.name ?? (initialSession ? `Heartbeat · ${initialSession.title}` : ""),
  );
  const [prompt, setPrompt] = useState(definition?.prompt ?? "");
  const instructionsRef = useRef<HTMLTextAreaElement>(null);
  const [cadence, setCadence] = useState<AutomationSchedule["kind"]>(
    definition?.schedule.kind ?? "interval",
  );
  const schedule = definition?.schedule;
  const [minutes, setMinutes] = useState(
    String(schedule?.kind === "interval" ? schedule.everyMs / 60_000 : 60),
  );
  const [time, setTime] = useState(schedule && "time" in schedule ? schedule.time : "09:00");
  const [timezone, setTimezone] = useState(
    schedule && "timezone" in schedule
      ? schedule.timezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [weekday, setWeekday] = useState(
    String(schedule?.kind === "weekly" ? schedule.dayOfWeek : 1),
  );
  const [at, setAt] = useState(schedule?.kind === "once" ? localDateTime(schedule.at) : "");
  const [cron, setCron] = useState(schedule?.kind === "cron" ? schedule.expression : "0 9 * * 1-5");
  const [command, setCommand] = useState(definition?.precheck?.command ?? "");
  const [timeout, setTimeout] = useState(String(definition?.precheck?.timeoutSeconds ?? 30));
  const [catchup, setCatchup] = useState(definition?.missedRuns?.policy === "latest");
  const [grace, setGrace] = useState(String(definition?.missedRuns?.graceMinutes ?? 30));
  const [maxStarts, setMaxStarts] = useState(String(definition?.maxStarts ?? ""));
  const [expiry, setExpiry] = useState(
    definition?.expiresAt ? localDateTime(definition.expiresAt) : "",
  );
  const [failuresOnly, setFailuresOnly] = useState(definition?.notifications === "failures");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [leavingForLibrary, setLeavingForLibrary] = useState(false);
  const [now, setNow] = useState(Date.now);
  const instance = instances.find((i) => i.id === instanceId && i.hostId === hostId);
  const selectedSession = sessions.find((s) => s.id === sessionId);
  const sessionMark = providerMarkForKind(selectedSession?.runtimeAdapter);
  const hostOptions = hosts.map((h) => ({ value: h.id, label: h.name }));
  const hostContexts = contexts.filter((c) => c.hostId === hostId);
  const hostInstances = instances.filter(
    (i) =>
      i.hostId === hostId && i.enabled && ["claude-sdk", "codex-app-server"].includes(i.transport),
  );
  const hostSessions = sessions.filter(
    (s) =>
      s.hostId === hostId &&
      s.adapterSessionId &&
      ["claude-sdk", "codex-app-server"].includes(s.transport ?? ""),
  );
  const disabled = busy || definition?.status === "completed";
  const fields = JSON.stringify({
    kind,
    hostId,
    sessionId,
    contextId,
    instanceId,
    launchOptions,
    inputOptions,
    worktree,
    baseRef,
    cleanup,
    name,
    prompt,
    cadence,
    minutes,
    time,
    timezone,
    weekday,
    at,
    cron,
    command,
    timeout,
    catchup,
    grace,
    maxStarts,
    expiry,
    failuresOnly,
  });
  const [initialFields] = useState(fields);
  const dirty = fields !== initialFields;
  useEffect(() => setError(""), [fields]);
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(tick);
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const protect = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [dirty]);
  function buildSchedule(): AutomationSchedule {
    return cadence === "interval"
      ? { kind: cadence, everyMs: Number(minutes) * 60_000 }
      : cadence === "once"
        ? { kind: cadence, at: at ? new Date(at).toISOString() : "" }
        : cadence === "cron"
          ? { kind: cadence, expression: cron, timezone }
          : cadence === "weekly"
            ? { kind: cadence, time, timezone, dayOfWeek: Number(weekday) }
            : { kind: cadence, time, timezone };
  }
  const previewSchedule = buildSchedule();
  if (previewSchedule.kind === "interval") {
    previewSchedule.anchorAt = definition?.createdAt ?? new Date(now).toISOString();
  }
  const preview = automationSchedulePreview(previewSchedule, now);
  const owner = hosts.find((host) => host.id === hostId)?.name ?? "selected host";
  const boundHeartbeat = Boolean(definition) || Boolean(heartbeatSessionId);
  const cancel = () => {
    setLeavingForLibrary(false);
    if (dirty) setDiscarding(true);
    else onCancel();
  };
  const manageLibrary = () => {
    if (!dirty) resources.onManageLibrary();
    else {
      setLeavingForLibrary(true);
      setDiscarding(true);
    }
  };
  async function submit(afterSave?: () => void) {
    if (busy) return;
    setAttempted(true);
    setBusy(true);
    setError("");
    try {
      if (!name.trim() || !prompt.trim())
        throw new Error("Add a name and instructions before saving.");
      if (preview.error) throw new Error(preview.error);
      const schedule = buildSchedule();
      if (kind === "job" && (!instance || !hostInstances.some((i) => i.id === instance.id)))
        throw new Error("Choose a provider profile on the owning host.");
      if (kind === "job" && !hostContexts.some((c) => c.id === contextId))
        throw new Error("Choose a workspace on the owning host.");
      if (kind === "job" && launchOptions.libraryOverlay?.items.length) {
        if (resources.libraryLoading || resources.libraryError)
          throw new Error(
            "Load Library before saving your attachments. Open Add from Library to retry.",
          );
        const assets = automationLibraryAssets({
          hostId,
          runtimeAdapter: instance!.kind,
          mcps: resources.mcps,
          managedSkills: resources.managedSkills,
        });
        const unavailable = automationLibrarySelection(
          launchOptions.libraryOverlay.items,
          assets,
        ).find((asset) => asset.unavailable);
        if (unavailable) throw new Error(`${unavailable.name}: ${unavailable.unavailable}`);
      }
      if (kind === "heartbeat" && !sessionId) throw new Error("Choose an existing conversation.");
      await onSave(hostId, {
        name: name.trim(),
        prompt,
        schedule,
        target:
          kind === "heartbeat"
            ? { kind, sessionId }
            : {
                kind,
                contextId,
                providerInstanceId: instanceId,
                runtimeAdapter: instance!.kind as "claude-code" | "codex-cli",
                launchOptions,
                inputOptions,
                workspace: worktree ? "worktree" : "existing",
                ...(worktree
                  ? { baseRef: baseRef || undefined, cleanup: cleanup ? "unchanged" : "retain" }
                  : {}),
              },
        ...(command.trim() ? { precheck: { command, timeoutSeconds: Number(timeout) } } : {}),
        missedRuns: { policy: catchup ? "latest" : "skip", graceMinutes: Number(grace) },
        ...(maxStarts ? { maxStarts: Number(maxStarts) } : {}),
        ...(expiry ? { expiresAt: new Date(expiry).toISOString() } : {}),
        notifications: failuresOnly ? "failures" : "results",
      });
      afterSave?.();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const repeatPicker = (
    <Selector
      label="Repeat"
      value={cadence}
      options={[
        { value: "interval", label: "Every interval" },
        { value: "daily", label: "Daily" },
        { value: "weekdays", label: "Weekdays" },
        { value: "weekly", label: "Weekly" },
        { value: "once", label: "Once" },
        { value: "cron", label: "Custom cron" },
      ]}
      onChange={(value) => setCadence(value as typeof cadence)}
      isDisabled={disabled}
    />
  );
  const timePicker = (
    <TimeInput
      label="At"
      width="100%"
      value={(time || undefined) as ComponentProps<typeof TimeInput>["value"]}
      onChange={(value) => setTime(value ?? "")}
      hourFormat="24h"
      isDisabled={disabled}
    />
  );
  const pairedRepeat = cadence === "interval" || cadence === "daily" || cadence === "weekdays";
  const attachmentCount =
    (kind === "job" ? launchOptions : selectedSession?.launchOptions)?.libraryOverlay?.items
      .length ?? 0;
  const instructions = (
    <VStack gap={6} padding={stacked ? 4 : 6}>
      <VStack gap={4}>
        <TextInput
          label="Name"
          placeholder="Give this automation a name"
          value={name}
          onChange={setName}
          size="lg"
          style={
            {
              "--text-body-size": "var(--text-heading-1-size)",
              "--text-body-weight": "var(--text-heading-1-weight)",
              paddingBlock: "var(--spacing-2)",
              height: "auto",
            } as CSSProperties
          }
          isRequired
          hasAutoFocus={!definition && !heartbeatSessionId}
          isDisabled={disabled}
          status={
            attempted && !name.trim() ? { type: "error", message: "Enter a name." } : undefined
          }
        />
        <VStack gap={2}>
          <TextArea
            ref={instructionsRef}
            label="Instructions"
            value={prompt}
            onChange={setPrompt}
            placeholder={
              kind === "job"
                ? "Describe the work to do and what a useful result looks like…"
                : "What should the agent check when it revisits this conversation?"
            }
            rows={stacked ? 9 : attachmentCount ? 7 : 11}
            isRequired
            isDisabled={disabled}
            status={
              attempted && !prompt.trim()
                ? { type: "error", message: "Add instructions for the agent." }
                : undefined
            }
          />
          <Text type="supporting">
            {kind === "job"
              ? "Each run starts a fresh conversation with these instructions."
              : "Each wake-up continues the same conversation, with its existing context."}
          </Text>
        </VStack>
        {kind === "job" && instance && (
          <AutomationLibraryFields
            hostId={hostId}
            runtimeAdapter={instance.kind}
            targetLabel={`${instance.label} · ${owner}`}
            value={launchOptions.libraryOverlay}
            onChange={(libraryOverlay) => setLaunchOptions({ ...launchOptions, libraryOverlay })}
            mcps={resources.mcps}
            managedSkills={resources.managedSkills}
            presets={resources.presets}
            ensureLibrary={resources.ensureLibrary}
            reloadLibrary={resources.reloadLibrary}
            libraryLoading={resources.libraryLoading}
            libraryError={resources.libraryError}
            onManageLibrary={manageLibrary}
            onUseSkill={(name) => {
              const reference = automationSkillInstruction(name);
              if (!prompt.includes(reference))
                setPrompt(`${prompt.trimEnd()}${prompt.trim() ? "\n\n" : ""}${reference}`);
              requestAnimationFrame(() => {
                const textarea = instructionsRef.current;
                textarea?.focus();
                textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
              });
            }}
            disabled={disabled}
          />
        )}
        {kind === "heartbeat" && selectedSession && (
          <VStack gap={2}>
            <AutomationLibrarySummary
              items={selectedSession.launchOptions?.libraryOverlay?.items ?? []}
              mcps={resources.mcps}
              managedSkills={resources.managedSkills}
              inherited
            />
            <Text type="supporting">
              Skills and MCP servers are managed in the conversation. This heartbeat uses its
              current attachments.
            </Text>
          </VStack>
        )}
      </VStack>
    </VStack>
  );
  const settings = (
    <VStack gap={4} padding={4}>
      <VStack gap={3}>
        <Heading level={2}>Run target</Heading>
        <FormLayout style={{ gap: "var(--spacing-3)" }}>
          {hosts.length > 1 && !boundHeartbeat && (
            <Selector
              label="Host"
              value={hostId}
              options={hostOptions}
              isDisabled={disabled}
              onChange={(id) => {
                setHostId(id);
                setContextId(contexts.find((c) => c.hostId === id)?.id ?? "");
                setInstanceId(
                  instances.find(
                    (i) =>
                      i.hostId === id &&
                      i.enabled &&
                      ["claude-sdk", "codex-app-server"].includes(i.transport),
                  )?.id ?? "",
                );
                setSessionId("");
                setLaunchOptions(automationOptionsForTargetChange);
                setInputOptions({});
              }}
            />
          )}
          {kind === "heartbeat" ? (
            <>
              {boundHeartbeat ? (
                <VStack gap={1}>
                  <Text type="label">Conversation</Text>
                  <Text>{selectedSession?.title ?? "Conversation unavailable"}</Text>
                </VStack>
              ) : (
                <Selector
                  label="Conversation"
                  startIcon={sessionMark}
                  value={sessionId}
                  hasSearch
                  placeholder="Choose a conversation"
                  isDisabled={disabled}
                  options={hostSessions.map((session) => ({
                    value: session.id,
                    label: session.title,
                    icon: providerMarkForKind(session.runtimeAdapter),
                  }))}
                  onChange={setSessionId}
                />
              )}
              {selectedSession && (
                <VStack gap={1}>
                  <HStack gap={2} vAlign="center">
                    {sessionMark && <Icon icon={sessionMark} size="sm" />}
                    <Text type="supporting">
                      {providerBrandForKind(selectedSession.runtimeAdapter)}
                      {selectedSession.launchOptions?.model
                        ? ` · ${selectedSession.launchOptions.model}`
                        : ""}
                    </Text>
                  </HStack>
                  <Text type="supporting" display="block" style={{ overflowWrap: "anywhere" }}>
                    {contexts.find((c) => c.id === selectedSession.contextId)?.path ??
                      "Workspace unavailable"}
                  </Text>
                </VStack>
              )}
              {!hostSessions.length && !boundHeartbeat && (
                <Text type="supporting">
                  Start a Claude or Codex conversation first, then add its heartbeat.
                </Text>
              )}
              <Text type="supporting">
                Inherits the conversation’s agent settings and permissions. Waits through active
                turns, approvals and questions.
              </Text>
            </>
          ) : (
            <>
              <Selector
                label="Workspace"
                value={contextId}
                hasSearch
                options={hostContexts.map((c) => ({ value: c.id, label: c.label }))}
                placeholder="Choose a workspace"
                onChange={setContextId}
                isDisabled={disabled}
              />
              <Selector
                label="Provider profile"
                startIcon={providerMarkForKind(instance?.kind)}
                value={instanceId}
                options={hostInstances.map((i) => ({
                  value: i.id,
                  label: i.label,
                  icon: providerMarkForKind(i.kind),
                }))}
                placeholder="Choose a profile"
                isDisabled={disabled}
                onChange={(id) => {
                  setInstanceId(id);
                  setLaunchOptions(automationOptionsForTargetChange);
                  setInputOptions({});
                }}
              />
              {!hostContexts.length && (
                <Text type="supporting">
                  Add a project workspace on this host to run fresh jobs.
                </Text>
              )}
              {!hostInstances.length && (
                <Text type="supporting">
                  Enable a Claude SDK or Codex app-server profile on this host.
                </Text>
              )}
              <Selector
                label="Run in"
                value={worktree ? "worktree" : "existing"}
                options={[
                  { value: "existing", label: "Existing workspace" },
                  { value: "worktree", label: "New worktree for each run" },
                ]}
                onChange={(value) => setWorktree(value === "worktree")}
                isDisabled={disabled}
              />
              {worktree && (
                <>
                  <TextInput
                    label="Base branch or reference"
                    value={baseRef}
                    onChange={setBaseRef}
                    placeholder="Project default branch"
                    isOptional
                    isDisabled={disabled}
                  />
                  <CheckboxInput
                    label="Clean unchanged worktrees"
                    value={cleanup}
                    onChange={setCleanup}
                    description="Successful, unchanged runs only. Changed or continued work and conversation history are kept."
                    isDisabled={disabled}
                  />
                </>
              )}
              {instance && (
                <Collapsible trigger="Agent settings" defaultIsOpen={false}>
                  <VStack paddingBlock={2}>
                    <AutomationProviderFields
                      instance={instance}
                      contextId={contextId}
                      value={launchOptions}
                      onChange={setLaunchOptions}
                      disabled={disabled}
                      inputOptions={inputOptions}
                      onInputOptionsChange={setInputOptions}
                    />
                  </VStack>
                </Collapsible>
              )}
            </>
          )}
        </FormLayout>
      </VStack>
      <Divider />
      <VStack gap={3}>
        <Heading level={2}>Schedule</Heading>
        <FormLayout style={{ gap: "var(--spacing-3)" }}>
          {pairedRepeat ? (
            <HStack gap={3} vAlign="start">
              <StackItem size="fill" style={{ flexBasis: 0 }}>
                {repeatPicker}
              </StackItem>
              <StackItem size="fill" style={{ flexBasis: 0 }}>
                {cadence === "interval" ? (
                  <TextInput
                    label="Every (minutes)"
                    width="100%"
                    value={minutes}
                    onChange={setMinutes}
                    isDisabled={disabled}
                  />
                ) : (
                  timePicker
                )}
              </StackItem>
            </HStack>
          ) : (
            repeatPicker
          )}
          {cadence === "interval" ? (
            <Text type="supporting">Timing stays anchored to creation.</Text>
          ) : cadence === "once" ? (
            <DateTimeInput
              label="Run on"
              timeLabel="At"
              value={(at || undefined) as ISODateTimeString | undefined}
              onChange={(value) => setAt(value ?? "")}
              hourFormat="24h"
              description={Intl.DateTimeFormat().resolvedOptions().timeZone}
              isDisabled={disabled}
            />
          ) : (
            <>
              {cadence === "cron" && (
                <TextInput
                  label="Cron expression"
                  value={cron}
                  onChange={setCron}
                  description="Minute · hour · day · month · weekday"
                  isDisabled={disabled}
                />
              )}
              {cadence === "weekly" && (
                <HStack gap={3} vAlign="start">
                  <StackItem size="fill" style={{ flexBasis: 0 }}>
                    <Selector
                      label="Day"
                      width="100%"
                      value={weekday}
                      onChange={setWeekday}
                      options={[
                        "Sunday",
                        "Monday",
                        "Tuesday",
                        "Wednesday",
                        "Thursday",
                        "Friday",
                        "Saturday",
                      ].map((label, day) => ({ value: String(day), label }))}
                      isDisabled={disabled}
                    />
                  </StackItem>
                  <StackItem size="fill" style={{ flexBasis: 0 }}>
                    {timePicker}
                  </StackItem>
                </HStack>
              )}
              <Selector
                label="Timezone"
                value={timezone}
                hasSearch
                options={Array.from(
                  new Set([timezone, "UTC", ...Intl.supportedValuesOf("timeZone")]),
                ).map((value) => ({ value, label: value.replaceAll("_", " ") }))}
                onChange={setTimezone}
                isDisabled={disabled}
              />
            </>
          )}
          <HStack gap={2} vAlign="start" aria-live="polite">
            <Clock3 aria-hidden="true" size="1em" />
            <VStack gap={1}>
              <Text type="label">{definition ? "Next occurrence" : "First run"}</Text>
              <Text type="supporting">{preview.label ?? preview.error}</Text>
              {cadence === "interval" && !definition && (
                <Text type="supporting">Estimated from saving now.</Text>
              )}
              {definition?.status === "paused" && (
                <Text type="supporting">Scheduled runs stay paused until you resume.</Text>
              )}
            </VStack>
          </HStack>
        </FormLayout>
      </VStack>
      <Divider />
      <VStack gap={3}>
        <Collapsible
          trigger={
            <VStack gap={1}>
              <Text type="label">Precheck</Text>
              <Text type="supporting">
                {command.trim() ? "Command configured" : "Run every time"}
              </Text>
            </VStack>
          }
          defaultIsOpen={Boolean(definition?.precheck)}
        >
          <FormLayout>
            <TextArea
              label="Precheck command"
              value={command}
              onChange={setCommand}
              rows={3}
              placeholder='e.g. test -n "$(git status --porcelain)"'
              isOptional
              description="Runs in the source workspace. Exit 0 runs, 1 skips, other exits fail."
              isDisabled={disabled}
              hasSpellCheck={false}
            />
            {command.trim() && (
              <TextInput
                label="Timeout (seconds)"
                value={timeout}
                onChange={setTimeout}
                description="1–300 seconds."
                isDisabled={disabled}
              />
            )}
          </FormLayout>
        </Collapsible>
        <Divider />
        <Collapsible
          trigger={
            <VStack gap={1}>
              <Text type="label">Limits and missed runs</Text>
              <Text type="supporting">
                {maxStarts || expiry || catchup
                  ? "Custom limits"
                  : "No limit · missed runs skipped"}
              </Text>
            </VStack>
          }
          defaultIsOpen={Boolean(
            definition?.maxStarts ||
            definition?.expiresAt ||
            definition?.missedRuns?.policy === "latest",
          )}
        >
          <FormLayout>
            <CheckboxInput
              label="Catch up the latest missed run"
              value={catchup}
              onChange={setCatchup}
              description="Otherwise, missed occurrences are skipped."
              isDisabled={disabled}
            />
            {catchup && (
              <TextInput
                label="Catch-up grace (minutes)"
                value={grace}
                onChange={setGrace}
                isDisabled={disabled}
              />
            )}
            <TextInput
              label="Maximum dispatch attempts"
              value={maxStarts}
              onChange={setMaxStarts}
              isOptional
              description="Precheck skips do not count."
              isDisabled={disabled}
            />
            <DateTimeInput
              label="Expires on"
              timeLabel="Expiry time"
              value={(expiry || undefined) as ISODateTimeString | undefined}
              onChange={(value) => setExpiry(value ?? "")}
              hourFormat="24h"
              hasClear
              isOptional
              description={Intl.DateTimeFormat().resolvedOptions().timeZone}
              isDisabled={disabled}
            />
          </FormLayout>
        </Collapsible>
        <Divider />
        <Collapsible
          trigger={
            <VStack gap={1}>
              <Text type="label">Notifications</Text>
              <Text type="supporting">
                {failuresOnly ? "Failures and attention only" : "Results and attention"}
              </Text>
            </VStack>
          }
          defaultIsOpen={false}
        >
          <CheckboxInput
            label="Notify only for failures or required attention"
            value={failuresOnly}
            onChange={setFailuresOnly}
            description="No-change results and ordinary skips always stay quiet."
            isDisabled={disabled}
          />
        </Collapsible>
      </VStack>
    </VStack>
  );
  return (
    <>
      <form
        style={{ height: "100%", minHeight: 0 }}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Layout
          height="fill"
          header={
            <LayoutHeader hasDivider padding={3}>
              <HStack gap={3} vAlign="center" wrap="wrap">
                <Button
                  label="Automations"
                  icon={<ArrowLeft />}
                  variant="ghost"
                  onClick={cancel}
                  isDisabled={busy}
                />
                <StackItem size="fill">
                  <Heading level={4} accessibilityLevel={1} color="secondary">
                    {definition ? "Edit automation" : "New automation"}
                  </Heading>
                </StackItem>
                <SegmentedControl
                  label="Automation type"
                  value={kind}
                  onChange={(value) => setKind(value as typeof kind)}
                  isDisabled={Boolean(definition) || Boolean(heartbeatSessionId) || disabled}
                >
                  <SegmentedControlItem value="job" label="Fresh job" />
                  <SegmentedControlItem value="heartbeat" label="Heartbeat" />
                </SegmentedControl>
              </HStack>
            </LayoutHeader>
          }
          end={
            !stacked ? (
              <LayoutPanel width={320} padding={0} hasDivider label="Automation settings">
                {settings}
              </LayoutPanel>
            ) : undefined
          }
          footer={
            <LayoutFooter hasDivider>
              <VStack gap={2} padding={3}>
                {error && <Text role="alert">{error}</Text>}
                <HStack gap={3} vAlign="center" wrap="wrap">
                  <StackItem size="fill">
                    <HStack gap={2} vAlign="center">
                      <Laptop aria-hidden="true" size="1em" />
                      <Text type="supporting">Runs on {owner}, even with Canvas closed.</Text>
                    </HStack>
                  </StackItem>
                  <Button label="Cancel" variant="ghost" onClick={cancel} isDisabled={busy} />
                  <Button
                    label={
                      definition
                        ? "Save changes"
                        : kind === "heartbeat"
                          ? "Add heartbeat"
                          : "Create automation"
                    }
                    type="submit"
                    variant="primary"
                    isDisabled={disabled}
                    isLoading={busy}
                  />
                </HStack>
              </VStack>
            </LayoutFooter>
          }
        >
          <LayoutContent padding={0}>
            {instructions}
            {stacked && (
              <>
                <Divider />
                {settings}
              </>
            )}
          </LayoutContent>
        </Layout>
      </form>
      <Dialog
        padding={4}
        isOpen={discarding}
        onOpenChange={setDiscarding}
        width={leavingForLibrary ? 560 : 420}
      >
        <Layout
          header={
            <DialogHeader
              title={leavingForLibrary ? "Open Library?" : "Discard changes?"}
              onOpenChange={setDiscarding}
            />
          }
          footer={
            <LayoutFooter>
              <HStack gap={2} paddingBlock={2} justify="end" wrap="wrap">
                <Button
                  label="Keep editing"
                  variant="secondary"
                  onClick={() => setDiscarding(false)}
                />
                <Button
                  label={leavingForLibrary ? "Discard and open Library" : "Discard changes"}
                  variant="destructive"
                  onClick={leavingForLibrary ? resources.onManageLibrary : onCancel}
                />
                {leavingForLibrary && (
                  <Button
                    label="Save and open Library"
                    variant="primary"
                    onClick={() => {
                      setDiscarding(false);
                      void submit(resources.onManageLibrary);
                    }}
                  />
                )}
              </HStack>
            </LayoutFooter>
          }
        >
          <LayoutContent style={{ paddingBlock: "var(--spacing-3)" }}>
            <Text>
              {leavingForLibrary
                ? "Save this automation before opening Library to keep your changes. You can also keep editing or discard this draft."
                : "Your edits have not been saved."}
            </Text>
          </LayoutContent>
        </Layout>
      </Dialog>
    </>
  );
}

function localDateTime(value: string) {
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
