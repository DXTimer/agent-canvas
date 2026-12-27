import { platform } from "../platform";
import React from "react";
import type {
  AgentCanvasBackupBundle,
  AgentCanvasFleetBackupBundle,
  BackupScope,
  ImportBackupResponse,
  ImportBackupResult,
  ScheduledBackupConfig,
  ScheduledBackupRecord,
  ScheduledBackupStateResponse,
} from "@agent-canvas/shared";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Divider } from "@astryxdesign/core/Divider";
import { FileInput } from "@astryxdesign/core/FileInput";
import { Grid } from "@astryxdesign/core/Grid";
import { List, ListItem } from "@astryxdesign/core/List";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { Slider } from "@astryxdesign/core/Slider";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { useAppAppearance, type AppAppearance } from "../appearance";
import { Switch } from "@astryxdesign/core/Switch";
import {
  setComposerFollowUp,
  setComposerSlashSkills,
  useComposerFollowUp,
  useComposerSlashSkills,
} from "./composer-preferences";
import * as api from "../data/client";
import {
  MAX_TERMINAL_ZOOM,
  MIN_TERMINAL_ZOOM,
  TERMINAL_ZOOM_STEP,
  useDefaultTerminalZoom,
} from "../components/terminal/terminalAppearance";
import { prepareKokoro, probeKokoroDevice } from "../speech/kokoro-engine";
import { isDesktop } from "../platform";
import { holdDesktopActivity } from "../desktop-activity";
import type { SpeechEngineId, SpeechEngineStatus, SpeechPlayback } from "../speech/speech-engine";
import {
  MAX_SPEECH_RATE,
  MIN_SPEECH_RATE,
  SPEECH_RATE_STEP,
  useSpeechPreferences,
} from "../speech/speech-preferences";
import { utterancesForMessage } from "../speech/speech-text";
import {
  speechEngineFor,
  useSpeechEngineStatus,
  useSpeechVoices,
  voiceForEngine,
} from "../speech/use-speech";

const AGENT_CANVAS_BACKUP_FORMAT = "agent-canvas-portable-backup";
const AGENT_CANVAS_FLEET_BACKUP_FORMAT = "agent-canvas-fleet-backup";
const AGENT_CANVAS_BACKUP_VERSION = 1;
type BackupBundle = AgentCanvasBackupBundle | AgentCanvasFleetBackupBundle;

/** Theme is a per-browser preference. */
export function AppearanceSettings() {
  const [appearance, setAppearance] = useAppAppearance();
  return (
    <SettingsSection
      title="Appearance"
      description="Applies to every part of the app in this browser."
    >
      <Selector
        label="Color mode"
        value={appearance}
        options={[
          { value: "system", label: "System" },
          { value: "light", label: "Light" },
          { value: "dark", label: "Dark" },
        ]}
        onChange={(value) => setAppearance(value as AppAppearance)}
        width="100%"
      />
      <Text type="supporting" color="secondary">
        System follows your device appearance and updates automatically when it changes.
      </Text>
    </SettingsSection>
  );
}

export function TerminalSettings() {
  const [defaultTerminalZoom, setDefaultTerminalZoom] = useDefaultTerminalZoom();
  return (
    <SettingsSection description="Terminal text and grid size change without scaling the rest of the interface.">
      <Slider
        label="Default terminal zoom"
        min={MIN_TERMINAL_ZOOM}
        max={MAX_TERMINAL_ZOOM}
        step={TERMINAL_ZOOM_STEP}
        value={defaultTerminalZoom}
        valueDisplay="text"
        formatValue={(value) => `${value}%`}
        onChange={setDefaultTerminalZoom}
        width="100%"
      />
      <Text type="supporting" color="secondary">
        Per-session controls can override this value. Press ⌘/Ctrl +, −, or 0 while a terminal is
        focused to adjust or reset it.
      </Text>
    </SettingsSection>
  );
}

export function VoiceSettings() {
  const [speech, setSpeech] = useSpeechPreferences();
  const speechEngine = speechEngineFor(speech.engine);
  const voices = useSpeechVoices(speechEngine);
  const speechStatus = useSpeechEngineStatus(speechEngine);
  const speechSupported = speechEngine.isSupported();
  const previewRef = React.useRef<SpeechPlayback | null>(null);
  const [previewing, setPreviewing] = React.useState<"preparing" | "playing" | null>(null);
  const [previewError, setPreviewError] = React.useState("");
  React.useEffect(() => {
    if (previewing !== null) return holdDesktopActivity();
  }, [previewing]);

  // Rate and voice are hard to judge from a label; a sample says it in a second.
  // For Kokoro it doubles as the way to pay the model download deliberately,
  // rather than discovering it mid-reply. The button tracks its own state
  // because the neural engine is silent for a beat before the sample starts.
  const previewVoice = React.useCallback(() => {
    previewRef.current?.cancel();
    setPreviewError("");
    if (previewing) {
      previewRef.current = null;
      setPreviewing(null);
      return;
    }
    setPreviewing("preparing");
    previewRef.current = speechEngine.speak(
      utterancesForMessage("The tests pass. I have pushed the fix to the branch."),
      { voiceUri: voiceForEngine(speech), rate: speech.rate, volume: speech.volume },
      {
        onStart: () => setPreviewing("playing"),
        onEnd: () => setPreviewing(null),
        onError: (message) => {
          setPreviewError(message);
          setPreviewing(null);
        },
      },
    );
  }, [previewing, speech, speechEngine]);

  React.useEffect(() => () => previewRef.current?.cancel(), []);
  React.useEffect(() => {
    previewRef.current?.cancel();
    previewRef.current = null;
    setPreviewing(null);
    setPreviewError("");
  }, [speech.engine, speech.kokoroVoice, speech.voiceUri]);

  // Ask which backend this browser will use so the idle line can quote the real
  // download size rather than a range.
  React.useEffect(() => {
    if (speech.engine === "kokoro") void probeKokoroDevice();
  }, [speech.engine]);

  return (
    <SettingsSection
      description={
        isDesktop()
          ? "Apple voices use native macOS speech. Kokoro synthesises locally with model files saved in Application Support, outside the app bundle. Download a voice once to use it offline. Neither speech engine requires a paid TTS service."
          : "System voices use your browser’s speech service. Kokoro synthesises locally and downloads its model into the browser cache. Neither engine requires a paid TTS service."
      }
    >
      {speechSupported ? (
        <VStack gap={4}>
          <Selector
            label="Engine"
            value={speech.engine}
            options={[
              {
                value: "system",
                label: isDesktop()
                  ? "Apple voices — native macOS speech"
                  : "System voices — instant, no download",
              },
              { value: "kokoro", label: "Kokoro-82M — local neural voices" },
            ]}
            onChange={(engine) => setSpeech({ engine: engine as SpeechEngineId })}
            width="100%"
          />
          <CheckboxInput
            label="Read new assistant replies automatically"
            value={speech.autoSpeak}
            onChange={(autoSpeak) => setSpeech({ autoSpeak })}
          />
          <VStack gap={1}>
            <CheckboxInput
              label="Rewrite replies for listening"
              value={speech.rewriteForListening}
              onChange={(rewriteForListening) => setSpeech({ rewriteForListening })}
            />
            <Text type="supporting" color="secondary">
              Off by default because it is the one part of this that is not free: the daemon runs a
              short agent turn on your subscription to rewrite the reply as spoken language — file
              paths become what those files do, hashes become what the commit did. Each reply is
              rewritten once and then remembered. If the daemon is unreachable or slow, the reply is
              read as written instead.
            </Text>
          </VStack>
          <Selector
            label="Voice"
            value={voiceForEngine(speech)}
            options={
              speech.engine === "kokoro"
                ? voices.map((voice) => ({ value: voice.uri, label: voice.label }))
                : [
                    { value: "", label: "System default" },
                    ...voices.map((voice) => ({
                      value: voice.uri,
                      label: voice.label,
                    })),
                  ]
            }
            hasSearch={voices.length > 8}
            searchPlaceholder="Search voices"
            onChange={(voice) =>
              setSpeech(
                speech.engine === "kokoro"
                  ? { kokoroVoice: String(voice) }
                  : { voiceUri: String(voice) },
              )
            }
            width="100%"
          />
          <Slider
            label="Speaking rate"
            min={MIN_SPEECH_RATE}
            max={MAX_SPEECH_RATE}
            step={SPEECH_RATE_STEP}
            value={speech.rate}
            valueDisplay="text"
            formatValue={(value) => `${value.toFixed(1)}x`}
            onChange={(rate: number) => setSpeech({ rate })}
            width="100%"
          />
          <SpeechEngineStatusLine status={speechStatus} />
          {previewError && (
            <StatusNotice
              source="Settings"
              status="error"
              title="Voice preview failed"
              description={previewError}
            />
          )}
          <HStack gap={2} vAlign="center">
            <Button
              label={
                previewing === "playing"
                  ? "Stop preview"
                  : previewing === "preparing"
                    ? "Preparing…"
                    : "Preview voice"
              }
              variant="secondary"
              isLoading={previewing === "preparing"}
              isInterruptible
              onClick={previewVoice}
            />
            {speech.engine === "kokoro" &&
              (speechStatus.state === "idle" ||
                speechStatus.state === "error" ||
                (isDesktop() && speechStatus.state === "ready")) && (
                <Button
                  label={
                    speechStatus.state === "ready"
                      ? "Prepare selected voice"
                      : speechStatus.state === "error"
                        ? "Retry model download"
                        : "Download model now"
                  }
                  variant="ghost"
                  onClick={() => void prepareKokoro(speech.kokoroVoice)}
                />
              )}
            <Text type="supporting" color="secondary">
              Individual replies can be played from the speaker button on each message.
            </Text>
          </HStack>
        </VStack>
      ) : (
        <Text type="supporting" color="secondary">
          This browser has no speech synthesiser, so replies cannot be read aloud here.
        </Text>
      )}
    </SettingsSection>
  );
}

/** Backups and portable data. Everything here is stored by the daemon. */
export function DataSettings({ afterImport }: { afterImport: () => Promise<unknown> }) {
  const [bundle, setBundle] = React.useState<BackupBundle | null>(null);
  const [selectedBackupFile, setSelectedBackupFile] = React.useState<File | null>(null);
  const [fileName, setFileName] = React.useState("");
  const [busy, setBusy] = React.useState<
    | "export-local"
    | "export-fleet"
    | "import"
    | "schedule-load"
    | "schedule-save"
    | "schedule-run"
    | "schedule-action"
    | "content-export"
    | "content-restore"
    | null
  >(null);
  const [contentArchivePath, setContentArchivePath] = React.useState("");
  const [contentPassphrase, setContentPassphrase] = React.useState("");
  const [contentRestoreMode, setContentRestoreMode] = React.useState<"merge" | "clean">("merge");
  const [scheduled, setScheduled] = React.useState<ScheduledBackupStateResponse | null>(null);
  const [error, setError] = React.useState("");
  const [message, setMessage] = React.useState("");
  const loadSchedule = React.useCallback(async () => {
    setBusy("schedule-load");
    try {
      setScheduled(await api.loadScheduledBackupState());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }, []);

  React.useEffect(() => {
    void loadSchedule();
  }, [loadSchedule]);

  const editSchedule = (patch: Partial<ScheduledBackupConfig>) => {
    setScheduled((current) =>
      current ? { ...current, config: { ...current.config, ...patch } } : current,
    );
  };

  const saveSchedule = async () => {
    if (!scheduled) return;
    setBusy("schedule-save");
    setError("");
    setMessage("");
    try {
      const updated = await api.updateScheduledBackupConfig(scheduled.config);
      setScheduled(updated);
      setMessage("Automatic backup settings saved.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const runScheduled = async () => {
    setBusy("schedule-run");
    setError("");
    setMessage("");
    try {
      const record = await api.runScheduledBackup();
      await loadSchedule();
      if (record.status === "failed") setError(record.error ?? "Scheduled backup failed.");
      else if (record.status === "partial") {
        setError(`Backup saved, but ${record.failures.length} paired host failed.`);
      } else setMessage("Scheduled backup completed and passed its initial integrity write.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const scheduledAction = async (
    record: ScheduledBackupRecord,
    action: "validate" | "retry" | "restore",
  ) => {
    if (
      action === "restore" &&
      !(await platform.confirm(
        "Restore this backup in merge mode? Existing record IDs will be preserved and active imported sessions will remain stopped.",
      ))
    ) {
      return;
    }
    setBusy("schedule-action");
    setError("");
    setMessage("");
    try {
      if (action === "validate") {
        const result = await api.validateScheduledBackup(record.id);
        if (!result.valid) setError(result.errors.join(" "));
        else setMessage("Backup checksum and bundle compatibility are valid.");
      } else if (action === "retry") {
        const result = await api.retryScheduledBackup(record.id);
        if (result.status === "complete") setMessage("Retry completed the fleet backup.");
        else setError(`Retry remains ${result.status}.`);
        await loadSchedule();
      } else {
        const result = await api.restoreScheduledBackup(record.id);
        await afterImport();
        const imported = importedRecordCount(result.result);
        setMessage(`Restore completed; ${imported} new records were merged.`);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const download = async (scope: BackupScope) => {
    setBusy(scope === "fleet" ? "export-fleet" : "export-local");
    setError("");
    setMessage("");
    try {
      const exported = await api.exportPortableBackup(scope);
      const blob = new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      const kind = isFleetBackup(exported) ? "fleet" : "local";
      link.download = `agent-canvas-${kind}-backup-${exported.exportedAt.replace(/[:.]/g, "-")}.json`;
      link.click();
      URL.revokeObjectURL(url);
      if (isFleetBackup(exported) && !exported.complete) {
        setError(
          `Partial fleet backup downloaded. ${exported.failures.length} paired host${exported.failures.length === 1 ? " was" : "s were"} unreachable.`,
        );
      } else {
        setMessage(`${scope === "fleet" ? "Fleet" : "Local"} backup exported.`);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const selectFile = async (selection: File | File[] | null) => {
    const file = Array.isArray(selection) ? selection[0] : selection;
    setSelectedBackupFile(file ?? null);
    setBundle(null);
    setFileName(file?.name ?? "");
    setError("");
    setMessage("");
    if (!file) return;
    try {
      const candidate = JSON.parse(await file.text()) as unknown;
      if (!isSupportedBackup(candidate)) {
        throw new Error("This is not a supported Agent Canvas portable backup.");
      }
      setBundle(candidate);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const restore = async () => {
    if (!bundle) return;
    setBusy("import");
    setError("");
    setMessage("");
    try {
      const result = await api.importPortableBackup({ bundle, mode: "merge" });
      const imported = importedRecordCount(result);
      await afterImport();
      setMessage(`Imported ${imported} records. Existing records were preserved.`);
      if ("scope" in result && !result.complete) {
        setError(
          `Fleet import was partial. ${result.failures.length} host${result.failures.length === 1 ? " needs" : "s need"} attention.`,
        );
      }
      setBundle(null);
      setSelectedBackupFile(null);
      setFileName("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const exportContent = async () => {
    setBusy("content-export");
    setError("");
    setMessage("");
    try {
      const result = await api.exportContentBearingBackup({
        archivePath: contentArchivePath,
        passphrase: contentPassphrase,
      });
      setContentPassphrase("");
      setMessage(
        `Encrypted content backup saved: ${result.manifest.blobs.length} unique blobs, ${formatBytes(result.encryptedBytes)}.`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const restoreContent = async () => {
    if (
      contentRestoreMode === "clean" &&
      !(await platform.confirm(
        "Replace existing portable state with this authenticated archive? Active sessions must be stopped. This cannot be undone from the current database.",
      ))
    ) {
      return;
    }
    setBusy("content-restore");
    setError("");
    setMessage("");
    try {
      const result = await api.restoreContentBearingBackup({
        archivePath: contentArchivePath,
        passphrase: contentPassphrase,
        mode: contentRestoreMode,
        confirmClean: contentRestoreMode === "clean" ? "DELETE_EXISTING_PORTABLE_STATE" : undefined,
      });
      setContentPassphrase("");
      await afterImport();
      setMessage(
        `Encrypted content restore completed: ${result.restoredBlobCount} blobs installed and ${result.reusedBlobCount} reused.`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const hostBundles = backupHostBundles(bundle);
  const sessionCount = hostBundles.reduce((sum, entry) => sum + entry.tables.sessions.length, 0);
  const canvasCount = hostBundles.reduce((sum, entry) => sum + entry.tables.canvases.length, 0);
  const eventCount = hostBundles.reduce(
    (sum, entry) => sum + entry.tables.events.length + entry.tables.runtime_events.length,
    0,
  );

  return (
    <VStack gap={6}>
      <SettingsSection
        title="Automatic backups"
        description="Write atomic, checksummed archives and retain history across daemon restarts. Partial fleet archives remain available for retry."
      >
        {scheduled ? (
          <VStack gap={4}>
            <CheckboxInput
              label="Run automatically"
              value={scheduled.config.enabled}
              isDisabled={busy !== null}
              onChange={(enabled) => editSchedule({ enabled })}
            />
            <Grid columns={{ minWidth: 180, max: 3, repeat: "fit" }} gap={3}>
              <Selector
                label="Scope"
                value={scheduled.config.scope}
                options={[
                  { value: "fleet", label: "Paired fleet" },
                  { value: "local", label: "This machine" },
                ]}
                isDisabled={busy !== null}
                onChange={(scope) => editSchedule({ scope: scope as BackupScope })}
                width="100%"
              />
              <NumberInput
                label="Every"
                units="hours"
                min={1}
                max={744}
                value={scheduled.config.intervalHours}
                isDisabled={busy !== null}
                onChange={(intervalHours) => editSchedule({ intervalHours })}
                width="100%"
              />
              <NumberInput
                label="Keep archives"
                min={1}
                max={100}
                value={scheduled.config.retention.maxBackups}
                isDisabled={busy !== null}
                onChange={(maxBackups) =>
                  editSchedule({
                    retention: { ...scheduled.config.retention, maxBackups },
                  })
                }
                width="100%"
              />
              <NumberInput
                label="Maximum age"
                units="days"
                min={1}
                max={3650}
                value={scheduled.config.retention.maxAgeDays}
                isDisabled={busy !== null}
                onChange={(maxAgeDays) =>
                  editSchedule({
                    retention: { ...scheduled.config.retention, maxAgeDays },
                  })
                }
                width="100%"
              />
              <TextInput
                label="Destination directory"
                value={scheduled.config.destinationDir}
                isDisabled={busy !== null}
                onChange={(destinationDir) => editSchedule({ destinationDir })}
                width="100%"
              />
            </Grid>
            <HStack gap={2} wrap="wrap" vAlign="center">
              <Button
                label="Save schedule"
                variant="secondary"
                isLoading={busy === "schedule-save"}
                isDisabled={busy !== null}
                onClick={() => void saveSchedule()}
              />
              <Button
                label="Run now"
                variant="primary"
                isLoading={busy === "schedule-run"}
                isDisabled={busy !== null}
                onClick={() => void runScheduled()}
              />
              <Text type="supporting" color="secondary">
                {scheduled.running
                  ? "Backup in progress"
                  : scheduled.nextRunAt
                    ? `Next ${formatDate(scheduled.nextRunAt)}`
                    : "Automatic runs disabled"}
              </Text>
            </HStack>
            {scheduled.history.length > 0 && (
              <List hasDividers density="compact" header="Recent archives">
                {scheduled.history.slice(0, 5).map((record) => (
                  <ListItem
                    key={record.id}
                    startContent={
                      <StatusDot
                        variant={
                          record.status === "complete"
                            ? "success"
                            : record.status === "partial"
                              ? "warning"
                              : "error"
                        }
                        label={record.status}
                      />
                    }
                    label={`${record.scope} · ${record.hostCount} host${record.hostCount === 1 ? "" : "s"}`}
                    description={`${formatDate(record.completedAt)}${record.integrity ? ` · ${formatBytes(record.integrity.payloadBytes)}` : ""}${record.error ? ` · ${record.error}` : ""}`}
                    endContent={
                      <HStack gap={1} wrap="wrap" hAlign="end">
                        {record.fileName && (
                          <Button
                            label="Validate"
                            variant="ghost"
                            isDisabled={busy !== null}
                            onClick={() => void scheduledAction(record, "validate")}
                          />
                        )}
                        {record.status === "partial" && (
                          <Button
                            label="Retry"
                            variant="ghost"
                            isDisabled={busy !== null}
                            onClick={() => void scheduledAction(record, "retry")}
                          />
                        )}
                        {record.fileName && (
                          <Button
                            label="Restore"
                            variant="secondary"
                            isDisabled={busy !== null}
                            onClick={() => void scheduledAction(record, "restore")}
                          />
                        )}
                      </HStack>
                    }
                  />
                ))}
              </List>
            )}
          </VStack>
        ) : (
          <Banner
            status={busy === "schedule-load" ? "info" : "warning"}
            title={busy === "schedule-load" ? "Loading backup state…" : "Backup state unavailable"}
          />
        )}
      </SettingsSection>

      {scheduled && (
        <>
          <Divider />
          <SettingsSection
            title="Backup data contract"
            description={`Policy ${scheduled.policy.version} is embedded in every archive. New service data must be explicitly classified before tests pass.`}
          >
            <Grid columns={{ minWidth: 260, max: 2, repeat: "fit" }} gap={4}>
              <List hasDividers density="compact" header="Included">
                {scheduled.policy.included.map((entry) => (
                  <ListItem
                    key={entry.id}
                    startContent={<StatusDot variant="success" label="included" />}
                    label={entry.label}
                    description={entry.description}
                  />
                ))}
              </List>
              <List hasDividers density="compact" header="Not included">
                {scheduled.policy.excluded.map((entry) => (
                  <ListItem
                    key={entry.id}
                    startContent={<StatusDot variant="warning" label="excluded" />}
                    label={entry.label}
                    description={entry.description}
                  />
                ))}
              </List>
            </Grid>
            <Text type="supporting" color="secondary">
              Repositories, worktrees, generated files, credentials, host trust, provider
              configuration, and live processes require separate provisioning or file backup.
            </Text>
          </SettingsSection>
        </>
      )}

      <Divider />

      <SettingsSection
        title="Backup and restore"
        description="Export canvases and session history. Secrets, host trust, provider credentials, and live runtime processes are never included."
      >
        <HStack gap={2} wrap="wrap">
          <Button
            label="Download this machine"
            variant="secondary"
            isLoading={busy === "export-local"}
            isDisabled={busy !== null}
            onClick={() => void download("local")}
          />
          <Button
            label="Download paired fleet"
            variant="primary"
            isLoading={busy === "export-fleet"}
            isDisabled={busy !== null}
            onClick={() => void download("fleet")}
          />
        </HStack>
        <FileInput
          label="Portable backup file"
          value={selectedBackupFile}
          accept="application/json,.json"
          mode="dropzone"
          placeholder={fileName || "Choose a backup file"}
          isDisabled={busy !== null}
          onChange={(file) => void selectFile(file)}
          width="100%"
        />
        {bundle && (
          <HStack gap={1} wrap="wrap">
            <Badge label={`${canvasCount} canvases`} />
            <Badge label={`${sessionCount} sessions`} />
            <Badge label={`${eventCount} events`} />
            <Token
              label={
                isFleetBackup(bundle)
                  ? `${bundle.hosts.length} hosts`
                  : `from ${bundle.source.hostId}`
              }
              color="blue"
              size="sm"
            />
            {isFleetBackup(bundle) && !bundle.complete && (
              <Token label={`${bundle.failures.length} missing hosts`} color="yellow" size="sm" />
            )}
          </HStack>
        )}
        <HStack gap={2} wrap="wrap" vAlign="center">
          <Button
            label="Import backup"
            variant="secondary"
            isLoading={busy === "import"}
            isDisabled={!bundle || busy !== null}
            onClick={() => void restore()}
          />
          <Text type="supporting" color="secondary">
            Safe merge keeps current records on ID conflicts, imports active sessions as stopped
            history, and resolves open attention items.
          </Text>
        </HStack>
      </SettingsSection>

      <Divider />

      <SettingsSection
        title="Encrypted content backup"
        description="Include managed originals, durable previews, portable metadata, and retained-agent holds in an authenticated local archive. The passphrase is never stored."
      >
        <TextInput
          label="Archive path"
          value={contentArchivePath}
          placeholder="/approved/path/agent-canvas-content.acbackup"
          isDisabled={busy !== null}
          onChange={setContentArchivePath}
          width="100%"
        />
        <Grid columns={{ minWidth: 240, max: 2, repeat: "fit" }} gap={3}>
          <TextInput
            label="Passphrase"
            description="At least 12 characters"
            type="password"
            value={contentPassphrase}
            isDisabled={busy !== null}
            onChange={setContentPassphrase}
            width="100%"
          />
          <Selector
            label="Restore mode"
            value={contentRestoreMode}
            options={[
              { value: "merge", label: "Safe merge" },
              { value: "clean", label: "Replace state" },
            ]}
            isDisabled={busy !== null}
            onChange={(value) => setContentRestoreMode(value as "merge" | "clean")}
            width="100%"
          />
        </Grid>
        <HStack gap={2} wrap="wrap">
          <Button
            label="Create encrypted archive"
            variant="secondary"
            isLoading={busy === "content-export"}
            isDisabled={
              busy !== null || !contentArchivePath.trim() || contentPassphrase.length < 12
            }
            onClick={() => void exportContent()}
          />
          <Button
            label={contentRestoreMode === "clean" ? "Replace from archive" : "Merge from archive"}
            variant={contentRestoreMode === "clean" ? "destructive" : "primary"}
            isLoading={busy === "content-restore"}
            isDisabled={
              busy !== null || !contentArchivePath.trim() || contentPassphrase.length < 12
            }
            onClick={() => void restoreContent()}
          />
        </HStack>
        <Text type="supporting" color="secondary">
          Version-one AES-GCM archives are capped at 2 GiB. Credentials, host trust, raw origin
          locators, transient leases, and cache materializations remain excluded.
        </Text>
      </SettingsSection>

      {error && (
        <StatusNotice
          source="Settings"
          status="error"
          title="Settings action failed"
          description={error}
        />
      )}
      {message && <StatusNotice source="Settings" status="success" title={message} />}
    </VStack>
  );
}

/**
 * Kokoro has a lifecycle the built-in synthesiser does not: an ~90 MB download
 * on first use, then compute per sentence. Showing it here is what keeps the
 * first play from looking like a hang.
 */
function SpeechEngineStatusLine({ status }: { status: SpeechEngineStatus }) {
  if (status.state === "ready") return null;
  return (
    <StatusNotice
      source="Voice settings"
      noticeKey="speech-engine"
      status={status.state === "error" ? "error" : "info"}
      title={status.state === "error" ? "Speech engine failed" : "Speech engine status"}
      description={status.message}
    >
      {status.state === "loading" && (
        <ProgressBar label={status.message} value={Math.round(status.progress * 100)} max={100} />
      )}
    </StatusNotice>
  );
}

/**
 * Preferences every composer in this browser follows. They used to sit in each
 * draft's settings dialog next to per-message model options, which made a
 * global choice look like it only affected that draft.
 */
export function ComposerSettings() {
  const followUp = useComposerFollowUp();
  const slashSkills = useComposerSlashSkills();
  return (
    <SettingsSection>
      <Selector
        label="While an agent is working, Enter should"
        value={followUp}
        options={[
          { value: "queue", label: "Queue the message for when it finishes" },
          { value: "steer", label: "Steer the current turn" },
        ]}
        onChange={(value) => setComposerFollowUp(value === "steer" ? "steer" : "queue")}
        width="100%"
      />
      <Text type="supporting" color="secondary">
        Steering sends your message into the turn that is already running, on providers that support
        it. Others always queue. The composer's Send now button steers once regardless.
      </Text>
      <Switch
        label="Show skills in the slash menu"
        description="List skills as /skill:name entries when you type /. $ always finds skills."
        value={slashSkills}
        onChange={setComposerSlashSkills}
      />
    </SettingsSection>
  );
}

/**
 * A group of settings. Sections that fill a whole Settings page omit the title;
 * the page header already names them.
 */
function SettingsSection({
  title,
  description,
  children,
}: {
  title?: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <VStack gap={3}>
      {(title || description) && (
        <VStack gap={0.5}>
          {title && <Heading level={3}>{title}</Heading>}
          {description && (
            <Text type="supporting" color="secondary">
              {description}
            </Text>
          )}
        </VStack>
      )}
      {children}
    </VStack>
  );
}

function isFleetBackup(bundle: BackupBundle): bundle is AgentCanvasFleetBackupBundle {
  return bundle.format === AGENT_CANVAS_FLEET_BACKUP_FORMAT;
}

function isSupportedBackup(value: unknown): value is BackupBundle {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BackupBundle>;
  if (candidate.version !== AGENT_CANVAS_BACKUP_VERSION) return false;
  if (candidate.format === AGENT_CANVAS_BACKUP_FORMAT) {
    return "tables" in candidate && Boolean(candidate.tables);
  }
  if (candidate.format === AGENT_CANVAS_FLEET_BACKUP_FORMAT) {
    return "hosts" in candidate && Array.isArray(candidate.hosts);
  }
  return false;
}

function backupHostBundles(bundle: BackupBundle | null) {
  if (!bundle) return [];
  return isFleetBackup(bundle) ? bundle.hosts.map((entry) => entry.bundle) : [bundle];
}

function importedRecordCount(result: ImportBackupResult) {
  const countLocal = (local: ImportBackupResponse) =>
    Object.values(local.tables).reduce((sum, table) => sum + table.imported, 0);
  return "scope" in result
    ? result.hosts.reduce((sum, host) => sum + countLocal(host.result), 0)
    : countLocal(result);
}

function formatDate(timestamp: string) {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toLocaleString();
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
