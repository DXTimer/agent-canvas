import React from "react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ReviewSurface } from "./ReviewSurface";
import { SourceControlPanel } from "./SourceControlPanel";
import { attachComposerContext } from "./composer-context-bridge";
import {
  Boxes,
  ClipboardList,
  FileMinus2,
  FilePen,
  FilePlus2,
  Files,
  ExternalLink,
  GitCompare,
  GitPullRequest,
  GripVertical,
  RefreshCw,
  SquareTerminal,
  X,
  type LucideIcon,
} from "lucide-react";
import type {
  DiffChangeKind,
  GitHubPullRequestRecord,
  SessionDiffResponse,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Center } from "@astryxdesign/core/Center";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { LayoutHeader } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import { SessionTerminalPane } from "../components/terminal/SessionTerminalPaneLazy";
import { getSessionDiff } from "../data/client";
import {
  deriveDiffViewModel,
  type DiffFileRow,
  type DiffLineClass,
  type DiffViewModel,
} from "../data/diff-view-model";
import {
  deriveChangedFilesSurface,
  derivePlanSurface,
  type ChangedFileEntry,
  type PlanSurfaceModel,
} from "../data/right-panel-surface-model";
import type { SessionTimelineModel } from "../data/session-timeline-model";
import { clampRightPanelWidth, type RightPanelTab } from "./right-panel-store";
import { PreviewEnvironmentSurface } from "./PreviewEnvironmentSurface";
import { SessionRelocationUnavailable } from "./SessionRelocationUnavailable";

/* eslint-disable @typescript-eslint/no-explicit-any */

const TAB_META: Record<RightPanelTab, { label: string; icon: LucideIcon }> = {
  plan: { label: "Plan", icon: ClipboardList },
  files: { label: "Files", icon: Files },
  diff: { label: "Review", icon: GitCompare },
  "pull-requests": { label: "PRs", icon: GitPullRequest },
  env: { label: "Env", icon: Boxes },
  terminal: { label: "Terminal", icon: SquareTerminal },
};

type RightPanelProps = {
  sel: any;
  activeTab: RightPanelTab;
  width: number;
  availableTabs: RightPanelTab[];
  onSetActiveTab: (tab: RightPanelTab) => void;
  onSetWidth: (width: number) => void;
  onClose: () => void;
  autoFocusTerminal: boolean;
  onTerminalFocus: () => void;
  onRequestSessionListFocus: () => void;
};

export function RightPanel({
  sel,
  activeTab,
  width,
  availableTabs,
  onSetActiveTab,
  onSetWidth,
  onClose,
  autoFocusTerminal,
  onTerminalFocus,
  onRequestSessionListFocus,
}: RightPanelProps) {
  const timeline: SessionTimelineModel = sel.timeline ?? {
    entries: [],
    pendingApprovals: [],
    pendingUserInputs: [],
    activeTurn: false,
  };
  const [dragWidth, setDragWidth] = React.useState<number | null>(null);
  const resizeRef = React.useRef<{ pointerId: number; startX: number; startWidth: number } | null>(
    null,
  );
  const shownWidth = dragWidth ?? width;
  const [narrow, setNarrow] = React.useState(
    () => typeof window !== "undefined" && window.innerWidth < 1024,
  );
  React.useEffect(() => {
    const query = window.matchMedia("(max-width: 1023px)");
    const change = () => setNarrow(query.matches);
    change();
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  const overlay = narrow && activeTab === "diff";

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
    setDragWidth(width);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = resizeRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    event.preventDefault();
    setDragWidth(clampRightPanelWidth(state.startWidth + (state.startX - event.clientX)));
  };

  const endResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = resizeRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    resizeRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const finalWidth = clampRightPanelWidth(state.startWidth + (state.startX - event.clientX));
    setDragWidth(null);
    onSetWidth(finalWidth);
  };

  const panel = (
    <HStack
      className="right-panel-astryx"
      gap={0}
      style={{
        width: overlay ? "100%" : shownWidth,
        height: overlay ? "calc(100dvh - var(--spacing-12) - var(--spacing-8))" : undefined,
      }}
      vAlign="stretch"
    >
      <Center
        className="right-panel-resize-astryx"
        style={overlay ? { display: "none" } : undefined}
        tabIndex={0}
        aria-valuenow={shownWidth}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            onSetWidth(clampRightPanelWidth(width + (event.key === "ArrowLeft" ? 20 : -20)));
          }
        }}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endResize}
        onPointerCancel={endResize}
      >
        <Icon icon={GripVertical} size="sm" />
      </Center>
      <VStack className="right-panel-body-astryx" gap={0}>
        {!overlay && (
          <LayoutHeader hasDivider padding={2}>
            <HStack gap={2} vAlign="center">
              <StackItem size="fill" className="right-panel-tabs-astryx">
                <TabList
                  aria-label="Session details"
                  value={activeTab}
                  onChange={(value) => onSetActiveTab(value as RightPanelTab)}
                  size="sm"
                  layout="fill"
                >
                  {availableTabs.map((tab) => (
                    <Tab
                      key={tab}
                      value={tab}
                      label={TAB_META[tab].label}
                      icon={<Icon icon={TAB_META[tab].icon} size="sm" />}
                    />
                  ))}
                </TabList>
              </StackItem>
              <IconButton
                label="Close panel"
                tooltip="Close panel"
                variant="ghost"
                icon={<Icon icon={X} size="sm" />}
                onClick={onClose}
              />
            </HStack>
          </LayoutHeader>
        )}
        <StackItem size="fill" className="right-panel-content-astryx">
          {activeTab === "plan" && <PlanSurface timeline={timeline} />}
          {activeTab === "files" && <FilesSurface timeline={timeline} />}
          {activeTab === "diff" &&
            (sel.reviewAvailable ? (
              <ReviewSurface
                key={sel.id}
                sessionId={sel.id}
                disabled={sel.mutationsDisabled}
                fallback={<DiffSurface sessionId={sel.id} timeline={timeline} />}
              />
            ) : (
              <DiffSurface sessionId={sel.id} timeline={timeline} />
            ))}
          {activeTab === "pull-requests" &&
            (sel.reviewAvailable ? (
              <SourceControlPanel
                sessionId={sel.id}
                onInsertContext={(context) => attachComposerContext(sel.id, context)}
                fallback={<PullRequestsSurface pullRequests={sel.pullRequests ?? []} />}
              />
            ) : (
              <PullRequestsSurface pullRequests={sel.pullRequests ?? []} />
            ))}
          {activeTab === "env" && (
            <PreviewEnvironmentSurface key={sel.id} contextId={sel.contextId} />
          )}
          {activeTab === "terminal" &&
            (sel.mutationsDisabled ? (
              <SessionRelocationUnavailable sel={sel} />
            ) : (
              <SessionTerminalPane
                key={`${sel.hostId}:${sel.id}`}
                sessionId={sel.id}
                hostId={sel.hostId}
                live={sel.live}
                autoFocus={autoFocusTerminal}
                onTerminalFocus={onTerminalFocus}
                onRequestSessionListFocus={onRequestSessionListFocus}
              />
            ))}
        </StackItem>
      </VStack>
    </HStack>
  );
  return overlay ? (
    <Dialog
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      variant="fullscreen"
      purpose="form"
    >
      <DialogHeader
        title="Review changes"
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      />
      {panel}
    </Dialog>
  ) : (
    panel
  );
}

function SurfaceScroll({ children }: { children: React.ReactNode }) {
  return (
    <VStack className="right-panel-scroll-astryx" gap={3} padding={3} isScrollable>
      {children}
    </VStack>
  );
}

function SurfaceEmpty({ title, hint }: { title: string; hint: string }) {
  return (
    <Center className="right-panel-empty-astryx" padding={5}>
      <EmptyState title={title} description={hint} isCompact />
    </Center>
  );
}

function PullRequestsSurface({ pullRequests }: { pullRequests: GitHubPullRequestRecord[] }) {
  const chronological = [...pullRequests].sort(
    (left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.number - right.number,
  );

  if (chronological.length === 0) {
    return (
      <SurfaceEmpty
        title="No pull requests detected"
        hint="Pull requests created as part of this session will appear here."
      />
    );
  }

  return (
    <SurfaceScroll>
      <HStack gap={2} vAlign="center">
        <Heading level={3}>Pull requests</Heading>
        <Token label={String(chronological.length)} color="blue" size="sm" />
        <StackItem size="fill" />
        <Text type="supporting" color="secondary">
          Oldest first
        </Text>
      </HStack>
      <List hasDividers density="compact" aria-label="Pull requests for this session">
        {chronological.map((pullRequest) => (
          <ListItem
            key={pullRequest.id}
            href={pullRequest.url}
            target="_blank"
            rel="noreferrer"
            label={pullRequest.title}
            description={`${pullRequest.repositoryFullName}#${pullRequest.number} · created ${formatPullRequestCreatedAt(pullRequest.createdAt)}`}
            startContent={
              <Token
                label={pullRequest.state}
                color={pullRequestStateColor(pullRequest.state)}
                size="sm"
              />
            }
            endContent={<Icon icon={ExternalLink} size="sm" color="secondary" />}
          />
        ))}
      </List>
    </SurfaceScroll>
  );
}

function pullRequestStateColor(state: GitHubPullRequestRecord["state"]): TokenColor {
  if (state === "merged") return "green";
  if (state === "closed") return "red";
  if (state === "draft") return "gray";
  return "blue";
}

function formatPullRequestCreatedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function PlanSurface({ timeline }: { timeline: SessionTimelineModel }) {
  const plan: PlanSurfaceModel = derivePlanSurface(timeline);
  if (plan.total === 0) {
    return (
      <SurfaceEmpty
        title="No plan yet"
        hint="Plan steps appear here as the agent proposes and works through them."
      />
    );
  }
  return (
    <SurfaceScroll>
      <HStack gap={2} vAlign="center">
        <Heading level={3}>{plan.title}</Heading>
        <StackItem size="fill" />
        <Token label={`${plan.completed}/${plan.total} done`} color="green" size="sm" />
      </HStack>
      {plan.explanation && (
        <Banner status="info" title="Plan context" description={plan.explanation} />
      )}
      <List hasDividers density="compact">
        {plan.steps.map((step, index) => (
          <ListItem
            key={index}
            label={
              <Text className={step.done ? "right-panel-plan-done-astryx" : undefined} type="body">
                {step.text}
              </Text>
            }
            startContent={
              <StatusDot
                variant={
                  step.done ? "success" : step.status === "in_progress" ? "accent" : "neutral"
                }
                label={step.done ? "Done" : step.status === "in_progress" ? "Running" : "Pending"}
                isPulsing={step.status === "in_progress"}
              />
            }
          />
        ))}
      </List>
    </SurfaceScroll>
  );
}

const FILE_CHANGE_META: Record<
  ChangedFileEntry["changeKind"],
  { color: TokenColor; label: string; icon: LucideIcon }
> = {
  created: { color: "green", label: "Created", icon: FilePlus2 },
  modified: { color: "blue", label: "Modified", icon: FilePen },
  deleted: { color: "red", label: "Deleted", icon: FileMinus2 },
};

function FilesSurface({ timeline }: { timeline: SessionTimelineModel }) {
  const files = deriveChangedFilesSurface(timeline);
  if (files.length === 0) {
    return (
      <SurfaceEmpty
        title="No changed files"
        hint="Files the agent creates, edits, or deletes show up here as it works."
      />
    );
  }
  return (
    <SurfaceScroll>
      <HStack gap={2} vAlign="center">
        <Heading level={3}>Files</Heading>
        <StackItem size="fill" />
        <Token label={`${files.length} changed`} color="blue" size="sm" />
      </HStack>
      <List hasDividers density="compact">
        {files.map((file) => {
          const meta = FILE_CHANGE_META[file.changeKind];
          return (
            <ListItem
              key={file.path}
              label={file.path}
              startContent={<Icon icon={meta.icon} size="sm" />}
              endContent={<Token label={meta.label} color={meta.color} size="sm" />}
            />
          );
        })}
      </List>
    </SurfaceScroll>
  );
}

type DiffFetchState = {
  loading: boolean;
  error: string | null;
  data: SessionDiffResponse | null;
};

const CHANGED_SET_REFETCH_DEBOUNCE_MS = 700;

function DiffSurface({
  sessionId,
  timeline,
}: {
  sessionId: string;
  timeline: SessionTimelineModel;
}) {
  const [state, setState] = React.useState<DiffFetchState>({
    loading: true,
    error: null,
    data: null,
  });
  const changedSignature = React.useMemo(
    () =>
      deriveChangedFilesSurface(timeline)
        .map((file) => `${file.path}:${file.changeKind}`)
        .join("|"),
    [timeline],
  );
  const requestIdRef = React.useRef(0);
  const load = React.useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setState((previous) => ({ loading: true, error: null, data: previous.data }));
    try {
      const data = await getSessionDiff(sessionId);
      if (requestId !== requestIdRef.current) return;
      setState({ loading: false, error: null, data });
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      setState({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        data: null,
      });
    }
  }, [sessionId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const primedRef = React.useRef(false);
  React.useEffect(() => {
    if (!primedRef.current) {
      primedRef.current = true;
      return;
    }
    const timer = setTimeout(() => void load(), CHANGED_SET_REFETCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [changedSignature, load]);

  const view = state.data ? deriveDiffViewModel(state.data) : null;
  return (
    <VStack className="right-panel-diff-astryx" gap={0}>
      <DiffHeader view={view} loading={state.loading} onRefresh={() => void load()} />
      <StackItem size="fill" className="right-panel-diff-body-astryx">
        <DiffBody state={state} view={view} onRetry={() => void load()} />
      </StackItem>
    </VStack>
  );
}

function DiffHeader({
  view,
  loading,
  onRefresh,
}: {
  view: DiffViewModel | null;
  loading: boolean;
  onRefresh: () => void;
}) {
  const showStats = view !== null && view.state === "changes";
  return (
    <LayoutHeader hasDivider padding={2}>
      <HStack gap={1} vAlign="center" wrap="wrap">
        <Heading level={3}>Diff</Heading>
        {showStats && (
          <>
            <Token
              label={`${view.filesChanged} ${view.filesChanged === 1 ? "file" : "files"}`}
              color="gray"
              size="sm"
            />
            <Token label={`+${view.additions}`} color="green" size="sm" />
            <Token label={`−${view.deletions}`} color="red" size="sm" />
            {view.baseLabel && <Token label={view.baseLabel} color="gray" size="sm" />}
            {view.truncated && <Token label="Truncated" color="yellow" size="sm" />}
          </>
        )}
        <StackItem size="fill" />
        <IconButton
          label="Refresh diff"
          tooltip="Refresh diff"
          variant="ghost"
          icon={<Icon icon={RefreshCw} size="sm" />}
          isDisabled={loading}
          onClick={onRefresh}
        />
      </HStack>
    </LayoutHeader>
  );
}

function DiffBody({
  state,
  view,
  onRetry,
}: {
  state: DiffFetchState;
  view: DiffViewModel | null;
  onRetry: () => void;
}) {
  if (state.error) {
    return (
      <Center className="right-panel-empty-astryx" padding={4}>
        <Banner
          status="error"
          title="Could not load diff"
          description={state.error}
          endContent={<Button label="Retry" variant="secondary" size="sm" onClick={onRetry} />}
        />
      </Center>
    );
  }
  if (!view) {
    return (
      <Center className="right-panel-empty-astryx" padding={5}>
        <VStack gap={3} width="100%" maxWidth={280}>
          <Text type="body" weight="semibold">
            Loading diff…
          </Text>
          <ProgressBar
            label="Computing changes against the base ref"
            isLabelHidden
            isIndeterminate
          />
        </VStack>
      </Center>
    );
  }
  if (view.state === "notGit") {
    return (
      <SurfaceEmpty
        title="Not a git worktree"
        hint="This session context has no repository, so there is no diff to show."
      />
    );
  }
  if (view.state === "empty") {
    return (
      <SurfaceEmpty
        title="No changes yet"
        hint="Edits the agent makes to tracked files show up here as a unified diff."
      />
    );
  }
  return (
    <SurfaceScroll>
      {view.files.map((file) => (
        <DiffFileBlock key={`${file.changeKind}:${file.path}`} file={file} />
      ))}
      {view.truncated && (
        <Banner
          status="warning"
          title="Diff truncated"
          description="Only a subset of the session changes is shown."
        />
      )}
    </SurfaceScroll>
  );
}

const DIFF_CHANGE_META: Record<
  DiffChangeKind,
  { color: TokenColor; label: string; icon: LucideIcon }
> = {
  created: { color: "green", label: "Created", icon: FilePlus2 },
  modified: { color: "blue", label: "Modified", icon: FilePen },
  deleted: { color: "red", label: "Deleted", icon: FileMinus2 },
  renamed: { color: "blue", label: "Renamed", icon: FilePen },
};

function DiffFileBlock({ file }: { file: DiffFileRow }) {
  const meta = DIFF_CHANGE_META[file.changeKind];
  const pathLabel =
    file.changeKind === "renamed" && file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
  const code = file.hunks
    .flatMap((hunk) => [
      hunk.headerText,
      ...hunk.lines.map((line) => `${diffLineMarker(line.cls)}${line.text}`),
    ])
    .join("\n");

  return (
    <Card padding={0}>
      <VStack gap={0}>
        <HStack gap={2} padding={2} vAlign="center" wrap="wrap">
          <Icon icon={meta.icon} size="sm" />
          <Token label={meta.label} color={meta.color} size="sm" />
          <Text type="supporting" weight="semibold">
            {pathLabel}
          </Text>
          <StackItem size="fill" />
          <Token label={`+${file.additions}`} color="green" size="sm" />
          <Token label={`−${file.deletions}`} color="red" size="sm" />
        </HStack>
        {file.binary ? (
          <EmptyState isCompact title="Binary file" />
        ) : code ? (
          <CodeBlock
            code={code}
            language="diff"
            container="section"
            size="sm"
            width="100%"
            maxHeight={420}
            hasCopyButton
          />
        ) : (
          <EmptyState isCompact title="No line changes" />
        )}
        {file.truncated && (
          <Banner status="warning" title="File diff truncated" container="section" />
        )}
      </VStack>
    </Card>
  );
}

function diffLineMarker(lineClass: DiffLineClass): string {
  if (lineClass === "add") return "+";
  if (lineClass === "del") return "-";
  return " ";
}
