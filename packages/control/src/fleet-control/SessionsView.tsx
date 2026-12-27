import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import {
  ChevronDown,
  GitFork,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Plus,
  Search,
  X,
} from "lucide-react";

import { Badge } from "@astryxdesign/core/Badge";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Layout, LayoutContent, LayoutHeader, LayoutPanel } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import type { StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { TruncatedText } from "../ui/TruncatedText";
import { isTypingTarget } from "./keyboard-shortcuts";
import { BulkSessionsView } from "./BulkSessionsView";
import { SessionDiscoveryButton } from "./SessionDiscoveryButton";
import { SessionRowName } from "./SessionRowName";
import { SessionActivitySignals, sessionActivityLabel } from "./SessionActivitySignals";
import type { Session } from "./types";
import type { FleetControlRenderModel } from "./fleet-control-render-model";
import type { Status } from "./types";

/* eslint-disable @typescript-eslint/no-explicit-any */

type SessionsViewRenderers = {
  renderCompose: (v: any) => any;
  renderTerminal: (v: any) => any;
};

export function renderSessionsView(v: any, renderers: SessionsViewRenderers) {
  return <SessionsView v={v} renderers={renderers} />;
}

function SessionsView({ v: desktop, renderers }: { v: any; renderers: SessionsViewRenderers }) {
  const narrow = useMediaQuery("(max-width: 768px)");
  const claimSessionListFocus = desktop.claimSessionListFocus;
  const [narrowListOpen, setNarrowListOpen] = useState<boolean | undefined>(undefined);
  const previousRegion = useRef(desktop.sessionKeyboardRegion);
  const hasDetail = Boolean(desktop.sel || desktop.composing || desktop.bulkSelection);
  useEffect(() => {
    setNarrowListOpen(undefined);
  }, [narrow, desktop.sel?.id, desktop.composing]);
  useEffect(() => {
    if (narrow && previousRegion.current !== desktop.sessionKeyboardRegion) {
      setNarrowListOpen(desktop.sessionKeyboardRegion === "list");
    }
    previousRegion.current = desktop.sessionKeyboardRegion;
  }, [narrow, desktop.sessionKeyboardRegion]);
  useEffect(() => {
    if (!narrow) return;
    const focusFilter = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        isTypingTarget(event.target)
      )
        return;
      // Handle the existing list shortcut without changing the desktop preference.
      event.preventDefault();
      event.stopPropagation();
      setNarrowListOpen(true);
      claimSessionListFocus?.();
      requestAnimationFrame(() =>
        document.querySelector<HTMLInputElement>("[data-session-filter]")?.focus(),
      );
    };
    window.addEventListener("keydown", focusFilter, true);
    return () => window.removeEventListener("keydown", focusFilter, true);
  }, [narrow, claimSessionListFocus]);
  const v = narrow
    ? {
        ...desktop,
        sessionSidepanelCollapsed: narrowListOpen === undefined ? hasDetail : !narrowListOpen,
        toggleSessionSidepanel: () => setNarrowListOpen((open) => !(open ?? !hasDetail)),
        focusSessionList: () => {
          setNarrowListOpen(true);
          desktop.claimSessionListFocus?.();
          requestAnimationFrame(() => document.getElementById("sessions-listbox")?.focus());
        },
      }
    : desktop;
  const navigate = () => {
    if (narrow) setNarrowListOpen(false);
  };
  return (
    // Desktop: 288px navigation | flexible workspace | optional 420px review.
    // Below 768px the existing session list becomes a full-width navigation surface.
    <VStack height="100%" gap={0} data-collapsed={v.sessionSidepanelCollapsed ? "true" : "false"}>
      <Layout
        height="fill"
        start={
          v.sessionSidepanelCollapsed ? null : (
            <SessionListPanel v={v} onNavigate={navigate} fullWidth={narrow} />
          )
        }
        header={
          narrow && (
            <LayoutHeader hasDivider padding={3}>
              <HStack gap={2} vAlign="center">
                {v.sessionSidepanelCollapsed && (
                  <IconButton
                    label="Expand session sidepanel"
                    tooltip="Expand session sidepanel"
                    size="sm"
                    variant="ghost"
                    icon={<Icon icon={PanelLeftOpen} size="sm" />}
                    onClick={v.toggleSessionSidepanel}
                  />
                )}
                <Text type="supporting" color="secondary">
                  Sessions
                </Text>
                <Text type="supporting" color="disabled">
                  /
                </Text>
                <TruncatedText type="supporting" maxLines={1}>
                  {v.composing
                    ? "New session"
                    : v.bulkSelection
                      ? "Selected sessions"
                      : v.sel?.name || "Workspace"}
                </TruncatedText>
                <StackItem size="fill" />
                <Text type="supporting" color="secondary">
                  {v.sessionListCount} total
                </Text>
              </HStack>
            </LayoutHeader>
          )
        }
        content={
          <LayoutContent
            padding={0}
            isScrollable={false}
            style={{ display: narrow && !v.sessionSidepanelCollapsed ? "none" : undefined }}
          >
            <VStack height="100%" gap={0}>
              <StackItem size="fill" isScrollable>
                <VStack height="100%" gap={0}>
                  {v.composing && renderers.renderCompose(v)}
                  {v.bulkSelection && <BulkSessionsView model={v.bulkSelection} />}
                  {v.showTerminal && !v.bulkSelection && renderers.renderTerminal(v)}
                </VStack>
              </StackItem>
              {v.bulkSessionNotice && (
                <StatusNotice
                  source="Sessions"
                  container="section"
                  status={v.bulkSessionNotice.tone === "success" ? "success" : "warning"}
                  title={v.bulkSessionNotice.text}
                  isDismissable
                  onDismiss={v.dismissBulkSessionNotice}
                />
              )}
            </VStack>
          </LayoutContent>
        }
      />
    </VStack>
  );
}

// Surfaces "no results" vs "N of M machines responded" so an unreachable host's
// sessions don't just silently vanish from the list. Any of the three partial
// signals (bootstrap freshness, the paged session history, or an in-flight
// search) is enough to show the indicator; the description prefers the most
// specific message available.
function SessionsPartialBanner({
  v,
}: {
  v: Pick<
    FleetControlRenderModel,
    | "fleetFreshness"
    | "sessionsPagePartial"
    | "sessionSearchPartial"
    | "sessionSearchFailureMessage"
  >;
}) {
  if (v.fleetFreshness) {
    return (
      <StatusNotice
        source="Sessions"
        status="warning"
        title="Partial fleet result"
        description={v.fleetFreshness.title}
      />
    );
  }
  if (v.sessionsPagePartial) {
    return (
      <StatusNotice
        source="Sessions"
        status="warning"
        title="Partial fleet result"
        description="Some hosts did not respond — session history may be incomplete."
      />
    );
  }
  if (v.sessionSearchPartial) {
    return (
      <StatusNotice
        source="Sessions"
        status="warning"
        title="Partial search result"
        description={v.sessionSearchFailureMessage || "Some hosts did not respond to this search."}
      />
    );
  }
  return null;
}

function SessionListPanel({
  v,
  onNavigate,
  fullWidth = false,
}: {
  v: any;
  onNavigate: () => void;
  fullWidth?: boolean;
}) {
  return (
    <LayoutPanel
      width={fullWidth ? "100%" : "calc(var(--spacing-12) * 6)"}
      padding={0}
      hasDivider={!fullWidth}
      isScrollable={false}
      role="complementary"
      label="Session sidepanel"
      data-collapsed="false"
      className={fullWidth ? undefined : "sessions-list-pane"}
    >
      <VStack height="100%" gap={0}>
        <VStack gap={3} padding={4}>
          <HStack gap={2} vAlign="center">
            <Heading level={3}>Sessions</Heading>
            <Badge label={String(v.sessionListCount)} />
            <StackItem size="fill" />
            {v.sessionHostFilter && (
              <Button
                label={v.sessionHostFilter.label}
                tooltip={`Showing ${v.sessionHostFilter.label} sessions. Click to show all hosts.`}
                variant="ghost"
                size="sm"
                endContent={<Icon icon={X} size="sm" />}
                onClick={v.sessionHostFilter.clear}
              />
            )}
            <IconButton
              label="Collapse session sidepanel"
              tooltip="Collapse session sidepanel"
              size="sm"
              variant="ghost"
              icon={<Icon icon={PanelLeftClose} size="sm" />}
              onClick={v.toggleSessionSidepanel}
            />
          </HStack>
          <SessionsPartialBanner v={v} />
          {v.sessionSearchError && (
            <StatusNotice
              source="Sessions"
              status="error"
              title="Session search unavailable"
              description={v.sessionSearchError}
            />
          )}
          <HStack gap={1.5} vAlign="center">
            <StackItem size="fill">
              <TextInput
                data-session-filter="true"
                label="Filter sessions"
                isLabelHidden
                size="sm"
                width="100%"
                value={v.query}
                onChange={(value, event) => v.onQuery(event ?? { target: { value } })}
                placeholder="Search sessions"
                startIcon={<Icon icon={Search} size="sm" />}
                isLoading={v.sessionSearchLoading}
                hasClear
              />
            </StackItem>
            <Button
              label="New"
              size="sm"
              variant="primary"
              icon={<Icon icon={Plus} size="sm" />}
              onClick={() => {
                v.newSession();
                onNavigate();
              }}
            />
          </HStack>
          <SessionDiscoveryButton onOpenSession={v.openDiscoveredSession} />
        </VStack>

        <StackItem
          id="sessions-listbox"
          size="fill"
          isScrollable
          role="listbox"
          aria-label="Sessions"
          aria-multiselectable="true"
          aria-activedescendant={v.sel?.id ? `session-option-${v.sel.id}` : undefined}
          tabIndex={0}
          onFocusCapture={v.claimSessionListFocus}
          onPointerDownCapture={v.onSessionListInteraction}
          onKeyDownCapture={v.onSessionListInteraction}
          onWheelCapture={v.onSessionListInteraction}
        >
          <VStack gap={6} padding={3}>
            {Boolean(v.frequentRows?.length) && (
              <VStack as="section" gap={3} aria-label="Frequent sessions">
                <HStack gap={1.5} paddingInline={1} vAlign="center">
                  <Text type="label" weight="semibold">
                    Frequent
                  </Text>
                  <Text type="supporting" color="secondary" hasTabularNumbers>
                    {v.frequentRows.length}
                  </Text>
                </HStack>
                <List density="balanced">
                  {v.frequentRows.map((row: any) => (
                    <SessionListRow
                      key={row.id}
                      row={row}
                      status={row.status}
                      statusLabel={SESSION_STATUS_LABELS[row.status as Status]}
                      onNavigate={onNavigate}
                      frequent
                    />
                  ))}
                </List>
              </VStack>
            )}
            {v.projectGroups.map((project: any) => (
              <VStack
                as="section"
                gap={3}
                key={project.label}
                aria-label={`${project.label} sessions`}
              >
                <HStack gap={1.5} paddingInline={1} vAlign="center">
                  <TruncatedText type="label" weight="semibold" maxLines={1} title={project.label}>
                    {project.label}
                  </TruncatedText>
                  <Text type="supporting" color="secondary" hasTabularNumbers>
                    {project.count}
                  </Text>
                  <StackItem size="fill" />
                  <IconButton
                    label={`New session for ${project.label}`}
                    tooltip={
                      project.onNewSession
                        ? `New session for ${project.label}`
                        : `${project.label} is unavailable for new sessions`
                    }
                    isDisabled={!project.onNewSession}
                    size="sm"
                    variant="ghost"
                    icon={<Icon icon={Plus} size="sm" />}
                    onClick={() => {
                      project.onNewSession?.();
                      onNavigate();
                    }}
                  />
                  <IconButton
                    label={
                      project.pinned
                        ? `Unpin ${project.label} from the top`
                        : `Pin ${project.label} to the top`
                    }
                    tooltip={project.pinned ? "Unpin from top of list" : "Pin to top of list"}
                    aria-pressed={Boolean(project.pinned)}
                    size="sm"
                    variant="ghost"
                    icon={
                      <Icon icon={Pin} size="sm" color={project.pinned ? "accent" : "disabled"} />
                    }
                    onClick={project.onTogglePin}
                  />
                </HStack>
                {project.statuses.map((segment: any) => (
                  <VStack
                    gap={1}
                    key={segment.key}
                    role="group"
                    aria-label={`${segment.label}, ${segment.count} sessions`}
                  >
                    <HStack gap={2} paddingInline={2} vAlign="center">
                      <Text type="supporting" color="secondary" weight="medium">
                        {segment.label
                          .toLowerCase()
                          .replace(/^\w/, (letter: string) => letter.toUpperCase())}
                      </Text>
                      <Text type="supporting" color="disabled" hasTabularNumbers>
                        {segment.count}
                      </Text>
                    </HStack>
                    <List density="balanced">
                      {segment.rows.map((row: any, rowIndex: number) => (
                        <SessionListRow
                          key={row.id || rowIndex}
                          row={row}
                          status={segment.status}
                          statusLabel={segment.label}
                          onNavigate={onNavigate}
                        />
                      ))}
                    </List>
                    {(segment.hiddenCount > 0 || segment.expanded) && (
                      <Button
                        label={segment.expanded ? "Show less" : `Show ${segment.hiddenCount} more`}
                        variant="ghost"
                        size="sm"
                        endContent={<Icon icon={ChevronDown} size="sm" />}
                        onClick={segment.onToggle}
                      />
                    )}
                  </VStack>
                ))}
              </VStack>
            ))}
            {!v.projectGroups.length && !v.frequentRows?.length && (
              <VStack gap={1} padding={5} hAlign="center" role="status">
                <Text type="label" weight="semibold">
                  No matching sessions
                </Text>
                <Text type="supporting" color="secondary" justify="center">
                  Try another search or start a new session.
                </Text>
              </VStack>
            )}
          </VStack>
        </StackItem>

        <VStack gap={2} padding={4}>
          <HStack gap={2} wrap="wrap" vAlign="center">
            <Text type="supporting" color="disabled">
              ↑↓ navigate
            </Text>
            <Text type="supporting" color="disabled">
              ↵ open
            </Text>
            <Text type="supporting" color="disabled">
              / filter
            </Text>
          </HStack>
          {v.sessionsPageError && (
            <StatusNotice
              source="Sessions"
              status="error"
              title="Session history unavailable"
              description={v.sessionsPageError}
            />
          )}
          {v.sessionHistoryHasMore ? (
            <Button
              label={v.sessionsPageLoading ? "Loading…" : "Load older sessions"}
              variant="ghost"
              size="sm"
              isDisabled={v.sessionsPageLoading}
              onClick={v.loadMoreSessions}
              width="100%"
            />
          ) : null}
        </VStack>
      </VStack>
    </LayoutPanel>
  );
}

// Keyed on the `Status` union rather than on substrings of the group key and
// label. Substring matching gave "ready for review" and "done" the same
// success/green dot — and would have mis-colored any project whose *name*
// happened to contain "down", "run", or "active".
const SESSION_STATUS_VARIANTS: Record<Status, StatusDotVariant> = {
  input: "warning",
  // Green is reserved for the one state that wants a human right now.
  review: "success",
  progress: "accent",
  idle: "neutral",
  stopped: "neutral",
  // Done is finished and inert — it must not read as "ready for review".
  done: "neutral",
  down: "error",
  unknown: "neutral",
};

export function sessionStatusVariant(status: Status): StatusDotVariant {
  return SESSION_STATUS_VARIANTS[status] ?? "neutral";
}

const SESSION_STATUS_LABELS: Record<Status, string> = {
  input: "Needs input",
  review: "Ready for review",
  progress: "In progress",
  idle: "Idle",
  stopped: "Stopped",
  done: "Done",
  down: "Offline",
  unknown: "Unknown",
};

function SessionListRow({
  row,
  status,
  statusLabel,
  onNavigate,
  frequent = false,
}: {
  row: any;
  status: Status;
  statusLabel: string;
  onNavigate: () => void;
  frequent?: boolean;
}) {
  // Keep interaction callbacks current while unchanged row content skips rendering.
  const actions = useRef({ onSelect: row.onSelect, onNavigate });
  useLayoutEffect(() => {
    actions.current = { onSelect: row.onSelect, onNavigate };
  }, [row.onSelect, onNavigate]);
  const onClick = useCallback((event: MouseEvent<Element>) => {
    actions.current.onSelect?.(event);
    actions.current.onNavigate();
  }, []);
  const identity = frequent ? `${row.name} · ${row.project} · ${row.host}` : row.name;
  const label = SESSION_STATUS_LABELS[status] ?? statusLabel;
  const title = [identity, label, sessionActivityLabel(row.activity)].filter(Boolean).join(" · ");
  return (
    <SessionListRowContent
      id={row.id}
      optionId={row.optionId}
      name={row.name}
      title={title}
      ariaLabel={title}
      selected={row.selected}
      forked={row.forked}
      activity={row.activity}
      status={status}
      statusLabel={label}
      relocationLabel={row.relocation?.label}
      relocationRoute={row.relocation?.routeLabel}
      relocationPhase={row.relocation?.phaseLabel}
      onClick={onClick}
    />
  );
}

const SessionListRowContent = memo(function SessionListRowContent({
  id,
  optionId,
  name,
  title,
  ariaLabel,
  selected,
  forked,
  activity,
  status,
  statusLabel,
  relocationLabel,
  relocationRoute,
  relocationPhase,
  onClick,
}: {
  id: string;
  optionId: string;
  name: string;
  title: string;
  ariaLabel?: string;
  selected: boolean;
  forked?: boolean;
  activity?: Session["activity"];
  status: Status;
  statusLabel: string;
  relocationLabel?: string;
  relocationRoute?: string;
  relocationPhase?: string;
  onClick: (event: MouseEvent<Element>) => void;
}) {
  return (
    <ListItem
      id={optionId}
      data-session-id={id}
      className="session-list-row"
      aria-label={ariaLabel}
      aria-selected={selected}
      isSelected={selected}
      style={selected ? { backgroundColor: "var(--color-overlay-hover)" } : undefined}
      onClick={onClick}
      label={
        <HStack gap={1} vAlign="center" width="100%">
          <SessionRowName name={name} title={title} />
          {forked && <Icon icon={GitFork} size="sm" color="secondary" />}
          {/* Relocation is transient, in-flight state rather
                                  than static metadata, so it stays on the row. */}
          {relocationLabel && (
            <Token
              label={relocationLabel}
              color="blue"
              size="sm"
              description={`${relocationRoute} · ${relocationPhase}`}
            />
          )}
        </HStack>
      }
      endContent={
        <SessionActivitySignals status={status} label={statusLabel} activity={activity} />
      }
    />
  );
});
