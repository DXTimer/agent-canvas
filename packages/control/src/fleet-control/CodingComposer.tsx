import React from "react";
import { CodingConversationColumn } from "./CodingConversationColumn";
import { StatusNotice } from "../status/StatusCenter";
import { ComposerAttachment } from "./ComposerAttachment";
import { ComposerContextForm } from "./ComposerContextForm";
import { ComposerPasteNotice } from "./ComposerPasteNotice";
import { ComposerDraftPicker } from "./ComposerDraftPicker";
import {
  composerHistoryDrafts,
  hasComposerDraftContent,
  restoreComposerDraft,
} from "./composer-drafts";
import {
  appendComposerContext,
  richComposerDraft,
  COMPOSER_CONTEXT_EVENT,
  COMPOSER_RESTORE_EVENT,
} from "./composer-context-bridge";
import { ChatComposer } from "@astryxdesign/core/Chat";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Icon } from "@astryxdesign/core/Icon";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { ListChecks, Paperclip, Plus, Square, CornerUpRight, TextQuote } from "lucide-react";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import {
  ComposerModelPicker,
  type ComposerProvider,
  type ComposerProviderPicker,
} from "./ComposerModelPicker";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import {
  COMPOSER_LIMITS,
  type ConversationAttachment,
  type ConversationContext,
  type ConversationContextPreview,
  type ConversationSubmission,
  type ProviderCatalog,
  type StructuredTurnInput,
} from "@agent-canvas/shared";
import {
  composerTrigger,
  composerValidation,
  draftSubmission,
  documentContexts,
  readComposerMemory,
  removeComposerAttachment,
  writeComposerMemory,
  type ComposerDraft,
} from "./composer-state";
import { RichComposerInput, type ComposerSuggestion } from "./RichComposerInput";
import { composerContextSuggestion, searchComposerSuggestions } from "./composer-suggestions";
import type { ComposerSuggestionStatus } from "./ComposerSuggestionDrawer";
import { useComposerFollowUp, useComposerSlashSkills } from "./composer-preferences";

type Upload = { id: string; file: File; status: "uploading" | "failed"; error?: string };
/** Queued-message states in words, not enum values. */
const SUBMISSION_STATE_LABEL: Record<string, string> = {
  queued: "Queued",
  failed: "Not sent",
  cancelled: "Cancelled",
  delivery_unknown: "Delivery unconfirmed",
};
/** An extra row in the composer's + menu, next to files and context. */
export type ComposerAttachItem = {
  label: string;
  description?: string;
  icon?: React.ComponentProps<typeof Icon>["icon"];
  isDisabled?: boolean;
  onClick: () => void;
};
export type CodingComposerProps = {
  draftKey: string;
  /** Migrate existing provider-specific launch drafts into a workspace-owned draft. */
  legacyDraftKey?: string;
  /** Before the toolbar's own controls. Prefer `extraToolbar` for per-task toggles. */
  extraFooter?: React.ReactNode;
  extraHeader?: React.ReactNode;
  /**
   * Per-task controls (permissions, worktree, browser) rendered on the toolbar
   * after model and plan. There is deliberately no overflow menu: a control a
   * person changes per task is visible with its current state, or it belongs in
   * Settings.
   */
  extraToolbar?: React.ReactNode;
  attachItems?: ComposerAttachItem[];
  /** Hide the model chip on surfaces whose model is configured elsewhere (Root). */
  showModel?: boolean;
  /** A tighter text cap than the conversation protocol's own. */
  maxLength?: number;
  /** Accessible name for the input when the placeholder is not enough. */
  inputLabel?: string;
  autoFocus?: boolean;
  /** Replaces the keyboard hint under the composer, e.g. with a live status. */
  hint?: string;
  extraDrawer?: React.ReactNode;
  sendLabel?: string;
  isDisabled?: boolean;
  /** Launch readiness (such as an empty draft) must not prevent choosing a model. */
  modelSelectionDisabled?: boolean;
  externalText?: string;
  onDraftChange?: (draft: ComposerDraft) => void;
  catalog?: ProviderCatalog;
  providerPicker?: ComposerProviderPicker;
  /** Display identity only. Header-owned profile changes never originate in the model menu. */
  modelProvider?: ComposerProvider;
  placeholder?: string;
  active?: boolean;
  interactionsPending?: boolean;
  /** Loaded root user prompts, newest first. Native-expanded context is excluded by the caller. */
  promptHistory?: string[];
  onSubmit: (
    input: StructuredTurnInput,
    delivery: "queue" | "steer",
    id: string,
  ) => Promise<unknown>;
  onStop?: () => void | Promise<unknown>;
  onFeedback?: () => void;
  onLimits?: () => void;
  onCompact?: () => Promise<unknown>;
  searchContexts?: (trigger: "@" | "#", query: string) => Promise<ConversationContext[]>;
  loadContextPreview?: (
    context: ConversationContext,
    signal: AbortSignal,
  ) => Promise<ConversationContextPreview>;
  upload?: (file: File) => Promise<ConversationAttachment>;
  copyAttachment?: (attachment: ConversationAttachment) => Promise<ConversationAttachment>;
  submissions?: ConversationSubmission[];
  onSendNow?: (id: string) => Promise<unknown>;
  onRestore?: (id: string) => Promise<ConversationSubmission>;
};
/** Shared by existing sessions and launch surfaces: all submission state stays in one draft. */
export function CodingComposer(props: CodingComposerProps) {
  const [memory, setMemory] = React.useState(() =>
    readComposerMemory(props.draftKey, props.legacyDraftKey),
  );
  const [error, setError] = React.useState("");
  const [validationError, setValidationError] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const [optionsPending, setOptionsPending] = React.useState(false);
  const pending = React.useRef(false);
  const revision = React.useRef(0);
  const recall = React.useRef<{ index: number; text: string } | null>(null);
  const followUp = useComposerFollowUp();
  const showSlashSkills = useComposerSlashSkills();
  const [trigger, setTrigger] = React.useState<ReturnType<typeof composerTrigger>>(null);
  const [contextSearch, setContextSearch] = React.useState<{
    key: string;
    items: ConversationContext[];
    status: "loading" | "ready" | "error";
    error?: string;
  }>();
  const contextLoader = React.useRef(props.searchContexts);
  contextLoader.current = props.searchContexts;
  const [uploads, setUploads] = React.useState<Upload[]>([]);
  const [largePaste, setLargePaste] = React.useState<File>();
  const [restoredSubmissions, setRestoredSubmissions] = React.useState<string[]>([]);
  const [showHistory, setShowHistory] = React.useState(false);
  const [showContext, setShowContext] = React.useState(false);
  const [modelOpen, setModelOpen] = React.useState(false);
  const files = React.useRef<HTMLInputElement>(null);
  const cancelledUploads = React.useRef(new Set<string>());
  React.useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ draftKey: string; context: ConversationContext }>)
        .detail;
      if (detail?.draftKey !== props.draftKey) return;
      recall.current = null;
      revision.current += 1;
      setMemory((value) => ({
        ...value,
        draft: appendComposerContext(value.draft, detail.context),
      }));
    };
    const restore = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.draftKey !== props.draftKey) return;
      recall.current = null;
      revision.current += 1;
      setMemory(detail.memory);
    };
    window.addEventListener(COMPOSER_RESTORE_EVENT, restore);
    window.addEventListener(COMPOSER_CONTEXT_EVENT, receive);
    return () => {
      window.removeEventListener(COMPOSER_CONTEXT_EVENT, receive);
      window.removeEventListener(COMPOSER_RESTORE_EVENT, restore);
    };
  }, [props.draftKey]);
  const draft = memory.draft;
  React.useEffect(() => {
    if (
      largePaste &&
      !uploads.some((upload) => upload.file === largePaste) &&
      !draft.attachments?.some((attachment) => attachment.name === largePaste.name)
    )
      setLargePaste(undefined);
  }, [largePaste, uploads, draft.attachments]);
  const draftChange = React.useRef(props.onDraftChange);
  // A parent may publish an older draft while a newer editor transaction is already queued.
  // Recognize those acknowledgements instead of applying them back into the editor.
  const draftEchoes = React.useRef<string[]>([]);
  draftChange.current = props.onDraftChange;
  React.useEffect(() => {
    if (draftChange.current) {
      draftEchoes.current = [...draftEchoes.current.slice(-63), draft.text];
      draftChange.current(draft);
    }
  }, [draft]);
  React.useEffect(() => {
    if (props.externalText === undefined) return;
    const echo = draftEchoes.current.indexOf(props.externalText);
    if (echo >= 0) {
      draftEchoes.current.splice(0, echo + 1);
      return;
    }
    recall.current = null;
    setMemory((value) =>
      value.draft.text === props.externalText
        ? value
        : {
            ...value,
            draft: {
              ...value.draft,
              text: props.externalText!,
              document: undefined,
              submissionId: undefined,
            },
          },
    );
  }, [props.externalText]);
  const catalog = props.catalog;
  const capabilities = catalog?.capabilities;
  const update = (next: Partial<ComposerDraft>) => {
    setValidationError("");
    recall.current = null;
    revision.current += 1;
    setMemory((value) => ({
      ...value,
      draft: { ...value.draft, ...next, submissionId: undefined },
    }));
  };
  const providerScope = props.modelProvider?.id ?? props.providerPicker?.activeId;
  const previousProvider = React.useRef(providerScope);
  React.useEffect(() => {
    const previous = previousProvider.current;
    previousProvider.current = providerScope;
    if (!previous || !providerScope || previous === providerScope) return;
    // Keep text, context, and attachments; model-specific settings belong to the
    // newly confirmed profile and must not leak from the previous account.
    setMemory((value) => ({
      ...value,
      draft: {
        ...value.draft,
        model: undefined,
        reasoningEffort: undefined,
        serviceTier: undefined,
        config: undefined,
        submissionId: undefined,
      },
    }));
    setModelOpen(false);
  }, [providerScope]);
  React.useEffect(() => {
    writeComposerMemory(props.draftKey, memory);
  }, [props.draftKey, memory]);
  const contextQuery =
    trigger && (trigger.trigger === "@" || trigger.trigger === "#") ? trigger : null;
  const contextQueryKey = contextQuery
    ? JSON.stringify([
        props.draftKey,
        props.providerPicker?.activeId,
        props.modelProvider?.id,
        contextQuery.trigger,
        contextQuery.query,
      ])
    : "";
  const contextSearchAvailable = Boolean(props.searchContexts);
  React.useEffect(() => {
    let cancelled = false;
    if (!contextQueryKey || !contextSearchAvailable) return;
    const [, , kind, query] = JSON.parse(contextQueryKey) as [
      string,
      string | null,
      "@" | "#",
      string,
    ];
    setContextSearch({ key: contextQueryKey, items: [], status: "loading" });
    const timer = setTimeout(() => {
      void Promise.resolve()
        .then(() => contextLoader.current!(kind, query))
        .then((result) => {
          if (!cancelled)
            setContextSearch({ key: contextQueryKey, items: result, status: "ready" });
        })
        .catch((reason) => {
          if (!cancelled) {
            setContextSearch({
              key: contextQueryKey,
              items: [],
              status: "error",
              error: reason instanceof Error ? reason.message : String(reason),
            });
          }
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [contextQueryKey, contextSearchAvailable]);
  const contexts =
    contextSearchAvailable && contextSearch?.key === contextQueryKey ? contextSearch.items : [];
  const contextLoading = Boolean(
    contextQuery &&
    contextSearchAvailable &&
    (contextSearch?.key !== contextQueryKey || contextSearch.status === "loading"),
  );
  const perform = async (action: () => Promise<unknown>) => {
    if (pending.current) return;
    pending.current = true;
    setSending(true);
    setError("");
    setValidationError("");
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      pending.current = false;
      setSending(false);
    }
  };
  const effectiveDelivery = props.active && capabilities?.steering ? followUp : "queue";
  const overLimit =
    props.maxLength !== undefined && draft.text.length > props.maxLength
      ? `Keep your message under ${props.maxLength.toLocaleString()} characters.`
      : undefined;
  const submit = (delivery: "queue" | "steer" = effectiveDelivery) => {
    if (
      props.isDisabled ||
      pending.current ||
      optionsPending ||
      (delivery === "steer" && (!capabilities?.steering || props.interactionsPending))
    )
      return;
    recall.current = null;
    const invalid = composerValidation(draft) ?? overLimit;
    if (invalid || uploads.length) {
      setValidationError(invalid ?? "Wait for uploads or remove failed attachments.");
      return;
    }
    const submittedRevision = revision.current;
    const submitted = { ...draft, submissionId: draft.submissionId ?? crypto.randomUUID() };
    setMemory((value) => ({ ...value, draft: submitted }));
    void perform(async () => {
      await props.onSubmit(draftSubmission(submitted), delivery, submitted.submissionId);
      setMemory((value) => ({
        ...value,
        history: [submitted, ...value.history].slice(0, 50),
        draft:
          revision.current === submittedRevision
            ? {
                text: "",
                model: submitted.model,
                reasoningEffort: submitted.reasoningEffort,
                serviceTier: submitted.serviceTier,
                mode: submitted.mode,
                config: submitted.config,
              }
            : value.draft,
      }));
    });
  };
  const startUpload = async (upload: Upload) => {
    setUploads((value) => [
      ...value.filter((item) => item.id !== upload.id),
      { ...upload, status: "uploading", error: undefined },
    ]);
    try {
      const attachment = await props.upload!(upload.file);
      if (cancelledUploads.current.has(upload.id)) return;
      recall.current = null;
      revision.current += 1;
      setMemory((value) => ({
        ...value,
        draft: { ...value.draft, attachments: [...(value.draft.attachments ?? []), attachment] },
      }));
      setUploads((value) => value.filter((item) => item.id !== upload.id));
    } catch (reason) {
      if (cancelledUploads.current.has(upload.id)) return;
      setUploads((value) =>
        value.map((item) =>
          item.id === upload.id ? { ...item, status: "failed", error: String(reason) } : item,
        ),
      );
    }
  };
  const addFiles = (incoming: File[]) => {
    if (pending.current) {
      setError("Wait for the current operation before adding attachments.");
      return false;
    }
    revision.current += 1;
    if (!capabilities?.attachments || !props.upload) {
      setError("This provider does not support attachments.");
      return false;
    }
    if (
      (draft.attachments?.length ?? 0) + uploads.length + incoming.length >
      COMPOSER_LIMITS.attachments
    ) {
      setError(`Use at most ${COMPOSER_LIMITS.attachments} attachments.`);
      return false;
    }
    let accepted = false;
    for (const file of incoming) {
      const limit = file.type.startsWith("image/")
        ? COMPOSER_LIMITS.imageBytes
        : COMPOSER_LIMITS.fileBytes;
      if (file.size > limit) {
        setError(`${file.name} exceeds the ${limit / 1024 / 1024} MB limit.`);
        continue;
      }
      void startUpload({ id: crypto.randomUUID(), file, status: "uploading" });
      accepted = true;
    }
    return accepted;
  };
  const hasDraftContent = hasComposerDraftContent;
  const stashOrRestore = () => {
    if (uploads.length || pending.current || optionsPending || props.isDisabled) return;
    recall.current = null;
    revision.current += 1;
    if (!hasDraftContent(draft) && memory.stash.length > 1) {
      setShowHistory(true);
      return;
    }
    setMemory((value) => {
      if (hasDraftContent(value.draft)) {
        const {
          document: _document,
          submissionId: _submissionId,
          attachments: _attachments,
          contexts: _contexts,
          skills: _skills,
          ...settings
        } = value.draft;
        return {
          ...value,
          stash: [value.draft, ...value.stash].slice(0, 20),
          draft: { ...settings, text: "" },
        };
      }
      if (value.stash.length !== 1) return value;
      return {
        ...value,
        draft: { ...richComposerDraft(value.stash[0]!), submissionId: undefined },
        stash: [],
      };
    });
  };
  const navigateHistory = (direction: "backward" | "forward") => {
    if (
      uploads.length ||
      pending.current ||
      draft.attachments?.length ||
      draft.contexts?.length ||
      draft.skills?.length ||
      documentContexts(draft.document).length
    )
      return false;
    const position = recall.current;
    if (position ? draft.text !== position.text : draft.text.length > 0) return false;
    const entries = (props.promptHistory ?? memory.history.map((item) => item.text)).filter(
      (text) => text.length > 0,
    );
    const index = position
      ? position.index + (direction === "backward" ? 1 : -1)
      : direction === "backward"
        ? 0
        : -1;
    if (index >= entries.length || (!position && index < 0)) return false;
    const text = index < 0 ? "" : entries[index]!;
    recall.current = index < 0 ? null : { index, text };
    revision.current += 1;
    setTrigger(null);
    setMemory((value) => ({
      ...value,
      draft: { ...value.draft, text, document: undefined, submissionId: undefined },
    }));
    return true;
  };
  const sendQueued = (id?: string) => {
    if (props.interactionsPending || props.isDisabled || pending.current || !props.onSendNow)
      return;
    const queued = (props.submissions ?? [])
      .filter((item) => item.state === "queued")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const target = id ? queued.find((item) => item.id === id) : queued[0];
    if (target) void perform(() => props.onSendNow!(target.id));
  };
  const localCommands: ComposerSuggestion[] = [
    ...(capabilities?.modelSelection && catalog?.models.length
      ? [
          {
            id: "model",
            label: "/model",
            description: "Choose the response model",
            action: () => setModelOpen(true),
          },
        ]
      : []),
    ...(capabilities?.planMode
      ? [
          {
            id: "plan",
            label: "/plan",
            description: "Switch to plan mode",
            action: () => update({ mode: "plan" }),
          },
          {
            id: "default",
            label: "/default",
            description: "Switch to build mode",
            action: () => update({ mode: "default" }),
          },
        ]
      : []),
    ...(capabilities?.feedback && props.onFeedback
      ? [
          {
            id: "feedback",
            label: "/feedback",
            description: "Send feedback to the provider",
            action: props.onFeedback,
          },
        ]
      : []),
    ...(props.onLimits
      ? [
          {
            id: "limits",
            label: "/limits",
            description: "Show provider account usage",
            action: props.onLimits,
          },
        ]
      : []),
    {
      id: "stash",
      label: "/stash",
      description: "Save this draft for later",
      action: stashOrRestore,
    },
    ...(capabilities?.compaction && props.onCompact
      ? [
          {
            id: "compact",
            label: "/compact",
            description: "Compact the provider conversation",
            action: () => {
              void perform(props.onCompact!);
            },
          },
        ]
      : []),
  ];
  const skillSuggestions = (capabilities?.skills ? (catalog?.skills ?? []) : [])
    .filter((skill) => skill.enabled !== false)
    .map((skill) => ({
      id: `skill:${skill.path}`,
      label: `$${skill.name}`,
      description: skill.description,
      context: {
        id: `skill:${skill.path}`,
        kind: "skill" as const,
        label: `$${skill.name}`,
        path: skill.path,
      },
    }));
  const suggestions: ComposerSuggestion[] = !trigger
    ? []
    : trigger.trigger === "/"
      ? [
          ...localCommands,
          ...(trigger.isPromptStart ? (catalog?.commands ?? []) : [])
            .filter((command) => !localCommands.some((local) => local.id === command.name))
            .map((command) => ({
              id: `command:${command.name}`,
              label: `/${command.name}`,
              description: command.description ?? command.inputHint ?? "Run provider command",
              keywords: command.inputHint ? [command.inputHint] : undefined,
              text: `/${command.name} `,
            })),
          ...(showSlashSkills
            ? skillSuggestions.map((skill) => ({
                ...skill,
                label: `/skill:${skill.context.label.slice(1)}`,
              }))
            : []),
        ]
      : trigger.trigger === "$"
        ? skillSuggestions
        : contexts.map(composerContextSuggestion);
  const rankedSuggestions =
    trigger && (trigger.trigger === "/" || trigger.trigger === "$")
      ? searchComposerSuggestions(suggestions, trigger.query)
      : suggestions;
  const suggestionStatus: ComposerSuggestionStatus = {
    label:
      trigger?.trigger === "/"
        ? "Commands"
        : trigger?.trigger === "$"
          ? "Skills"
          : trigger?.trigger === "#"
            ? "Pull requests"
            : "Files",
    loading: contextLoading,
    error: Boolean(
      contextQuery && contextSearch?.key === contextQueryKey && contextSearch.status === "error",
    ),
    message: contextLoading
      ? trigger?.trigger === "#"
        ? "Finding pull requests…"
        : "Searching workspace files…"
      : contextQuery && !contextSearchAvailable
        ? trigger?.trigger === "#"
          ? "Pull request search is unavailable for this chat."
          : "File search is unavailable for this chat."
        : contextQuery && contextSearch?.key === contextQueryKey && contextSearch.status === "error"
          ? (contextSearch.error ?? "Search could not be completed.")
          : trigger?.trigger === "$"
            ? !capabilities?.skills
              ? "This provider does not support skills."
              : "No matching skills. Try / to browse commands."
            : trigger?.trigger === "#"
              ? "No matching pull requests."
              : trigger?.trigger === "@"
                ? "No matching files."
                : "No matching commands.",
  };
  const restore = (value: ComposerDraft, stashIndex?: number) => {
    recall.current = null;
    revision.current += 1;
    setTrigger(null);
    setValidationError("");
    setMemory((current) => restoreComposerDraft(current, value, stashIndex));
  };
  const canAttachFiles = Boolean(capabilities?.attachments && props.upload);
  const attachEntries: ComposerAttachItem[] = [
    ...(props.upload
      ? [
          {
            label: "Files",
            description: canAttachFiles
              ? "Images and documents, or paste and drop them"
              : "Unavailable for this provider",
            icon: Paperclip,
            isDisabled: !canAttachFiles,
            onClick: () => files.current?.click(),
          },
        ]
      : []),
    ...(capabilities?.structuredInput
      ? [
          {
            label: "Context",
            description: "A terminal excerpt or preview annotation",
            icon: TextQuote,
            onClick: () => setShowContext(true),
          },
        ]
      : []),
    ...(props.attachItems ?? []),
  ];
  const attachMenu = attachEntries.length ? (
    <DropdownMenu
      button={{
        label: "Attach",
        icon: <Icon icon={Plus} size="sm" />,
        isIconOnly: true,
        variant: "ghost",
        size: "sm",
        tooltip: "Attach files, context, or sources",
      }}
      hasChevron={false}
      placement="above"
      menuWidth={280}
    >
      {attachEntries.map((item) => (
        <DropdownMenuItem
          key={item.label}
          label={item.label}
          description={item.description}
          icon={item.icon ? <Icon icon={item.icon} size="sm" /> : undefined}
          isDisabled={item.isDisabled}
          onClick={item.onClick}
        />
      ))}
    </DropdownMenu>
  ) : null;
  const modelControl = (
    <ComposerModelPicker
      catalog={catalog}
      value={draft}
      onChange={update}
      providerPicker={props.providerPicker}
      provider={props.modelProvider}
      scope={props.draftKey}
      isDisabled={
        (props.modelSelectionDisabled ?? props.isDisabled) ||
        sending ||
        pending.current ||
        uploads.length > 0
      }
      onBusyChange={setOptionsPending}
      open={modelOpen}
      onOpenChange={setModelOpen}
    />
  );
  return (
    <CodingConversationColumn gap={2}>
      {error && (
        <StatusNotice
          source="Composer"
          noticeKey={`${props.draftKey}:composer-error:${error}`}
          status="error"
          title="Composer action failed"
          description={error}
          isDismissable
          onDismiss={() => setError("")}
        />
      )}
      {(props.submissions ?? [])
        .filter(
          (submission) =>
            submission.state !== "sent" && !restoredSubmissions.includes(submission.id),
        )
        .map((submission) => (
          <HStack key={submission.id} gap={2} vAlign="center" wrap="wrap">
            <Token
              label={
                SUBMISSION_STATE_LABEL[submission.state] ?? submission.state.replaceAll("_", " ")
              }
              size="sm"
              color={submission.state === "failed" ? "red" : "gray"}
            />
            <Text type="supporting">{submission.input.text.slice(0, 100)}</Text>
            {submission.error && (
              <Text type="supporting" color="secondary">
                {submission.error}
              </Text>
            )}
            {props.onSendNow && submission.state === "queued" && (
              <Button
                label="Send now"
                size="sm"
                variant="ghost"
                isDisabled={sending || props.isDisabled || props.interactionsPending}
                onClick={() => sendQueued(submission.id)}
              />
            )}
            {props.onRestore && ["queued", "failed", "cancelled"].includes(submission.state) && (
              <Button
                label={submission.state === "cancelled" ? "Return to draft" : "Restore"}
                size="sm"
                variant="ghost"
                isDisabled={sending}
                onClick={() =>
                  void perform(async () => {
                    const result = await props.onRestore!(submission.id);
                    restore(result.input);
                    setRestoredSubmissions((values) => [...values, submission.id]);
                  })
                }
              />
            )}
          </HStack>
        ))}
      <ChatComposer
        value={draft.text}
        onSubmit={() => submit()}
        placeholder={
          props.placeholder ?? "Ask anything, @ files, $ skills, / commands, # pull requests"
        }
        elevation="none"
        density="balanced"
        className="coding-composer-surface"
        headerActions={props.extraHeader}
        status={
          validationError || overLimit
            ? { type: "error", message: validationError || overLimit! }
            : undefined
        }
        input={
          <RichComposerInput
            label={props.inputLabel}
            autoFocus={props.autoFocus}
            document={draft.document}
            onDocument={(document, text) => update({ document, text })}
            suggestions={rankedSuggestions}
            suggestionTrigger={trigger}
            suggestionStatus={suggestionStatus}
            onTrigger={setTrigger}
            onFiles={capabilities?.attachments && props.upload ? addFiles : undefined}
            attachmentNames={[
              ...(draft.attachments ?? []).flatMap((attachment) =>
                attachment.name ? [attachment.name] : [],
              ),
              ...uploads.map((upload) => upload.file.name),
            ]}
            onLargePaste={(file) => {
              const accepted = addFiles([file]);
              if (accepted) setLargePaste(file);
              return accepted;
            }}
            loadContextPreview={props.loadContextPreview}
            contextPreviewScope={
              props.modelProvider?.id ?? props.providerPicker?.activeId ?? props.draftKey
            }
            onTransferContexts={async (contexts) => {
              if (pending.current)
                throw new Error("Wait for the current operation before pasting context.");
              const dependencies = [
                ...new Map(
                  contexts
                    .flatMap((context) => context.attachments ?? [])
                    .map((attachment) => [attachment.id, attachment]),
                ).values(),
              ];
              if (!props.copyAttachment || !capabilities?.attachments)
                throw new Error(
                  "This provider cannot copy screenshots. Attach them again after selecting a supported provider.",
                );
              if (
                (draft.attachments?.length ?? 0) + uploads.length + dependencies.length >
                COMPOSER_LIMITS.attachments
              )
                throw new Error(`Use at most ${COMPOSER_LIMITS.attachments} attachments.`);
              pending.current = true;
              setSending(true);
              setError("");
              try {
                const copies = await Promise.all(
                  dependencies.map((attachment) => props.copyAttachment!(attachment)),
                );
                recall.current = null;
                revision.current += 1;
                setMemory((value) => ({
                  ...value,
                  draft: {
                    ...value.draft,
                    attachments: [...(value.draft.attachments ?? []), ...copies],
                    submissionId: undefined,
                  },
                }));
                const mapped = new Map(
                  dependencies.map((attachment, index) => [attachment.id, copies[index]!]),
                );
                return contexts.map((context) => ({
                  ...context,
                  id: `${context.kind}:${crypto.randomUUID()}`,
                  attachments: context.attachments?.map((attachment) => mapped.get(attachment.id)!),
                }));
              } finally {
                pending.current = false;
                setSending(false);
              }
            }}
            onPasteError={setError}
            onHistory={navigateHistory}
            onStash={stashOrRestore}
            onSendQueued={() => sendQueued()}
          />
        }
        drawer={
          <VStack gap={3}>
            {props.extraDrawer}
            {largePaste &&
              (uploads.some((upload) => upload.file === largePaste) ||
                draft.attachments?.some((attachment) => attachment.name === largePaste.name)) && (
                <ComposerPasteNotice file={largePaste} onDismiss={() => setLargePaste(undefined)} />
              )}
            {showContext && (
              <ComposerContextForm
                attachments={draft.attachments}
                uploading={uploads.length > 0}
                onClose={() => setShowContext(false)}
                onScreenshot={
                  capabilities?.attachments && props.upload
                    ? () => files.current?.click()
                    : undefined
                }
                onAdd={(context) => {
                  recall.current = null;
                  revision.current += 1;
                  setMemory((value) => ({
                    ...value,
                    draft: appendComposerContext(value.draft, context),
                  }));
                }}
              />
            )}
            {draft.attachments?.map((attachment, index) => (
              <ComposerAttachment
                key={attachment.id ?? index}
                attachment={attachment}
                onRemove={() => update(removeComposerAttachment(draft, index))}
              />
            ))}
            {uploads.map((upload) => (
              <HStack key={upload.id} gap={1}>
                <Text type="supporting">
                  {upload.file.name} · {upload.status}
                </Text>
                {upload.status === "failed" && (
                  <Button
                    label="Retry upload"
                    tooltip={upload.error}
                    size="sm"
                    variant="ghost"
                    onClick={() => void startUpload(upload)}
                  />
                )}
                <Button
                  label="Remove upload"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    cancelledUploads.current.add(upload.id);
                    setUploads((value) => value.filter((item) => item.id !== upload.id));
                  }}
                />
              </HStack>
            ))}
          </VStack>
        }
        footerActions={
          <HStack gap={1} vAlign="center" wrap="wrap" aria-label="Message controls">
            {props.extraFooter}
            {attachMenu}
            <input
              ref={files}
              type="file"
              multiple
              hidden
              aria-label="Attach files"
              onChange={(event) => {
                addFiles([...(event.currentTarget.files ?? [])]);
                event.currentTarget.value = "";
              }}
            />
            {props.showModel !== false && modelControl}
            {capabilities?.planMode && (
              <ToggleButton
                label="Plan first"
                tooltip={
                  draft.mode === "plan"
                    ? "Plan mode: the agent proposes a plan before editing"
                    : "Build mode: the agent edits directly. Turn on to plan first."
                }
                icon={<Icon icon={ListChecks} size="sm" />}
                isIconOnly
                size="sm"
                isPressed={draft.mode === "plan"}
                onPressedChange={(pressed) => update({ mode: pressed ? "plan" : "default" })}
              />
            )}
            {props.extraToolbar}
          </HStack>
        }
        sendActions={
          <HStack gap={1} vAlign="center">
            <ComposerDraftPicker
              stash={memory.stash}
              history={composerHistoryDrafts(memory.history, props.promptHistory)}
              open={showHistory}
              onOpenChange={setShowHistory}
              canSave={hasDraftContent(draft)}
              isDisabled={Boolean(uploads.length || sending || optionsPending || props.isDisabled)}
              onSave={stashOrRestore}
              onRestore={(value, stashIndex) => {
                if (uploads.length || pending.current || optionsPending || props.isDisabled) return;
                restore(value, stashIndex);
              }}
            />
            {props.active && props.onStop && (
              <Button
                label="Stop"
                size="sm"
                variant="ghost"
                isIconOnly
                icon={<Icon icon={Square} size="sm" />}
                tooltip="Stop generation"
                isDisabled={sending}
                onClick={() => void perform(() => Promise.resolve(props.onStop!()))}
              />
            )}
            {props.active && capabilities?.steering && (
              <Button
                label="Send now"
                size="sm"
                variant="ghost"
                isIconOnly
                icon={<Icon icon={CornerUpRight} size="sm" />}
                tooltip="Steer the running agent"
                isDisabled={
                  props.isDisabled ||
                  sending ||
                  optionsPending ||
                  !!composerValidation(draft) ||
                  uploads.length > 0 ||
                  props.interactionsPending
                }
                onClick={() => submit("steer")}
              />
            )}
          </HStack>
        }
        sendButton={
          <IconButton
            label={
              sending
                ? "Sending…"
                : (props.sendLabel ??
                  (props.active
                    ? effectiveDelivery === "steer"
                      ? "Steer message"
                      : "Queue message"
                    : "Send"))
            }
            icon={<Icon icon="arrowUp" size="sm" />}
            tooltip={
              props.sendLabel ?? (props.active ? "Queue or steer this message" : "Send message")
            }
            variant="primary"
            size="sm"
            isDisabled={
              props.isDisabled ||
              sending ||
              optionsPending ||
              !!composerValidation(draft) ||
              !!overLimit ||
              uploads.length > 0 ||
              (effectiveDelivery === "steer" && props.interactionsPending)
            }
            onClick={() => submit()}
          />
        }
      />
      <Text type="supporting" color="secondary" className="composer-keyboard-hint">
        {props.hint ??
          `Enter to ${props.active ? effectiveDelivery : "send"} · Shift Enter for a new line · ↑ for history`}
      </Text>
    </CodingConversationColumn>
  );
}
