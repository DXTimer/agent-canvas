import { ToolOutputViewer } from "./ToolOutputViewer";
import { HookActivityRow } from "./HookActivityRow";
import React from "react";
import { ComposerAttachment } from "./ComposerAttachment";
import { ConversationAnswerReceipt } from "./ConversationAnswerReceipt";
import { RewindPrompt } from "./ConversationOperations";
import { attachComposerContext } from "./composer-context-bridge";
import {
  Check,
  Brain,
  ChevronDown,
  ChevronUp,
  Copy,
  Quote,
  Eye,
  FileMinus2,
  FilePen,
  FilePlus2,
  Globe,
  Hammer,
  MessageCircle,
  Square,
  SquarePen,
  Terminal,
  Volume2,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import {
  ChatMessage,
  ChatMessageBubble,
  ChatToolCalls,
  type ChatToolCallStatus,
} from "@astryxdesign/core/Chat";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { EmptyState as AstryxEmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { Markdown } from "@astryxdesign/core/Markdown";
import { CodingConversationColumn } from "./CodingConversationColumn";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import type { SessionTimelineModel, TimelineEntry } from "../data/session-timeline-model";
import { speakableText } from "../speech/speech-text";
import { messageSpeechKey, useSpeech } from "../speech/use-speech";
import { MessageTransport, preparingLabel } from "./SpeechTransport";
import { providerBrandForKind } from "./provider-instance-picker";

/* eslint-disable @typescript-eslint/no-explicit-any */

type StatusKind = "pending" | "in_progress" | "completed" | "failed";
type ToolCallEntry = Extract<TimelineEntry, { kind: "tool_call" }>;
type HookEntry = Extract<TimelineEntry, { kind: "hook_activity" }>;

// Group only adjacent calls. Keep the source index for speech keys and React
// identity so appending a tool result cannot change which reply is playing.
function activityRows(entries: TimelineEntry[]) {
  const rows: {
    index: number;
    entry: TimelineEntry;
    calls?: ToolCallEntry[];
    hooks?: HookEntry[];
  }[] = [];
  entries.forEach((entry, index) => {
    const previous = rows.at(-1);
    if (
      entry.kind === "tool_call" &&
      previous?.calls &&
      previous.entry.threadId === entry.threadId &&
      previous.entry.turnId === entry.turnId
    ) {
      previous.calls.push(entry);
    } else if (
      entry.kind === "hook_activity" &&
      previous?.hooks &&
      previous.entry.threadId === entry.threadId &&
      previous.entry.turnId === entry.turnId
    ) {
      previous.hooks.push(entry);
    } else {
      rows.push({
        index,
        entry,
        calls: entry.kind === "tool_call" ? [entry] : undefined,
        hooks: entry.kind === "hook_activity" ? [entry] : undefined,
      });
    }
  });
  return rows;
}

const STATUS_LABEL: Record<StatusKind, string> = {
  pending: "Pending",
  in_progress: "Running",
  completed: "Done",
  failed: "Failed",
};

const STATUS_COLOR: Record<StatusKind, TokenColor> = {
  pending: "gray",
  in_progress: "blue",
  completed: "green",
  failed: "red",
};

function toolIconFor(name: string): LucideIcon {
  const normalized = name.toLowerCase();
  if (/\b(bash|shell|term|exec|command|run|zsh|sh)\b/.test(normalized)) return Terminal;
  if (/(web|fetch|http|browse|url|search)/.test(normalized)) return Globe;
  if (/(write|edit|patch|apply|create|update|str_replace|multiedit)/.test(normalized)) {
    return SquarePen;
  }
  if (/(read|view|cat|open|glob|grep|ls|list)/.test(normalized)) return Eye;
  if (/(ask|prompt|input|question)/.test(normalized)) return MessageCircle;
  if (/(mcp|tool)/.test(normalized)) return Wrench;
  return Hammer;
}

function stringifyPayload(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}…`, truncated: true };
}

function useStickToBottom(signature: string) {
  const ref = React.useRef<HTMLElement | null>(null);
  const pinnedRef = React.useRef(true);
  const [isPinned, setIsPinned] = React.useState(true);

  const onScroll = React.useCallback(() => {
    const element = ref.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    pinnedRef.current = distance < 48;
    setIsPinned(pinnedRef.current);
  }, []);

  React.useEffect(() => {
    const element = ref.current;
    if (!element || !pinnedRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [signature]);

  React.useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, []);
  const jumpToLatest = () => {
    const element = ref.current;
    pinnedRef.current = true;
    setIsPinned(true);
    if (element) element.scrollTop = element.scrollHeight;
  };
  return {
    ref,
    onScroll,
    isPinned,
    jumpToLatest,
    preservePosition: () => {
      pinnedRef.current = false;
      setIsPinned(false);
    },
  };
}

function timelineSignature(model: SessionTimelineModel): string {
  const last = model.entries[model.entries.length - 1];
  let tail = "";
  if (last) {
    if (last.kind === "message") tail = `m${last.text.length}`;
    else if (last.kind === "tool_call") tail = `t${last.status}`;
    else if (last.kind === "file_changed") tail = `f${last.path}`;
    else if (last.kind === "error") tail = `e${last.message.length}`;
  }
  return `${model.entries.length}:${tail}:${model.activeTurn ? 1 : 0}:${model.plan?.entries.length ?? 0}:${model.usage?.totalTokens ?? 0}`;
}

export function SessionRichView({ sel }: { sel: any }) {
  const model: SessionTimelineModel = sel.timeline ?? {
    entries: [],
    pendingApprovals: [],
    pendingUserInputs: [],
    activeTurn: false,
  };
  const { ref, onScroll, isPinned, jumpToLatest, preservePosition } = useStickToBottom(
    timelineSignature(model),
  );
  const prependAnchor = React.useRef<
    { height: number; top: number; first: string | undefined } | undefined
  >(undefined);
  React.useLayoutEffect(() => {
    const anchor = prependAnchor.current;
    const element = ref.current;
    if (anchor && element && model.entries[0]?.id !== anchor.first) {
      element.scrollTop = anchor.top + element.scrollHeight - anchor.height;
      prependAnchor.current = undefined;
    }
  }, [model.entries, ref]);
  const isEmpty = model.entries.length === 0 && !model.plan && !model.usage && !model.activeTurn;
  const sessionId: string = sel.id ?? "";

  const turnIds = [
    ...new Set(
      model.entries
        .filter((entry) => !entry.parentThreadId && entry.turnId)
        .map((entry) => entry.turnId!),
    ),
  ];
  // The player itself is mounted by `SessionDetailBody`, above both surfaces.
  // It used to live here, which meant it did not exist at all while the
  // terminal was primary: no speak control anywhere, and auto-speak silently
  // doing nothing for anyone who works in the terminal.
  return (
    <>
      <VStack
        ref={ref}
        className="session-rich-view-astryx"
        gap={0}
        onScroll={onScroll}
        isScrollable
        style={{ paddingInline: "clamp(var(--spacing-4), 3%, var(--spacing-6))" }}
      >
        <CodingConversationColumn>
          <VStack
            className="session-conversation-log"
            gap={4}
            paddingBlock={6}
            width="100%"
            role="log"
            aria-live="polite"
            aria-busy={model.activeTurn || undefined}
            tabIndex={0}
          >
            {isEmpty && <ActivityEmptyState />}
            {sel.conversationHistory?.hasMore && (
              <Button
                label={sel.conversationHistory.loading ? "Loading…" : "Load earlier messages"}
                size="sm"
                variant="ghost"
                isDisabled={sel.conversationHistory.loading}
                onClick={() => {
                  const element = ref.current;
                  const oldHeight = element?.scrollHeight ?? 0;
                  const oldTop = element?.scrollTop ?? 0;
                  preservePosition();
                  prependAnchor.current = {
                    height: oldHeight,
                    top: oldTop,
                    first: model.entries[0]?.id,
                  };
                  void sel.conversationHistory.loadOlder();
                }}
              />
            )}
            {sel.conversationHistory?.error && (
              <StatusNotice
                source={`Session · ${sel.name ?? sel.id}`}
                status="error"
                title="History unavailable"
                description={sel.conversationHistory.error}
              />
            )}
            {!isEmpty && (
              <>
                {activityRows(model.entries).map(({ entry, index, calls, hooks }) => (
                  <TimelineRow
                    key={entry.id ?? index}
                    entry={entry}
                    rewind={
                      sel.conversationHistory?.catalog?.capabilities?.rewind &&
                      !sel.conversationHistory?.operations?.some(
                        (operation: { state: string }) => operation.state !== "confirmed",
                      ) &&
                      !model.activeTurn &&
                      entry.kind === "message" &&
                      entry.role === "user" &&
                      entry.turnId &&
                      !entry.parentThreadId
                        ? {
                            turns: turnIds.length - turnIds.indexOf(entry.turnId),
                            expectedTurnId: turnIds.at(-1)!,
                          }
                        : undefined
                    }
                    calls={calls}
                    hooks={hooks}
                    providerKind={sel.providerKind}
                    sessionId={sessionId}
                    speechKey={messageSpeechKey(sessionId, entry.id ?? index)}
                    isStreaming={model.activeTurn && index === model.entries.length - 1}
                  />
                ))}
                {model.plan && <PlanChecklist plan={model.plan} />}
                {model.usage && <UsageMeter usage={model.usage} />}
                {model.activeTurn && <WorkingIndicator />}
              </>
            )}
          </VStack>
        </CodingConversationColumn>
      </VStack>
      {!isPinned && (
        <HStack gap={1} padding={1} style={{ justifyContent: "center" }}>
          <Button
            label="Jump to latest"
            variant="secondary"
            size="sm"
            icon={<Icon icon={ChevronDown} size="sm" />}
            onClick={jumpToLatest}
          />
        </HStack>
      )}
    </>
  );
}

const TimelineRow = React.memo(
  function TimelineRow({
    entry,
    calls,
    hooks,
    sessionId,
    providerKind,
    speechKey,
    isStreaming,
    rewind,
  }: {
    entry: TimelineEntry;
    calls?: ToolCallEntry[];
    hooks?: HookEntry[];
    sessionId: string;
    providerKind?: Parameters<typeof providerBrandForKind>[0];
    speechKey: string;
    isStreaming: boolean;
    rewind?: { turns: number; expectedTurnId: string };
  }) {
    switch (entry.kind) {
      case "message":
        return (
          <ActivityMessage
            entry={entry}
            sessionId={sessionId}
            providerKind={providerKind}
            speechKey={speechKey}
            isStreaming={isStreaming}
            rewind={rewind}
          />
        );
      case "hook_activity":
        return <HookActivityGroup entries={hooks ?? [entry]} />;
      case "tool_call":
        return <ToolActivity calls={calls ?? [entry]} sessionId={sessionId} />;
      case "user_input_response":
        return (
          <ConversationAnswerReceipt
            sessionId={sessionId}
            requestId={entry.requestId}
            response={entry.response}
          />
        );
      case "file_changed":
        return <FileChangedRow entry={entry} />;
      case "turn_diff":
        return (
          <CodeBlock
            title="Turn changes"
            code={entry.diff}
            language="diff"
            size="sm"
            width="100%"
            hasCopyButton
          />
        );
      case "error":
        return <ErrorRow entry={entry} />;
      default:
        return null;
    }
  },
  (previous, next) => {
    const sameEntry = (left: TimelineEntry, right: TimelineEntry) => {
      const keys = Object.keys(left) as (keyof TimelineEntry)[];
      return (
        keys.length === Object.keys(right).length &&
        keys.every((key) => Object.is(left[key], right[key]))
      );
    };
    return (
      previous.sessionId === next.sessionId &&
      previous.providerKind === next.providerKind &&
      previous.speechKey === next.speechKey &&
      previous.isStreaming === next.isStreaming &&
      previous.rewind?.turns === next.rewind?.turns &&
      previous.rewind?.expectedTurnId === next.rewind?.expectedTurnId &&
      sameEntry(previous.entry, next.entry) &&
      (previous.calls === next.calls ||
        (!!previous.calls &&
          !!next.calls &&
          previous.calls.length === next.calls.length &&
          previous.calls.every((call, index) => sameEntry(call, next.calls![index]!))))
    );
  },
);

function ActivityEmptyState() {
  return (
    <AstryxEmptyState
      title="No activity yet"
      description="Messages, tool calls, and plan updates appear here as the session runs."
    />
  );
}

// A prompt is context the reader already wrote; a reply is what they opened the
// session to read. Long prompts (a conductor briefing runs to hundreds of lines)
// are clamped so they stay a header on the turn instead of burying the answer.
// Assistant text is never clamped.
const CLAMP_MIN_CHARS = 600;
const CLAMP_MIN_LINES = 12;

function countLines(text: string): number {
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") lines += 1;
  }
  return lines;
}

function shouldClamp(text: string): boolean {
  return text.length > CLAMP_MIN_CHARS || countLines(text) > CLAMP_MIN_LINES;
}

function ClampedBody({ text, children }: { text: string; children: React.ReactNode }) {
  const [expanded, setExpanded] = React.useState(false);
  const lines = countLines(text);

  return (
    <VStack gap={2}>
      <VStack gap={0} className={expanded ? undefined : "session-message-clamp-astryx"}>
        {children}
      </VStack>
      <HStack gap={1} vAlign="center">
        <Button
          label={expanded ? "Show less" : `Show all ${lines} lines`}
          variant="ghost"
          size="sm"
          icon={<Icon icon={expanded ? ChevronUp : ChevronDown} size="sm" />}
          onClick={() => setExpanded((current) => !current)}
        />
      </HStack>
    </VStack>
  );
}

/**
 * Read this reply aloud. Lives on the bubble rather than in a global player so
 * the listener can pick a specific answer out of a long session — and so the
 * control that starts speech is the one that stops it.
 *
 * Two shapes. A message that is not being read gets a single speaker icon,
 * because four buttons on every row of a long session would wreck the timeline.
 * The one being read grows the transport, which is where all of this is going:
 * a listener who can only stop and restart is worse off than a reader.
 */
function SpeakMessageButton({ speechKey, text }: { speechKey: string; text: string }) {
  const speech = useSpeech();
  const isActive = speech.speakingKey === speechKey;
  const isPreparing = isActive && speech.isPreparing;

  // A reply that reduces to nothing spoken — a bare file path, an empty string —
  // gets no control rather than a button that plays silence.
  if (!speech.isSupported || !speakableText(text)) return null;

  if (isActive && !isPreparing) return <MessageTransport speechKey={speechKey} />;

  const label = isPreparing
    ? preparingLabel(speech.engineStatus, speech.preparingReason)
    : "Read this reply aloud";

  return (
    <Button
      label={label}
      tooltip={label}
      variant="ghost"
      size="sm"
      isIconOnly
      // The spinner has to stay clickable: waiting out a model download with no
      // way to cancel is the worst version of this state.
      isLoading={isPreparing}
      isInterruptible
      icon={<Icon icon={isPreparing ? Square : Volume2} size="sm" />}
      onClick={() => speech.toggle(speechKey, text)}
    />
  );
}

function CopyReplyButton({ text }: { text: string }) {
  const [state, setState] = React.useState<"idle" | "copied" | "failed">("idle");
  React.useEffect(() => {
    if (state === "idle") return;
    const timeout = setTimeout(() => setState("idle"), 2500);
    return () => clearTimeout(timeout);
  }, [state]);
  const label =
    state === "copied"
      ? "Copied reply"
      : state === "failed"
        ? "Copy failed. Try again"
        : "Copy reply";
  return (
    <Button
      label={label}
      tooltip={label}
      variant="ghost"
      size="sm"
      isIconOnly
      icon={<Icon icon={state === "copied" ? Check : Copy} size="sm" />}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setState("copied");
        } catch {
          setState("failed");
        }
      }}
    />
  );
}

function ActivityMessage({
  entry,
  sessionId,
  providerKind,
  speechKey,
  isStreaming,
  rewind,
}: {
  entry: Extract<TimelineEntry, { kind: "message" }>;
  sessionId: string;
  providerKind?: Parameters<typeof providerBrandForKind>[0];
  speechKey: string;
  isStreaming: boolean;
  rewind?: { turns: number; expectedTurnId: string };
}) {
  const bodyRef = React.useRef<HTMLElement>(null);
  if (entry.role === "thought") {
    return <ThoughtActivity text={entry.text} isStreaming={isStreaming} />;
  }

  const sender = entry.role === "user" ? "user" : "assistant";
  const name =
    sender === "user" ? "You" : providerKind ? providerBrandForKind(providerKind) : "Assistant";
  const body = (
    <Markdown
      className="session-activity-markdown-astryx"
      headingLevelStart={2}
      contentWidth="100%"
      autolink="gfm"
      isStreaming={sender === "assistant" && isStreaming}
    >
      {entry.text}
    </Markdown>
  );
  return (
    <ChatMessage
      className="conversation-message"
      style={{ minWidth: 0 }}
      sender={sender}
      density="compact"
      aria-label={`${name} message`}
      metadata={
        <HStack
          className="conversation-message-actions"
          gap={1}
          vAlign="center"
          width="100%"
          wrap="wrap"
        >
          {sender === "user" && <StackItem size="fill" />}
          {sender === "user" && rewind && (
            <RewindPrompt sessionId={sessionId} text={entry.text} input={entry.input} {...rewind} />
          )}
          {sender === "assistant" && (
            <HStack gap={0} vAlign="center" role="group" aria-label="Reply actions">
              <Button
                label="Quote reply"
                tooltip="Add selected text or this reply to the composer"
                variant="ghost"
                size="sm"
                isIconOnly
                icon={<Icon icon={Quote} size="sm" />}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const selection = window.getSelection();
                  const quote =
                    selection?.anchorNode && bodyRef.current?.contains(selection.anchorNode)
                      ? selection.toString() || entry.text
                      : entry.text;
                  attachComposerContext(sessionId, {
                    id: `quote:${entry.id ?? speechKey}:${crypto.randomUUID()}`,
                    kind: "quote",
                    label: "Quoted reply",
                    text: quote,
                    revision: entry.turnId,
                  });
                }}
              />
              <CopyReplyButton text={entry.text} />
              <SpeakMessageButton speechKey={speechKey} text={entry.text} />
            </HStack>
          )}
        </HStack>
      }
    >
      {sender === "user" ? (
        <ChatMessageBubble>
          <VStack ref={bodyRef} gap={2}>
            {!!entry.input?.attachments?.length && (
              <HStack gap={2} wrap="wrap">
                {entry.input.attachments.map((attachment, index) => (
                  <ComposerAttachment key={attachment.id ?? index} attachment={attachment} />
                ))}
              </HStack>
            )}
            {!!entry.input?.contexts?.length && (
              <HStack gap={1} wrap="wrap">
                {entry.input.contexts.map((context) => (
                  <Token
                    key={context.id}
                    label={context.label}
                    description={context.text ?? context.path ?? context.url}
                    size="sm"
                  />
                ))}
              </HStack>
            )}
            {shouldClamp(entry.text) ? <ClampedBody text={entry.text}>{body}</ClampedBody> : body}
          </VStack>
        </ChatMessageBubble>
      ) : (
        <VStack ref={bodyRef} gap={0} width="100%">
          {body}
        </VStack>
      )}
    </ChatMessage>
  );
}

function HookActivityGroup({ entries }: { entries: HookEntry[] }) {
  const [isOpen, setIsOpen] = React.useState(false);
  const attention = entries.filter((entry) => entry.status !== "completed");
  const completed = entries.filter((entry) => entry.status === "completed");
  return (
    <VStack gap={1}>
      {attention.map((entry) => (
        <HookActivityRow key={entry.hookId} entry={entry} />
      ))}
      {completed.length > 0 && (
        <Collapsible
          className="conversation-activity"
          isOpen={isOpen}
          onOpenChange={setIsOpen}
          trigger={
            <HStack gap={2} vAlign="center" width="100%">
              <Icon icon={Check} size="sm" color="secondary" />
              <Text type="supporting" color="secondary" className="conversation-secondary">
                {completed.length} {completed.length === 1 ? "hook" : "hooks"} completed
              </Text>
            </HStack>
          }
        >
          {isOpen && completed.map((entry) => <HookActivityRow key={entry.hookId} entry={entry} />)}
        </Collapsible>
      )}
    </VStack>
  );
}

function ThoughtActivity({ text, isStreaming }: { text: string; isStreaming: boolean }) {
  const [isOpen, setIsOpen] = React.useState(false);
  const preview =
    text
      .replace(/[#*_`]/g, "")
      .trim()
      .split(/\n|(?<=[.!?])\s+/)[0] || "Thinking";
  return (
    <Collapsible
      className="conversation-activity"
      isOpen={isOpen}
      onOpenChange={setIsOpen}
      trigger={
        <HStack gap={2} vAlign="center" width="100%">
          <Icon icon={Brain} size="sm" color="secondary" />
          <StackItem size="fill">
            <Text type="supporting" color="secondary" maxLines={2}>
              {preview}
            </Text>
          </StackItem>
          <Text type="supporting" color="secondary" className="conversation-secondary">
            {isStreaming ? "Thinking" : "Thought"}
          </Text>
        </HStack>
      }
    >
      {isOpen && (
        <VStack paddingBlock={2}>
          <Markdown density="compact" className="session-thought-copy-astryx">
            {text}
          </Markdown>
        </VStack>
      )}
    </Collapsible>
  );
}

function completedActivitySummary(calls: ToolCallEntry[]) {
  const counts = { read: 0, edit: 0, command: 0, search: 0, other: 0 };
  for (const call of calls) {
    const name = call.name.toLowerCase();
    if (/(read|view|open).*file|^read$/.test(name)) counts.read++;
    else if (/(edit|write|patch)/.test(name)) counts.edit++;
    else if (/(bash|exec|shell|terminal|command)/.test(name)) counts.command++;
    else if (/(search|grep|glob|find)/.test(name)) counts.search++;
    else counts.other++;
  }
  const parts = [
    counts.read && `Read ${counts.read} ${counts.read === 1 ? "file" : "files"}`,
    counts.edit && `Made ${counts.edit} ${counts.edit === 1 ? "edit" : "edits"}`,
    counts.command && `Ran ${counts.command} ${counts.command === 1 ? "command" : "commands"}`,
    counts.search && `${counts.search} ${counts.search === 1 ? "search" : "searches"}`,
    counts.other && `${counts.other} ${counts.other === 1 ? "tool call" : "tool calls"}`,
  ].filter(Boolean);
  return parts.join(" · ");
}

function toolDescription(entry: ToolCallEntry): string {
  let input = entry.input;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      /* Shell commands can be plain text. */
    }
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const fields = input as Record<string, unknown>;
    for (const key of [
      "description",
      "command",
      "cmd",
      "file_path",
      "path",
      "pattern",
      "query",
      "url",
    ]) {
      const value = fields[key];
      if (typeof value === "string" && value.trim())
        return truncate(value.replace(/\s+/g, " ").trim(), 160).text;
    }
  }
  return typeof input === "string" ? truncate(input.replace(/\s+/g, " ").trim(), 160).text : "";
}

function ToolActivity({ calls, sessionId }: { calls: ToolCallEntry[]; sessionId: string }) {
  const [isOpen, setIsOpen] = React.useState(false);
  // A later successful call must never hide an earlier failure or running call.
  const status = calls.some((call) => call.status === "failed")
    ? "failed"
    : calls.some((call) => call.status === "in_progress")
      ? "in_progress"
      : calls.some((call) => call.status === "pending")
        ? "pending"
        : "completed";
  const representative = calls.find((call) => call.status === status) ?? calls[calls.length - 1];
  const title =
    status === "completed" && calls.length > 1
      ? completedActivitySummary(calls)
      : toolDescription(representative) || representative.name;
  return (
    <VStack gap={0} width="100%">
      <Collapsible
        className="conversation-activity"
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        trigger={
          <HStack gap={2} paddingBlock={1} vAlign="center" width="100%">
            <Icon icon={toolIconFor(representative.name)} size="sm" color="secondary" />
            <StackItem size="fill">
              <Text type="supporting" color="secondary" maxLines={1}>
                {title}
              </Text>
            </StackItem>
            <Text
              type="supporting"
              color="secondary"
              className="conversation-secondary"
              textWrap="nowrap"
            >
              {calls.length} {calls.length === 1 ? "call" : "calls"}
            </Text>
            {status !== "completed" && (
              <HStack gap={1} vAlign="center">
                <StatusDot
                  label={STATUS_LABEL[status]}
                  variant={
                    status === "failed" ? "error" : status === "in_progress" ? "accent" : "warning"
                  }
                  isPulsing={status === "in_progress"}
                />
                <Text type="supporting">{STATUS_LABEL[status]}</Text>
              </HStack>
            )}
          </HStack>
        }
      >
        {isOpen && (
          <VStack gap={3} paddingBlock={2}>
            {calls.length === 1 ? (
              <ToolPayload entry={calls[0]} sessionId={sessionId} />
            ) : (
              calls.map((entry) => (
                <ToolCallRow
                  key={entry.id ?? entry.toolCallId}
                  entry={entry}
                  sessionId={sessionId}
                />
              ))
            )}
          </VStack>
        )}
      </Collapsible>
    </VStack>
  );
}

function ToolPayload({ entry, sessionId }: { entry: ToolCallEntry; sessionId: string }) {
  const input = stringifyPayload(entry.input);
  const output = stringifyPayload(entry.output);
  return (
    <VStack gap={2}>
      <Text type="supporting" color="secondary">
        {entry.name} · {STATUS_LABEL[entry.status]}
      </Text>
      {input && <PayloadBlock label="Input" body={input} />}
      {entry.outputRef ? (
        <ToolOutputViewer
          key={`${sessionId}:${entry.outputRef.id}:${entry.outputRef.version}`}
          sessionId={sessionId}
          reference={entry.outputRef}
          preview={output}
        />
      ) : (
        output && <PayloadBlock label="Output" body={output} />
      )}
      {!input && !output && (
        <Text type="supporting" color="secondary">
          No payload available.
        </Text>
      )}
    </VStack>
  );
}

function ToolCallRow({ entry, sessionId }: { entry: ToolCallEntry; sessionId: string }) {
  const ToolIcon = toolIconFor(entry.name);

  return (
    <ChatToolCalls
      defaultIsExpanded={false}
      calls={[
        {
          key: entry.id ?? entry.toolCallId,
          name: entry.name,
          status: toolCallStatus(entry.status),
          target: toolDescription(entry) || undefined,
          stats: <Icon icon={ToolIcon} size="sm" />,
          resultDetail: <ToolPayload entry={entry} sessionId={sessionId} />,
        },
      ]}
    />
  );
}

function toolCallStatus(status: StatusKind): ChatToolCallStatus {
  if (status === "in_progress") return "running";
  if (status === "completed") return "complete";
  if (status === "failed") return "error";
  return "pending";
}

function PayloadBlock({ label, body }: { label: string; body: string }) {
  const shown = truncate(body, 4000);
  return (
    <CodeBlock
      code={shown.text}
      language="text"
      title={`${label}${shown.truncated ? " · truncated" : ""}`}
      size="sm"
      width="100%"
      maxHeight={260}
      isWrapped
      hasCopyButton
    />
  );
}

function PlanChecklist({ plan }: { plan: NonNullable<SessionTimelineModel["plan"]> }) {
  return (
    <List hasDividers density="compact" header="Plan">
      {plan.entries.map((step, index) => {
        const status = normalizePlanStatus(step.status);
        const done = status === "completed";
        return (
          <ListItem
            key={index}
            label={
              <Text className={done ? "session-plan-done-astryx" : undefined} type="body">
                {step.text}
              </Text>
            }
            startContent={
              <StatusDot
                variant={
                  status === "completed"
                    ? "success"
                    : status === "in_progress"
                      ? "accent"
                      : "neutral"
                }
                label={STATUS_LABEL[status]}
                isPulsing={status === "in_progress"}
              />
            }
            endContent={
              <Token label={STATUS_LABEL[status]} color={STATUS_COLOR[status]} size="sm" />
            }
          />
        );
      })}
    </List>
  );
}

function normalizePlanStatus(status: string): StatusKind {
  if (status === "completed" || status === "done") return "completed";
  if (status === "in_progress") return "in_progress";
  return "pending";
}

const FILE_CHANGE_META: Record<
  "created" | "modified" | "deleted",
  { label: string; color: TokenColor; icon: LucideIcon }
> = {
  created: { label: "Created", color: "green", icon: FilePlus2 },
  modified: { label: "Modified", color: "blue", icon: FilePen },
  deleted: { label: "Deleted", color: "red", icon: FileMinus2 },
};

function FileChangedRow({ entry }: { entry: Extract<TimelineEntry, { kind: "file_changed" }> }) {
  const meta = FILE_CHANGE_META[entry.changeKind];
  return (
    <VStack gap={1}>
      <List density="compact">
        <ListItem
          label={entry.path}
          startContent={<Icon icon={meta.icon} size="sm" />}
          endContent={<Token label={meta.label} color={meta.color} size="sm" />}
        />
      </List>
      {entry.diff && (
        <CodeBlock
          title={entry.path}
          code={entry.diff}
          language="diff"
          size="sm"
          width="100%"
          hasCopyButton
        />
      )}
    </VStack>
  );
}

function ErrorRow({ entry }: { entry: Extract<TimelineEntry, { kind: "error" }> }) {
  return <Banner status="error" title="Session error" description={entry.message} />;
}

function UsageMeter({ usage }: { usage: NonNullable<SessionTimelineModel["usage"]> }) {
  const [isOpen, setIsOpen] = React.useState(false);
  const format = (value: number) => {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k`;
    return String(value);
  };
  return (
    <Collapsible
      isOpen={isOpen}
      onOpenChange={setIsOpen}
      trigger={
        <Text type="supporting" color="secondary">
          Usage · {format(usage.totalTokens)} tokens
          {typeof usage.totalCostUsd === "number" && usage.totalCostUsd > 0
            ? ` · $${usage.totalCostUsd.toFixed(3)}`
            : ""}
        </Text>
      }
    >
      {isOpen && (
        <HStack gap={3} paddingBlock={2} vAlign="center" wrap="wrap">
          <Text type="supporting" hasTabularNumbers>
            {usage.inputTokens.toLocaleString()} input
          </Text>
          <Text type="supporting" hasTabularNumbers>
            {usage.outputTokens.toLocaleString()} output
          </Text>
          {usage.cacheReadInputTokens > 0 && (
            <Text type="supporting" hasTabularNumbers>
              {usage.cacheReadInputTokens.toLocaleString()} cache
            </Text>
          )}
        </HStack>
      )}
    </Collapsible>
  );
}

function WorkingIndicator() {
  return (
    <HStack gap={2} vAlign="center" role="status">
      <StatusDot variant="neutral" label="Working" isPulsing />
      <Text type="supporting" color="secondary" className="conversation-secondary">
        Working…
      </Text>
    </HStack>
  );
}
