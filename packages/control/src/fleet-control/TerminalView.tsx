import React from "react";
import { useConversationHistory } from "./use-conversation-history";
import { SessionTerminalPane } from "../components/terminal/SessionTerminalPaneLazy";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { ComposerApprovalPanel } from "./ComposerApprovalPanel";
import { RightPanel } from "./RightPanel";
import { SessionRichView } from "./SessionRichView";
import { TerminalInputBar } from "./TerminalInputBar";
import { TerminalSessionChrome } from "./TerminalSessionChrome";
import { useRightPanel } from "./right-panel-store";
import { useSessionPrimarySurface } from "./session-primary-surface-store";
import { SessionRelocationUnavailable } from "./SessionRelocationUnavailable";
import { focusSessionBody, scheduleSessionFocusRequest } from "./session-body-focus";
import type { SessionTimelineModel } from "../data/session-timeline-model";
import { latestSpokenReply } from "../speech/latest-reply";
import { SpeechContext, useSessionSpeech } from "../speech/use-speech";

/** Stable, so the speech hook is not handed a fresh array on every render. */
const EMPTY_TIMELINE: SessionTimelineModel = {
  entries: [],
  pendingApprovals: [],
  pendingUserInputs: [],
  activeTurn: false,
};

/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderTerminalView(v: any) {
  return (
    <SessionDetailBody
      sel={{
        ...v.sel,
        onAddHeartbeat: v.addHeartbeat ? () => v.addHeartbeat(v.sel.id) : undefined,
      }}
      sessionSidepanelCollapsed={v.sessionSidepanelCollapsed}
      autoFocusTerminal={v.sessionKeyboardRegion === "terminal"}
      focusRequest={v.sessionFocusRequest}
      onTerminalFocus={v.claimSessionTerminalFocus}
      onRequestSessionListFocus={v.focusSessionList}
    />
  );
}

function SessionDetailBody({
  sel,
  sessionSidepanelCollapsed,
  autoFocusTerminal,
  focusRequest,
  onTerminalFocus,
  onRequestSessionListFocus,
}: {
  sel: any;
  sessionSidepanelCollapsed: boolean;
  autoFocusTerminal: boolean;
  focusRequest: number;
  onTerminalFocus: () => void;
  onRequestSessionListFocus: () => void;
}) {
  const conversation = useConversationHistory(
    sel.id,
    sel.runtimeEventEntries,
    sel.conversationReplayVersion,
    sel.timeline ?? EMPTY_TIMELINE,
    sel.lifecycleStatus,
  );
  sel = { ...sel, timeline: conversation.model, conversationHistory: conversation };
  const rootRef = React.useRef<HTMLElement | null>(null);
  const primary = useSessionPrimarySurface(sel.id, sel.hasTerminal);
  const terminalPrimary = sel.hasTerminal && primary.surface === "terminal";
  // One player per session, mounted above BOTH surfaces. The terminal has no
  // message structure to hang a control off, so it reads the latest reply from
  // the session toolbar; the rich view reads whichever bubble you press. Both
  // are the same playback, which is what lets you start a reply on one surface
  // and keep listening after switching to the other.
  const timeline: SessionTimelineModel = sel.timeline ?? EMPTY_TIMELINE;
  const speech = useSessionSpeech(sel.id ?? "", timeline.entries, timeline.activeTurn);
  // The same rmux window is shared by every viewer. Do not offer a competing
  // second terminal in the right panel while it already owns the main surface.
  const rightPanel = useRightPanel(sel.id, sel.hasTerminal && !terminalPrimary);

  const wantsTerminal = Boolean(sel.hasTerminal) && !sel.mutationsDisabled;
  const terminalTabOpen = rightPanel.open && rightPanel.activeTab === "terminal";
  const cancelledFocusRequest = React.useRef(0);
  React.useEffect(() => {
    return scheduleSessionFocusRequest({
      request: focusRequest,
      ownsKeyboard: autoFocusTerminal,
      cancelledRequest: cancelledFocusRequest,
      prepare: () => {
        if (wantsTerminal && !terminalPrimary && !terminalTabOpen) rightPanel.openTab("terminal");
      },
      focus: () => focusSessionBody(rootRef.current, wantsTerminal),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh on requests and cancel when keyboard ownership changes
  }, [focusRequest, autoFocusTerminal]);

  return (
    <SpeechContext.Provider value={speech}>
      <VStack
        className="terminal-view-astryx"
        gap={0}
        ref={rootRef}
        onMouseDownCapture={onTerminalFocus}
      >
        <TerminalSessionChrome
          key={sel.id}
          sel={sel}
          // Only while the terminal is primary: the rich view already puts a
          // control on every bubble, and two transports for one playback on the
          // same screen is noise.
          latestReply={terminalPrimary ? latestSpokenReply(sel.id ?? "", timeline.entries) : null}
          primarySurface={
            sel.hasTerminal ? { value: primary.surface, onChange: primary.setSurface } : null
          }
          rightPanel={{
            open: rightPanel.open,
            onToggle: rightPanel.toggle,
            onOpenPullRequests: () => rightPanel.openTab("pull-requests"),
            onOpenReview: () => rightPanel.openTab("diff"),
          }}
        />
        <HStack className="terminal-view-body-astryx" gap={0} vAlign="stretch">
          <StackItem size="fill">
            {/* Only the visible surface owns a PTY viewer. The cache retains
                the engine while its socket is detached, so returning resyncs
                without keeping a hidden terminal connected. */}
            {terminalPrimary && !sel.mutationsDisabled && (
              <StackItem
                as="section"
                size="fill"
                data-testid="session-primary-terminal"
                className="session-primary-terminal-astryx"
              >
                <SessionTerminalPane
                  key={`${sel.hostId}:${sel.id}`}
                  sessionId={sel.id}
                  hostId={sel.hostId}
                  live={sel.live}
                  layoutSignal={`${sessionSidepanelCollapsed}:${terminalPrimary}`}
                  autoFocus={autoFocusTerminal && terminalPrimary}
                  onTerminalFocus={onTerminalFocus}
                  onRequestSessionListFocus={onRequestSessionListFocus}
                />
              </StackItem>
            )}
            {terminalPrimary ? (
              sel.mutationsDisabled ? (
                <StackItem
                  as="section"
                  size="fill"
                  data-testid="session-primary-terminal"
                  className="session-primary-terminal-astryx"
                >
                  <SessionRelocationUnavailable sel={sel} />
                </StackItem>
              ) : null
            ) : (
              <>
                <SessionRichView sel={sel} />
                <ComposerApprovalPanel sel={sel} />
                <TerminalInputBar sel={sel} />
              </>
            )}
          </StackItem>
          {rightPanel.open && (
            <RightPanel
              sel={sel}
              activeTab={rightPanel.activeTab}
              width={rightPanel.width}
              availableTabs={rightPanel.availableTabs}
              onSetActiveTab={rightPanel.setActiveTab}
              onSetWidth={rightPanel.setWidth}
              onClose={rightPanel.toggle}
              autoFocusTerminal={autoFocusTerminal}
              onTerminalFocus={onTerminalFocus}
              onRequestSessionListFocus={onRequestSessionListFocus}
            />
          )}
        </HStack>
      </VStack>
    </SpeechContext.Provider>
  );
}
