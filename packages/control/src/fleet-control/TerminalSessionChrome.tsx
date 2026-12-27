import { useEffect, useState } from "react";
import {
  Blocks,
  Check,
  Copy,
  FileDiff,
  FolderOpen,
  GitFork,
  GitPullRequest,
  Info,
  MoreHorizontal,
  MonitorUp,
  PanelRight,
  Repeat,
  Pencil,
  Play,
  ShieldAlert,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import type { LatestReply } from "../speech/latest-reply";
import { useSpeech } from "../speech/use-speech";
import { SessionLibraryOverlayDialog } from "./SessionLibraryOverlayDialog";
import { openSessionComposerPanel } from "./session-composer-panels";
import { ProviderDiagnostics } from "./ProviderDiagnostics";
import { conversationClient } from "../data/client-conversation";
import { MessageTransport, preparingLabel } from "./SpeechTransport";
import { Divider } from "@astryxdesign/core/Divider";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { LayoutHeader } from "@astryxdesign/core/Layout";
import { Popover } from "@astryxdesign/core/Popover";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { providerMarkForKind } from "../ui/ProviderIcon";
import { TruncatedHeading, TruncatedText } from "../ui/TruncatedText";
import { ShareControl } from "../deployment/ShareControl";
import { SessionProfileHeader } from "./ProviderProfileHeader";
import { useSessionProfiles } from "./SessionProfileScope";

/* eslint-disable @typescript-eslint/no-explicit-any */

type PrimarySurfaceToggle = {
  value: "activity" | "terminal";
  onChange: (surface: "activity" | "terminal") => void;
};

type RightPanelToggle = {
  open: boolean;
  onToggle: () => void;
  onOpenPullRequests: () => void;
  onOpenReview?: () => void;
};

type TerminalSessionChromeOptions = {
  sel: any;
  /**
   * The reply a "read the latest" control would read, or null to offer none.
   *
   * Passed in rather than derived here: the terminal has no message structure
   * to point at, so which reply this means is a decision about the timeline,
   * and it belongs with the surface that owns the timeline.
   */
  latestReply?: LatestReply | null;
  primarySurface?: PrimarySurfaceToggle | null;
  rightPanel?: RightPanelToggle | null;
};

function sessionStatusVariant(status: string): StatusDotVariant {
  if (/fail|error|blocked/i.test(status)) return "error";
  if (/running|active|working/i.test(status)) return "accent";
  if (/review|done|complete|success/i.test(status)) return "success";
  if (/wait|attention|pending|input/i.test(status)) return "warning";
  return "neutral";
}

export function TerminalSessionChrome({
  sel,
  latestReply,
  primarySurface,
  rightPanel,
}: TerminalSessionChromeOptions) {
  const profiles = useSessionProfiles(sel.id);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(sel.name);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState("");
  const statusLabel = sel.statusShort
    ? sel.statusShort.toLowerCase().replace(/^\w/u, (letter: string) => letter.toUpperCase())
    : "Unknown";

  useEffect(() => {
    if (!editingName) setNameDraft(sel.name);
  }, [editingName, sel.name]);

  const cancelRename = () => {
    setEditingName(false);
    setNameDraft(sel.name);
    setRenameError("");
  };
  const submitRename = async () => {
    const title = nameDraft.replace(/\s+/gu, " ").trim();
    if (!title || title === sel.name) {
      cancelRename();
      return;
    }
    setRenameBusy(true);
    setRenameError("");
    try {
      await sel.onRename(title);
      setEditingName(false);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setRenameBusy(false);
    }
  };

  return (
    <>
      {/* A single header: flexible title/status | surface switch | compact actions.
          Keep the 288px session list; wrap this row only when its pane gets narrow. */}
      <LayoutHeader hasDivider padding={0} data-testid="session-header">
        <HStack gap={3} paddingInline={4} paddingBlock={3} vAlign="center" wrap="wrap">
          <StackItem size="fill" style={{ minWidth: "min(100%, calc(var(--spacing-10) * 4))" }}>
            {editingName ? (
              <HStack gap={1} vAlign="center">
                <TextInput
                  label="Session name"
                  isLabelHidden
                  value={nameDraft}
                  isDisabled={renameBusy || sel.mutationsDisabled}
                  onChange={setNameDraft}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void submitRename();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelRename();
                    }
                  }}
                  hasAutoFocus
                  width="100%"
                />
                <Button
                  label="Save"
                  variant="primary"
                  size="sm"
                  isLoading={renameBusy}
                  isDisabled={!nameDraft.trim() || sel.mutationsDisabled}
                  onClick={() => void submitRename()}
                />
                <IconButton
                  label="Cancel session rename"
                  tooltip="Cancel session rename"
                  variant="ghost"
                  size="sm"
                  icon={<Icon icon={X} size="sm" />}
                  isDisabled={renameBusy}
                  onClick={cancelRename}
                />
              </HStack>
            ) : (
              <VStack gap={1}>
                <TruncatedHeading level={3} maxLines={1} wordBreak="break-word" title={sel.name}>
                  {sel.name}
                </TruncatedHeading>
                <HStack gap={1.5} vAlign="center" wrap="wrap">
                  <StatusDot
                    variant={sessionStatusVariant(sel.statusShort)}
                    label={statusLabel}
                    isPulsing={sessionStatusVariant(sel.statusShort) === "accent"}
                  />
                  <Text type="supporting" color="secondary">
                    {statusLabel}
                  </Text>
                  {sel.dispositionLabel &&
                    sel.dispositionLabel.toLowerCase() !== sel.statusShort?.toLowerCase() && (
                      <Token
                        label={sel.dispositionLabel}
                        color={sel.disposition === "discarded" ? "gray" : "green"}
                        size="sm"
                      />
                    )}
                  {!profiles && providerMarkForKind(sel.providerKind) && (
                    <Icon
                      icon={providerMarkForKind(sel.providerKind)!}
                      size="sm"
                      label={sel.providerLabel}
                    />
                  )}
                  {sel.runtimePolicyTone === "danger" && (
                    <Token
                      label="Full access"
                      color="red"
                      size="sm"
                      icon={<Icon icon={ShieldAlert} size="sm" />}
                      description={sel.runtimePolicyTitle}
                    />
                  )}
                  {sel.contextRemoved && <Token label="Workspace removed" color="gray" size="sm" />}
                </HStack>
              </VStack>
            )}
          </StackItem>
          {sel.role !== "maestro" && <SessionProfileHeader sessionId={sel.id} />}
          <HStack gap={1} vAlign="center" wrap="wrap" maxWidth="100%">
            {primarySurface && (
              <SegmentedControl
                label="Primary session surface"
                value={primarySurface.value}
                onChange={(value) => primarySurface.onChange(value as "activity" | "terminal")}
                size="sm"
              >
                <SegmentedControlItem value="activity" label="Activity" />
                <SegmentedControlItem value="terminal" label="Terminal" />
              </SegmentedControl>
            )}
            {rightPanel?.onOpenReview && (
              <IconButton
                label="Review changes"
                tooltip="Review changes"
                variant="ghost"
                size="sm"
                icon={<Icon icon={FileDiff} size="sm" />}
                onClick={rightPanel.onOpenReview}
              />
            )}
            {sel.pullRequestSummary?.total > 0 && rightPanel && (
              <Button
                aria-label={`Show ${sel.pullRequestSummary.total} pull request${sel.pullRequestSummary.total === 1 ? "" : "s"} for this session`}
                label={`${sel.pullRequestSummary.total} PR${sel.pullRequestSummary.total === 1 ? "" : "s"}`}
                tooltip={`${sel.pullRequestSummary.total} pull requests · ${sel.pullRequestSummary.merged} merged`}
                variant="ghost"
                size="sm"
                icon={<Icon icon={GitPullRequest} size="sm" />}
                onClick={rightPanel.onOpenPullRequests}
              />
            )}
            {!sel.restartDisabled && !sel.mutationsDisabled && (
              <Button
                label="Resume"
                tooltip={sel.restartTitle}
                variant="secondary"
                size="sm"
                isIconOnly
                icon={<Icon icon={Play} size="sm" />}
                isDisabled={!!profiles?.operation && profiles.operation.phase !== "paused"}
                onClick={
                  profiles?.operation?.phase === "paused"
                    ? () => void profiles.resume()
                    : sel.onRestart
                }
              />
            )}
            {!sel.stopDisabled && !sel.mutationsDisabled && (
              <Button
                label="Stop"
                tooltip="Stop session"
                variant="ghost"
                size="sm"
                isIconOnly
                icon={<Icon icon={Square} size="sm" />}
                isDisabled={
                  profiles?.operation?.phase === "cancelling" ||
                  profiles?.operation?.phase === "resuming"
                }
                onClick={
                  profiles?.operation?.phase === "switching"
                    ? () => void profiles.cancel()
                    : sel.onStop
                }
              />
            )}
            <LatestReplySpeakControl latestReply={latestReply ?? null} />
            {rightPanel && (
              <IconButton
                label={rightPanel.open ? "Hide session panel" : "Show session panel"}
                tooltip={rightPanel.open ? "Hide panel" : "Show panel"}
                variant={rightPanel.open ? "secondary" : "ghost"}
                size="sm"
                icon={<Icon icon={PanelRight} size="sm" />}
                onClick={rightPanel.onToggle}
                aria-pressed={rightPanel.open}
              />
            )}
            {sel.id && <ShareControl kind="session" id={sel.id} />}
            <SessionMetadataPopover sel={sel} />
            <SessionActionsPopover
              sel={sel}
              onRename={() => {
                setNameDraft(sel.name);
                setRenameError("");
                setEditingName(true);
              }}
            />
          </HStack>
        </HStack>
        {renameError && (
          <HStack gap={1.5} paddingInline={4} paddingBlock={2} vAlign="center">
            <StatusDot variant="error" label="Rename failed" />
            <Text type="supporting" role="alert">
              Rename failed: {renameError}
            </Text>
          </HStack>
        )}
        {(sel.cleanupWorkspaceStatus || sel.working || sel.relocation?.operation) && (
          <HStack gap={3} paddingInline={4} paddingBlock={2} vAlign="center" wrap="wrap">
            {sel.cleanupWorkspaceStatus && (
              <HStack gap={1.5} vAlign="center">
                <StatusDot
                  variant={sel.cleanupWorkspaceStatus.error ? "error" : "accent"}
                  label={sel.cleanupWorkspaceStatus.message}
                />
                <Text type="supporting" color="secondary">
                  {sel.cleanupWorkspaceStatus.message}
                  {sel.cleanupWorkspaceStatus.queuePosition
                    ? ` · queue ${sel.cleanupWorkspaceStatus.queuePosition}`
                    : ""}
                </Text>
              </HStack>
            )}
            <SessionRelocationStatus sel={sel} />
            {sel.working && (
              <HStack gap={1.5} vAlign="center">
                <StatusDot variant="accent" label={sel.workingLabel} isPulsing />
                <Text type="supporting" color="secondary">
                  {sel.workingLabel}
                </Text>
              </HStack>
            )}
          </HStack>
        )}
      </LayoutHeader>
    </>
  );
}

function SessionRelocationStatus({ sel }: { sel: any }) {
  const relocation = sel.relocation;
  if (!relocation?.operation) return null;
  const operation = relocation.operation;
  const failed = operation.phase === "failed" || relocation.retryable;
  const completed = operation.phase === "completed";
  const statusLabel =
    relocation.active && !failed
      ? `Moving · ${relocation.phaseLabel}`
      : `Relocation ${relocation.phaseLabel}`;
  return (
    <HStack gap={1} vAlign="center" wrap="wrap">
      <StatusDot
        variant={failed ? "error" : completed ? "success" : "accent"}
        label={statusLabel}
        isPulsing={!failed && !completed}
      />
      <Text type="supporting" color="secondary">
        {statusLabel}
      </Text>
      <Token
        label={
          completed
            ? `Authoritative: ${relocation.authoritativeHost}`
            : relocation.routeLabel || relocation.continuityLabel
        }
        color={failed ? "red" : completed ? "green" : "blue"}
        size="sm"
        description={`${relocation.continuityLabel}. ${operation.message}`}
      />
      {relocation.retryable && (
        <Button label="Retry" variant="secondary" size="sm" onClick={relocation.onRetry} />
      )}
    </HStack>
  );
}

function TerminalReviewAction({ sel }: TerminalSessionChromeOptions) {
  if (sel.review?.loading) {
    return (
      <HStack gap={1.5} vAlign="center">
        <StatusDot variant="neutral" label="Loading review…" />
        <Text type="supporting" color="secondary">
          Loading review…
        </Text>
      </HStack>
    );
  }
  if (sel.review?.error) {
    return (
      <HStack gap={1.5} vAlign="center">
        <StatusDot variant="error" label="Review unavailable" />
        <Text type="supporting" color="secondary">
          Review unavailable
        </Text>
      </HStack>
    );
  }
  if (!sel.review) return null;

  return (
    <HStack gap={1} vAlign="center">
      {sel.review.errorCount > 0 && (
        <Token label={`${sel.review.errorCount} errors`} color="red" size="sm" />
      )}
      {sel.review.reviewed ? (
        <Token label="Done" color="green" size="sm" />
      ) : (
        <Button
          label="Mark done"
          variant="secondary"
          size="sm"
          isDisabled={sel.mutationsDisabled}
          onClick={sel.review.onMarkReviewed}
        />
      )}
    </HStack>
  );
}

/**
 * Protocol diagnostics are for debugging a misbehaving provider, so they live
 * with the session's other metadata instead of above the composer. Read once
 * when the metadata opens; older daemons without structured state show nothing.
 */
function SessionProviderDiagnostics({ sessionId }: { sessionId: string }) {
  const [value, setValue] = useState<unknown>();
  useEffect(() => {
    let disposed = false;
    conversationClient
      .state(sessionId)
      .then((result) => {
        if (!disposed && result.protocolVersion === 1)
          setValue({
            ...(result.catalog.metadata?.protocolDiagnostics as object | undefined),
            codexRuntime: result.catalog.metadata?.codexRuntime,
          });
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [sessionId]);
  return <ProviderDiagnostics value={value} />;
}

function SessionMetadataPopover({ sel }: { sel: any }) {
  return (
    <Popover
      label="Session metadata"
      placement="below"
      alignment="end"
      width="min(calc(var(--spacing-10) * 10.5), calc(100vw - var(--spacing-6)))"
      content={<SessionMetadataContent sel={sel} />}
    >
      <IconButton
        label="Session metadata"
        tooltip="Session metadata"
        variant="ghost"
        size="sm"
        icon={<Icon icon={Info} size="sm" />}
      />
    </Popover>
  );
}

export function SessionMetadataContent({ sel }: { sel: any }) {
  const [copied, setCopied] = useState("");
  const copy = (key: string, value: string) => {
    if (!value || typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopied(key);
        window.setTimeout(() => setCopied((current) => (current === key ? "" : current)), 1200);
      })
      .catch(() => undefined);
  };

  return (
    <VStack gap={3} data-testid="session-metadata-content">
      <VStack gap={1.5}>
        <Text type="label" weight="semibold">
          Session
        </Text>
        <MetadataRow label="Status" value={sel.statusShort} />
        {sel.attachmentLabel && <MetadataRow label="Attachment" value={sel.attachmentLabel} />}
        {sel.runtimePolicyLabel && (
          <MetadataRow label="Runtime policy" value={sel.runtimePolicyLabel} />
        )}
        {sel.providerLabel && <MetadataRow label="Provider" value={sel.providerLabel} />}
        {sel.pullRequestSummary?.total > 0 && (
          <MetadataRow
            label="Pull requests"
            value={`${sel.pullRequestSummary.total} total · ${sel.pullRequestSummary.open} open · ${sel.pullRequestSummary.merged} merged`}
          />
        )}
      </VStack>

      <Divider />

      <VStack gap={1.5}>
        <Text type="label" weight="semibold">
          Workspace
        </Text>
        <MetadataRow label="Machine" value={sel.host} />
        <MetadataRow label="Project" value={sel.project} />
        {sel.workspaceCopiesLabel && (
          <MetadataRow label="Workspace copies" value={sel.workspaceCopiesLabel} />
        )}
        <MetadataRow
          label="Branch"
          value={sel.review?.branch || sel.branch}
          onCopy={() => copy("branch", sel.review?.branch || sel.branch)}
          copied={copied === "branch"}
        />
        {sel.review?.worktree && (
          <MetadataRow
            label="Worktree"
            value={sel.review.worktree}
            onCopy={() => copy("worktree", sel.review.worktree)}
            copied={copied === "worktree"}
          />
        )}
      </VStack>

      {sel.review && (
        <>
          <Divider />
          <VStack gap={1.5}>
            <Text type="label" weight="semibold">
              Review
            </Text>
            {sel.review.summary && <MetadataRow label="Outcome" value={sel.review.summary} />}
            <MetadataRow label="Changed files" value={String(sel.review.changedPaths.length)} />
            <MetadataRow label="Artifacts" value={String(sel.review.artifacts.length)} />
            <MetadataRow label="Warnings" value={String(sel.review.warningCount)} />
            <MetadataRow label="Errors" value={String(sel.review.errorCount)} />
            {!!sel.review.changedPaths.length && (
              <TruncatedText
                type="supporting"
                color="secondary"
                maxLines={3}
                title={sel.review.changedPaths.join(" · ")}
              >
                {sel.review.changedPaths.join(" · ")}
              </TruncatedText>
            )}
          </VStack>
        </>
      )}

      {sel.forked && (
        <>
          <Divider />
          <VStack gap={1.5}>
            <Text type="label" weight="semibold">
              Lineage
            </Text>
            <MetadataRow
              label="Parent session"
              value={sel.parentSessionId}
              onCopy={() => copy("parent", sel.parentSessionId)}
              copied={copied === "parent"}
            />
          </VStack>
        </>
      )}
      {sel.id && <SessionProviderDiagnostics sessionId={sel.id} />}
    </VStack>
  );
}

function MetadataRow({
  label,
  value,
  onCopy,
  copied = false,
}: {
  label: string;
  value: string;
  onCopy?: () => void;
  copied?: boolean;
}) {
  return (
    <HStack gap={2} vAlign="center">
      <Text type="supporting" color="secondary">
        {label}
      </Text>
      <StackItem size="fill" />
      <TruncatedText type="supporting" maxLines={1} title={value || undefined}>
        {value || "—"}
      </TruncatedText>
      {onCopy && (
        <IconButton
          label={copied ? `${label} copied` : `Copy ${label.toLowerCase()}`}
          tooltip={copied ? "Copied" : `Copy ${label.toLowerCase()}`}
          variant="ghost"
          size="sm"
          icon={<Icon icon={copied ? Check : Copy} size="sm" />}
          onClick={onCopy}
        />
      )}
    </HStack>
  );
}

function SessionActionsPopover({ sel, onRename }: { sel: any; onRename: () => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);
  return (
    <>
      {overlayOpen && (
        <SessionLibraryOverlayDialog
          sel={sel}
          isOpen={overlayOpen}
          onClose={() => setOverlayOpen(false)}
        />
      )}
      <Popover
        label="More session actions"
        placement="below"
        alignment="end"
        width="calc(var(--spacing-10) * 6)"
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        content={
          <VStack gap={1}>
            {sel.id && (
              <Button
                label="Rename session"
                aria-label="Rename session"
                variant="ghost"
                size="sm"
                icon={<Icon icon={Pencil} size="sm" />}
                isDisabled={sel.mutationsDisabled || sel.ownerOnlyDisabled}
                onClick={() => {
                  setIsOpen(false);
                  onRename();
                }}
              />
            )}
            {!sel.openWorktreeDisabled && !sel.mutationsDisabled && (
              <Button
                label="Open worktree"
                variant="ghost"
                size="sm"
                icon={<Icon icon={FolderOpen} size="sm" />}
                onClick={() => {
                  setIsOpen(false);
                  sel.onOpenWorktree();
                }}
              />
            )}
            {sel.showReview && <TerminalReviewAction sel={sel} />}
            <Divider />
            {sel.onAddHeartbeat &&
              sel.adapterSessionId &&
              ["claude-sdk", "codex-app-server"].includes(sel.providerTransport) &&
              !sel.mutationsDisabled && (
                <Button
                  label="Add heartbeat"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setIsOpen(false);
                    sel.onAddHeartbeat();
                  }}
                />
              )}
            <Button
              label="Fork session"
              tooltip={sel.forkTitle}
              variant="ghost"
              size="sm"
              icon={<Icon icon={GitFork} size="sm" />}
              isDisabled={sel.forkDisabled || sel.mutationsDisabled}
              onClick={() => {
                setIsOpen(false);
                sel.onFork();
              }}
            />
            <Button
              label="MCP servers…"
              tooltip={
                sel.libraryOverlay?.supported
                  ? "Attach Library MCP servers to this session"
                  : "This provider transport does not support session Library overlays."
              }
              variant="ghost"
              size="sm"
              icon={<Icon icon={Blocks} size="sm" />}
              isDisabled={
                !sel.libraryOverlay?.supported || sel.mutationsDisabled || sel.ownerOnlyDisabled
              }
              onClick={() => {
                setIsOpen(false);
                setOverlayOpen(true);
              }}
            />
            {sel.providerKind === "codex-cli" && sel.id && (
              <Button
                label="Switch provider profile…"
                tooltip="Continue this conversation with another Codex profile"
                variant="ghost"
                size="sm"
                icon={<Icon icon={Repeat} size="sm" />}
                isDisabled={sel.mutationsDisabled}
                onClick={() => {
                  setIsOpen(false);
                  openSessionComposerPanel(sel.id, "provider");
                }}
              />
            )}
            <Button
              label="Continue on another host…"
              tooltip={
                sel.relocation?.unavailableReason || "Choose a target host and run preflight"
              }
              variant="ghost"
              size="sm"
              icon={<Icon icon={MonitorUp} size="sm" />}
              isDisabled={
                sel.ownerOnlyDisabled || (!sel.relocation?.canStart && !sel.relocation?.operation)
              }
              onClick={() => {
                setIsOpen(false);
                sel.relocation?.onOpen();
              }}
            />
            {(sel.canMarkDone || sel.canDiscard) && (
              <>
                <Divider />
                {sel.canMarkDone && (
                  <Button
                    label="Mark done"
                    variant="ghost"
                    size="sm"
                    icon={<Icon icon={Check} size="sm" />}
                    isDisabled={sel.mutationsDisabled}
                    onClick={() => {
                      setIsOpen(false);
                      sel.onMarkDone();
                    }}
                  />
                )}
                {sel.canDiscard && (
                  <Button
                    label="Discard run"
                    tooltip="Close this run without accepting its workspace changes"
                    variant="destructive"
                    size="sm"
                    icon={<Icon icon={X} size="sm" />}
                    isDisabled={sel.mutationsDisabled}
                    onClick={() => {
                      setIsOpen(false);
                      sel.onDiscard();
                    }}
                  />
                )}
              </>
            )}
            <Divider />
            <Button
              label={sel.cleanupWorkspaceLabel}
              tooltip={sel.cleanupWorkspaceTitle}
              variant="destructive"
              size="sm"
              icon={<Icon icon={Trash2} size="sm" />}
              isDisabled={
                sel.cleanupWorkspaceDisabled || sel.mutationsDisabled || sel.ownerOnlyDisabled
              }
              onClick={() => {
                setIsOpen(false);
                sel.onCleanupWorkspace();
              }}
            />
          </VStack>
        }
      >
        <IconButton
          label="More session actions"
          tooltip="More session actions"
          variant="ghost"
          size="sm"
          icon={<Icon icon={MoreHorizontal} size="sm" />}
        />
      </Popover>
    </>
  );
}

/**
 * Read the latest reply aloud, from the session toolbar.
 *
 * This exists because the terminal is a character grid the agent repaints, not
 * a list of messages. There is nothing in it to hang a per-message button off,
 * and no way to say "that reply, three back" from inside it. The one unit that
 * is well defined for someone working in the terminal is the reply that just
 * finished, so that is what the button plays.
 *
 * Once something is playing it becomes the full transport, and it does so for
 * WHATEVER is playing, not only for the reply this button would have started.
 * There is one player per session, so a reply started from a bubble in the rich
 * view keeps its controls here after switching to the terminal.
 */
function LatestReplySpeakControl({ latestReply }: { latestReply: LatestReply | null }) {
  const speech = useSpeech();

  if (!speech.isSupported) return null;
  if (speech.speakingKey && !speech.isPreparing) {
    return <MessageTransport speechKey={speech.speakingKey} />;
  }
  if (!latestReply) return null;

  const isPreparing = speech.speakingKey === latestReply.key && speech.isPreparing;
  const label = isPreparing
    ? preparingLabel(speech.engineStatus, speech.preparingReason)
    : "Read the latest reply aloud";

  return (
    <Button
      label={label}
      tooltip={label}
      variant="ghost"
      size="sm"
      isIconOnly
      // The spinner stays clickable: waiting out a model download or a rewrite
      // with no way to cancel is the worst version of this state.
      isLoading={isPreparing}
      isInterruptible
      icon={<Icon icon={isPreparing ? Square : Volume2} size="sm" />}
      onClick={() =>
        isPreparing ? speech.stop() : speech.speak(latestReply.key, latestReply.text)
      }
    />
  );
}
