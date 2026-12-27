import React from "react";
import { Node, mergeAttributes, type Editor, type JSONContent } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useChatComposerContext } from "@astryxdesign/core/Chat";
import { useLayer } from "@astryxdesign/core/Layer";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import {
  COMPOSER_LIMITS,
  type ConversationContext,
  type ConversationContextPreview,
} from "@agent-canvas/shared";
import { ComposerPreviewPopover } from "./ComposerPreviewPopover";
import { contextPreviewDetail, nextPastedTextName, textComposerPreview } from "./composer-preview";
import { composerTrigger, parseComposerContext } from "./composer-state";
import {
  ComposerSuggestionDrawer,
  type ComposerSuggestionStatus,
} from "./ComposerSuggestionDrawer";
import {
  activeComposerSuggestion,
  composerSuggestionOptionId,
  type ComposerSuggestion,
} from "./composer-suggestions";
export type { ComposerSuggestion } from "./composer-suggestions";
const ContextReference = Node.create({
  name: "contextReference",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({
    context: {
      default: null,
      parseHTML: (element) => {
        try {
          return (
            parseComposerContext(
              JSON.parse(element.getAttribute("data-composer-payload") ?? "null"),
            ) ?? null
          );
        } catch {
          return null;
        }
      },
      renderHTML: (attributes) => ({
        "data-composer-payload": JSON.stringify(parseComposerContext(attributes.context) ?? null),
      }),
    },
  }),
  parseHTML: () => [
    {
      tag: "mark[data-composer-context]",
      getAttrs: (element) => {
        try {
          return parseComposerContext(
            JSON.parse(element.getAttribute("data-composer-payload") ?? "null"),
          )
            ? {}
            : false;
        } catch {
          return false;
        }
      },
    },
  ],
  renderHTML: ({ node, HTMLAttributes }) => [
    "mark",
    mergeAttributes(HTMLAttributes, {
      "data-composer-context": parseComposerContext(node.attrs.context)?.id,
      role: "button",
      tabindex: "0",
      "aria-label": `Preview ${parseComposerContext(node.attrs.context)?.label ?? "context"}`,
      title: "Click to preview context",
      style:
        "color:var(--color-text-accent);background:var(--color-background-muted);border-radius:var(--radius-inner);padding-inline:var(--spacing-1)",
    }),
    parseComposerContext(node.attrs.context)?.label ?? "Context",
  ],
  renderText: ({ node }) => parseComposerContext(node.attrs.context)?.label ?? "",
});
export function plainComposerDocument(text: string): JSONContent {
  return {
    type: "doc",
    content: text
      .split("\n")
      .map((line) => ({ type: "paragraph", content: line ? [{ type: "text", text: line }] : [] })),
  };
}

function triggerAtCaret(editor: Editor): ReturnType<typeof composerTrigger> {
  const { $from } = editor.state.selection;
  const trigger = composerTrigger(
    $from.parent.textBetween(0, $from.parentOffset, "", (node) =>
      node.type.name === "hardBreak" ? "\n" : "\uFFFC",
    ),
  );
  return trigger ? { ...trigger, isPromptStart: $from.pos - trigger.length === 1 } : null;
}

/** Reusable Tiptap input registered with the Astryx composer focus contract. */
export function RichComposerInput({
  document,
  onDocument,
  suggestions,
  suggestionTrigger = null,
  suggestionStatus = { label: "Suggestions", message: "No matches found." },
  onTrigger,
  onFiles,
  onHistory,
  onStash,
  onSendQueued,
  onTransferContexts,
  onPasteError,
  onLargePaste,
  attachmentNames = [],
  loadContextPreview,
  contextPreviewScope = "",
  label = "Session follow-up",
  autoFocus = false,
}: {
  document?: JSONContent;
  onDocument: (document: JSONContent, text: string) => void;
  suggestions: ComposerSuggestion[];
  suggestionTrigger?: ReturnType<typeof composerTrigger>;
  suggestionStatus?: ComposerSuggestionStatus;
  onTrigger: (trigger: ReturnType<typeof composerTrigger>) => void;
  onFiles?: (files: File[]) => void;
  onHistory?: (direction: "backward" | "forward") => boolean;
  onStash?: () => void;
  onSendQueued?: () => void;
  onTransferContexts?: (contexts: ConversationContext[]) => Promise<ConversationContext[]>;
  onPasteError?: (error: string) => void;
  onLargePaste?: (file: File) => boolean;
  attachmentNames?: string[];
  loadContextPreview?: (
    context: ConversationContext,
    signal: AbortSignal,
  ) => Promise<ConversationContextPreview>;
  contextPreviewScope?: string;
  label?: string;
  /** Claims the opening focus of a surrounding dialog (Astryx honours data-autofocus). */
  autoFocus?: boolean;
}) {
  const context = useChatComposerContext();
  const listId = React.useId();
  const searchKey = suggestionTrigger
    ? JSON.stringify([suggestionTrigger.trigger, suggestionTrigger.query])
    : "";
  const [highlighted, setHighlighted] = React.useState<{ key: string; id: string } | null>(null);
  const [preview, setPreview] = React.useState<{
    context: ConversationContext;
    anchor: HTMLElement;
  }>();
  const reservedPasteNames = React.useRef(new Set<string>());
  const activeId = activeComposerSuggestion(suggestions, highlighted, searchKey);
  const current = React.useRef({
    context,
    onDocument,
    suggestions,
    suggestionTrigger,
    suggestionStatus,
    activeId,
    searchKey,
    onTrigger,
    onFiles,
    onHistory,
    onStash,
    onSendQueued,
    onTransferContexts,
    onPasteError,
    onLargePaste,
    attachmentNames,
  });
  current.current = {
    context,
    onDocument,
    suggestions,
    suggestionTrigger,
    suggestionStatus,
    activeId,
    searchKey,
    onTrigger,
    onFiles,
    onHistory,
    onStash,
    onSendQueued,
    onTransferContexts,
    onPasteError,
    onLargePaste,
    attachmentNames,
  };
  const dismiss = React.useCallback(() => current.current.onTrigger(null), []);
  // Native light-dismiss treats a click in the editor as outside the popup.
  // The editor owns this menu; keep it open while its trigger is still active.
  const layer = useLayer({ mode: "context", lightDismiss: false, onHide: dismiss });
  const choose = React.useRef<(suggestion: ComposerSuggestion) => void>(() => undefined);
  const editorRef = React.useRef<ReturnType<typeof useEditor>>(null);
  const pasteAsTextUntil = React.useRef(0);
  const historyCaret = React.useRef(false);
  const [historyRevision, setHistoryRevision] = React.useState(0);
  const syncTrigger = ({ editor }: { editor: Editor }) => {
    current.current.onTrigger(triggerAtCaret(editor));
    setHighlighted(null);
  };
  const contextFromTarget = (target: EventTarget | null) => {
    const anchor =
      target instanceof Element ? target.closest<HTMLElement>("mark[data-composer-context]") : null;
    if (!anchor) return;
    try {
      const context = parseComposerContext(
        JSON.parse(anchor.getAttribute("data-composer-payload") ?? "null"),
      );
      if (context) return { context, anchor };
    } catch {
      /* Ignore malformed pasted markup. */
    }
  };
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({
        heading: false,
        blockquote: false,
        horizontalRule: false,
        link: false,
      }),
      ContextReference,
    ],
    content: document ?? plainComposerDocument(context?.value ?? ""),
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-label": label,
        "aria-multiline": "true",
        "aria-autocomplete": "list",
        ...(suggestionTrigger ? { "aria-controls": listId } : {}),
        ...(suggestionTrigger && activeId
          ? { "aria-activedescendant": composerSuggestionOptionId(listId, activeId) }
          : {}),
        "data-session-focus": "follow-up",
        ...(autoFocus ? { "data-autofocus": "true" } : {}),
        style:
          "outline:none;min-height:var(--spacing-12);max-height:calc(var(--spacing-12) * 5);overflow-y:auto;white-space:pre-wrap;font-family:var(--font-family-body);font-size:var(--text-body-size);line-height:var(--text-body-leading);color:var(--color-text-primary)",
      },
      handleDOMEvents: {
        mousedown: (_view, event) => {
          if (event.button !== 0 || !contextFromTarget(event.target)) return false;
          // A pointer preview must not move the ProseMirror selection.
          event.preventDefault();
          return true;
        },
        click: (_view, event) => {
          const selected = contextFromTarget(event.target);
          if (!selected) return false;
          event.preventDefault();
          setPreview(selected);
          current.current.onTrigger(null);
          return true;
        },
        // ProseMirror preventDefaults Escape, and overlays (Astryx focus traps,
        // dialogs) ignore a prevented Escape, so a composer inside a dialog
        // could never close it. With no suggestion list to dismiss, claim the
        // event before ProseMirror does and leave it unprevented for them.
        keydown: (_view, event) => {
          pasteAsTextUntil.current =
            event.key.toLowerCase() === "v" &&
            event.shiftKey &&
            (event.metaKey || event.ctrlKey) &&
            !event.altKey
              ? Date.now() + 1_000
              : 0;
          const selected = contextFromTarget(event.target);
          if (selected && !event.isComposing && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            setPreview(selected);
            current.current.onTrigger(null);
            return true;
          }
          return event.key === "Escape" && !event.isComposing && !current.current.suggestionTrigger;
        },
      },
      handleKeyDown: (view, event) => {
        if (event.isComposing || view.composing) return false;
        const state = current.current;
        if ((event.metaKey || event.ctrlKey) && !event.altKey) {
          if (event.key.toLowerCase() === "s" && !event.shiftKey && state.onStash) {
            event.preventDefault();
            state.onStash();
            return true;
          }
          if (event.key === "Enter" && event.shiftKey && state.onSendQueued) {
            event.preventDefault();
            state.onSendQueued();
            return true;
          }
        }
        if (state.suggestionTrigger && event.key === "Escape") {
          event.preventDefault();
          state.onTrigger(null);
          return true;
        }
        if (
          state.suggestionTrigger &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          ["ArrowDown", "ArrowUp", "Home", "End", "Enter", "Tab"].includes(event.key) &&
          (state.suggestions.length ||
            (state.suggestionStatus.loading && ["Enter", "Tab"].includes(event.key)))
        ) {
          event.preventDefault();
          if (!state.suggestions.length) return true;
          const index = Math.max(
            0,
            state.suggestions.findIndex((item) => item.id === state.activeId),
          );
          if (event.key === "Enter" || event.key === "Tab")
            choose.current(state.suggestions[index]);
          else {
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? state.suggestions.length - 1
                  : (index + (event.key === "ArrowDown" ? 1 : -1) + state.suggestions.length) %
                    state.suggestions.length;
            setHighlighted({ key: state.searchKey, id: state.suggestions[next].id });
          }
          return true;
        }
        if (
          (event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          view.state.selection.empty &&
          state.onHistory
        ) {
          const backward = event.key === "ArrowUp";
          const caret = view.coordsAtPos(view.state.selection.head);
          const edge = view.coordsAtPos(
            backward ? 1 : Math.max(1, view.state.doc.content.size - 1),
          );
          if (
            Math.abs(caret.top - edge.top) < 2 &&
            state.onHistory(backward ? "backward" : "forward")
          ) {
            historyCaret.current = true;
            setHistoryRevision((value) => value + 1);
            event.preventDefault();
            return true;
          }
        }
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          if (!state.context?.isDisabled) state.context?.onSubmit(state.context.value);
          return true;
        }
        return false;
      },
      handlePaste: (view, event) => {
        const keepEditable = Date.now() <= pasteAsTextUntil.current;
        pasteAsTextUntil.current = 0;
        const html = event.clipboardData?.getData("text/html");
        if (!keepEditable && html && html.length <= COMPOSER_LIMITS.textCharacters * 4) {
          const parsed = new DOMParser().parseFromString(html, "text/html");
          const marks = [...parsed.querySelectorAll("mark[data-composer-context]")];
          const dependencies = marks.flatMap((mark) => {
            try {
              const value = parseComposerContext(
                JSON.parse(mark.getAttribute("data-composer-payload") ?? "null"),
              );
              return value?.attachments?.length ? [{ mark, context: value }] : [];
            } catch {
              return [];
            }
          });
          if (dependencies.length) {
            const transfer = current.current.onTransferContexts;
            if (!transfer) {
              current.current.onPasteError?.(
                "Copying attached context is unavailable. Attach the screenshot again.",
              );
              return true;
            }
            void transfer(dependencies.map((item) => item.context))
              .then((copied) => {
                const target = editorRef.current;
                if (!target || target.isDestroyed) return;
                dependencies.forEach(({ mark }, index) => {
                  mark.setAttribute("data-composer-payload", JSON.stringify(copied[index]));
                  mark.setAttribute("data-composer-context", copied[index]!.id);
                });
                target.commands.insertContentAt(target.state.selection.to, parsed.body.innerHTML);
              })
              .catch((reason) =>
                current.current.onPasteError?.(
                  `${reason instanceof Error ? reason.message : String(reason)} Paste again to retry.`,
                ),
              );
            return true;
          }
        }
        const files = [...(event.clipboardData?.files ?? [])];
        if (files.length && current.current.onFiles) {
          current.current.onFiles(files);
          return true;
        }
        const text = event.clipboardData?.getData("text/plain") ?? "";
        if (keepEditable && text) {
          view.dispatch(view.state.tr.insertText(text).scrollIntoView());
          return true;
        }
        const selectedText = view.state.doc.textBetween(
          view.state.selection.from,
          view.state.selection.to,
          "\n",
          (node) => parseComposerContext(node.attrs.context)?.label ?? "",
        );
        const nextLength =
          (editorRef.current?.getText({ blockSeparator: "\n" }).length ?? 0) -
          selectedText.length +
          text.length;
        if (
          text &&
          current.current.onFiles &&
          (new TextEncoder().encode(text).length >= COMPOSER_LIMITS.largePasteBytes ||
            nextLength > COMPOSER_LIMITS.textCharacters)
        ) {
          const name = nextPastedTextName([
            ...current.current.attachmentNames,
            ...reservedPasteNames.current,
          ]);
          const file = new File([text], name, { type: "text/plain" });
          const accepted = current.current.onLargePaste
            ? current.current.onLargePaste(file)
            : (current.current.onFiles([file]), true);
          if (accepted) reservedPasteNames.current.add(name);
          return true;
        }
        return false;
      },
      handleDrop: (_view, event) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (files.length && current.current.onFiles) {
          current.current.onFiles(files);
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor }) =>
      current.current.onDocument(editor.getJSON(), editor.getText({ blockSeparator: "\n" })),
    onBlur: () => current.current.onTrigger(null),
    onFocus: syncTrigger,
    onSelectionUpdate: syncTrigger,
  });
  editorRef.current = editor;
  choose.current = (suggestion) => {
    if (!editor) return;
    const { from } = editor.state.selection;
    const trigger = triggerAtCaret(editor);
    if (!trigger) return;
    editor
      .chain()
      .focus()
      .deleteRange({ from: from - trigger.length, to: from })
      .insertContent(
        suggestion.context
          ? [
              { type: "contextReference", attrs: { context: suggestion.context } },
              { type: "text", text: " " },
            ]
          : (suggestion.text ?? ""),
      )
      .run();
    suggestion.action?.();
    current.current.onTrigger(null);
  };
  React.useEffect(() => {
    if (!editor) return;
    const incoming = document ?? plainComposerDocument(context?.value ?? "");
    if (JSON.stringify(editor.getJSON()) !== JSON.stringify(incoming))
      editor.commands.setContent(incoming, { emitUpdate: false });
    if (historyCaret.current) {
      historyCaret.current = false;
      editor.commands.setTextSelection(Math.max(1, editor.state.doc.content.size - 1));
    }
  }, [document, context?.value, editor, historyRevision]);
  React.useEffect(() => {
    editor?.setEditable(!context?.isDisabled);
  }, [editor, context?.isDisabled]);
  React.useEffect(() => {
    if (preview && !preview.anchor.isConnected) setPreview(undefined);
  }, [document, preview]);
  React.useEffect(() => {
    const ref = context?.inputControlRef;
    if (!ref || !editor) return;
    ref.current = {
      focus: () => {
        editor.commands.focus();
      },
    };
    return () => {
      ref.current = null;
    };
  }, [editor, context?.inputControlRef]);
  const { show, hide } = layer;
  const menuOpen = Boolean(suggestionTrigger);
  React.useLayoutEffect(() => {
    if (menuOpen) show();
    else hide();
  }, [menuOpen, show, hide]);
  React.useEffect(() => {
    if (!menuOpen || !editor) return;
    const owner = editor.view.dom.ownerDocument;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof globalThis.Node)) return;
      const shell = editor.view.dom.closest(".coding-composer-surface") ?? editor.view.dom;
      const popup = owner.getElementById(listId)?.closest(".composer-suggestion-layer");
      if (!shell.contains(target) && !popup?.contains(target)) dismiss();
    };
    owner.addEventListener("pointerdown", onPointerDown);
    return () => owner.removeEventListener("pointerdown", onPointerDown);
  }, [menuOpen, editor, listId, dismiss]);
  return (
    <VStack
      gap={2}
      className="rich-composer-input"
      ref={(node) => {
        // Anchor to the shell, so suggestions never move the editor or toolbar.
        const body = node
          ?.closest(".coding-composer-surface")
          ?.querySelector<HTMLElement>(":scope > :has(.rich-composer-input)");
        layer.ref(body ?? node);
      }}
    >
      <VStack gap={0} style={{ position: "relative" }}>
        <EditorContent editor={editor} />
        {!context?.value && (
          <Text
            type="body"
            color="secondary"
            className="rich-composer-placeholder"
            aria-hidden
            style={{ position: "absolute", top: 0, insetInlineStart: 0, pointerEvents: "none" }}
          >
            {context?.placeholder ?? "Ask anything, @ files, $ skills, / commands, # pull requests"}
          </Text>
        )}
      </VStack>
      {layer.render(
        <ComposerSuggestionDrawer
          listId={listId}
          items={suggestions}
          activeId={activeId}
          status={suggestionStatus}
          onHighlight={(id) => setHighlighted({ key: searchKey, id })}
          onChoose={(item) => choose.current(item)}
        />,
        { placement: "above", alignment: "start", className: "composer-suggestion-layer" },
      )}
      {preview && (
        <ComposerPreviewPopover
          key={`${preview.context.id}:${contextPreviewScope}`}
          anchor={preview.anchor}
          title={preview.context.label}
          heading={
            preview.context.kind === "file"
              ? preview.context.path?.split(/[\\/]/).filter(Boolean).at(-1)
              : undefined
          }
          detail={contextPreviewDetail(preview.context)}
          previewKey={JSON.stringify([preview.context, contextPreviewScope])}
          load={async (signal) => {
            const selected = preview.context;
            if (selected.text !== undefined) return textComposerPreview(selected.text);
            if ((selected.kind === "file" || selected.kind === "skill") && loadContextPreview)
              return loadContextPreview(selected, signal);
            return {
              kind: "unavailable",
              message:
                selected.kind === "file" || selected.kind === "skill"
                  ? "Content preview is unavailable for this chat."
                  : "This reference includes the details shown above.",
            };
          }}
          onClose={(restoreFocus) => {
            setPreview(undefined);
            if (restoreFocus)
              requestAnimationFrame(() =>
                editor?.commands.focus(undefined, { scrollIntoView: false }),
              );
          }}
        />
      )}
    </VStack>
  );
}
