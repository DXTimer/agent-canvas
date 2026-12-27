import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Icon } from "@astryxdesign/core/Icon";
import { Popover } from "@astryxdesign/core/Popover";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { useListFocus } from "@astryxdesign/core/hooks";
import { FileStack, History, Paperclip, Save, Search, TextQuote, X } from "lucide-react";
import type { ComposerDraft } from "./composer-state";
import { composerDraftSummary, matchesComposerDraft } from "./composer-drafts";

export function ComposerDraftPicker({
  stash,
  history,
  open,
  onOpenChange,
  onRestore,
  onSave,
  canSave,
  isDisabled,
}: {
  stash: ComposerDraft[];
  history: ComposerDraft[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRestore: (draft: ComposerDraft, stashIndex?: number) => void;
  onSave: () => void;
  canSave: boolean;
  isDisabled?: boolean;
}) {
  const root = React.useRef<HTMLElement>(null);
  const [query, setQuery] = React.useState("");
  const [source, setSource] = React.useState<"saved" | "history">("saved");
  const [focused, setFocused] = React.useState<number>();
  const initialSource = React.useRef(source);
  initialSource.current = stash.length ? "saved" : "history";
  React.useEffect(() => {
    if (!open) return;
    setQuery("");
    setSource(initialSource.current);
    setFocused(undefined);
    const frame = requestAnimationFrame(() =>
      root.current?.querySelector<HTMLInputElement>("input")?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const list = useListFocus({ itemSelector: '[role="option"]', hasRovingTabIndex: true });
  const rows = (source === "saved" ? stash : history)
    .map((draft, index) => ({ draft, index, ...composerDraftSummary(draft) }))
    .filter(({ draft }) => matchesComposerDraft(draft, query));
  const focusEditor = () =>
    requestAnimationFrame(() =>
      root.current
        ?.closest(".astryx-chat-composer")
        ?.querySelector<HTMLElement>('[contenteditable="true"]')
        ?.focus(),
    );
  const close = () => {
    onOpenChange(false);
    focusEditor();
  };
  const restore = (draft: ComposerDraft, index: number) => {
    if (isDisabled) return;
    onRestore(draft, source === "saved" ? index : undefined);
    close();
  };
  return (
    <HStack ref={root} gap={0} className="composer-draft-control">
      <Popover
        className="composer-draft-popover"
        label="Drafts and history"
        hasAutoFocus={false}
        hasCloseButton={false}
        placement="above"
        alignment="end"
        width="min(calc(var(--spacing-12) * 9), calc(100vw - var(--spacing-6)))"
        isOpen={open}
        onOpenChange={onOpenChange}
        content={
          <VStack
            gap={0}
            className="composer-draft-picker"
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onKeyDownCapture={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close();
              }
            }}
          >
            <HStack gap={2} vAlign="center" className="composer-draft-header">
              <StackItem size="fill">
                <Text type="label">Drafts & history</Text>
              </StackItem>
              <IconButton
                label="Save current draft"
                aria-description="Save and clear the composer · ⌘S"
                icon={<Icon icon={Save} size="sm" />}
                size="sm"
                variant="ghost"
                isDisabled={!canSave || isDisabled}
                onClick={() => {
                  onSave();
                  close();
                }}
              />
              <IconButton
                label="Close drafts"
                icon={<Icon icon={X} size="sm" />}
                size="sm"
                variant="ghost"
                onClick={close}
              />
            </HStack>
            <HStack
              padding={2}
              className="composer-draft-search-row"
              onKeyDown={(event) => {
                if (event.defaultPrevented || event.nativeEvent.isComposing) return;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  if (event.key === "ArrowDown") list.focusFirst();
                  else list.focusLast();
                } else if (event.key === "Enter" && rows.length) {
                  event.preventDefault();
                  restore(rows[0]!.draft, rows[0]!.index);
                }
              }}
            >
              <TextInput
                label="Search drafts and history"
                isLabelHidden
                placeholder="Search drafts and history…"
                size="sm"
                value={query}
                onChange={(value) => {
                  setQuery(value);
                  setFocused(undefined);
                }}
                startIcon={Search}
                hasClear
                width="100%"
                className="composer-draft-search"
              />
            </HStack>
            <HStack gap={1} padding={2} role="group" aria-label="Draft sources">
              <ToggleButton
                label={`Saved (${stash.length})`}
                size="sm"
                isPressed={source === "saved"}
                icon={<Icon icon={FileStack} size="sm" />}
                onPressedChange={() => {
                  setSource("saved");
                  setFocused(undefined);
                }}
              />
              <ToggleButton
                label={`History (${history.length})`}
                size="sm"
                isPressed={source === "history"}
                icon={<Icon icon={History} size="sm" />}
                onPressedChange={() => {
                  setSource("history");
                  setFocused(undefined);
                }}
              />
            </HStack>
            <VStack
              ref={list.listRef}
              gap={0}
              role="listbox"
              aria-label={source === "saved" ? "Saved drafts" : "Prompt history"}
              className="composer-draft-list"
              onKeyDown={list.handleKeyDown}
              onFocus={list.handleFocus}
            >
              {rows.map((row, position) => (
                <Button
                  key={`${source}:${row.index}`}
                  label={`Restore ${source === "saved" ? "saved draft" : "message"}: ${row.preview}`}
                  variant="ghost"
                  size="sm"
                  width="100%"
                  role="option"
                  aria-selected={focused === position}
                  isDisabled={isDisabled}
                  className="composer-draft-row"
                  onFocus={() => setFocused(position)}
                  onBlur={() => setFocused(undefined)}
                  onClick={() => restore(row.draft, row.index)}
                >
                  <VStack gap={1} width="100%">
                    <Text type="body" maxLines={2} className="composer-draft-preview">
                      {row.preview}
                    </Text>
                    {(row.attachments > 0 || row.contexts > 0) && (
                      <HStack gap={3} vAlign="center" className="composer-draft-metadata">
                        {row.attachments > 0 && (
                          <HStack gap={1} vAlign="center">
                            <Icon icon={Paperclip} size="xsm" color="secondary" />
                            <Text type="supporting">
                              {row.attachments}{" "}
                              {row.attachments === 1 ? "attachment" : "attachments"}
                            </Text>
                          </HStack>
                        )}
                        {row.contexts > 0 && (
                          <HStack gap={1} vAlign="center">
                            <Icon icon={TextQuote} size="xsm" color="secondary" />
                            <Text type="supporting">
                              {row.contexts} {row.contexts === 1 ? "context" : "contexts"}
                            </Text>
                          </HStack>
                        )}
                      </HStack>
                    )}
                  </VStack>
                </Button>
              ))}
              {!rows.length && (
                <VStack gap={1} padding={4}>
                  <Text type="supporting" role="status">
                    {query.trim()
                      ? "No matches. Try a phrase, file name, or context."
                      : source === "saved"
                        ? "No saved drafts yet. Save one with ⌘S."
                        : "Your sent messages will appear here."}
                  </Text>
                </VStack>
              )}
            </VStack>
            <Text type="supporting" className="composer-draft-hint">
              {isDisabled
                ? "Wait for the current upload or action to finish."
                : "↑ ↓ navigate · ↵ restore · Esc close"}
            </Text>
          </VStack>
        }
      >
        <Button
          label={stash.length ? `Drafts (${stash.length})` : "Drafts"}
          aria-description="Saved drafts and recent messages · ⌘S saves this draft"
          icon={<Icon icon={FileStack} size="sm" />}
          isIconOnly
          size="sm"
          variant="ghost"
          aria-pressed={open}
        />
      </Popover>
    </HStack>
  );
}
