import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Text } from "@astryxdesign/core/Text";
import { File, GitPullRequest, Sparkles, Terminal, Zap, Slash, MessageSquare } from "lucide-react";
import { composerSuggestionOptionId, type ComposerSuggestion } from "./composer-suggestions";

export type ComposerSuggestionStatus = {
  label: string;
  message: string;
  loading?: boolean;
  error?: boolean;
};

/** Editor-owned listbox: choosing a row never transfers focus from the text. */
export function ComposerSuggestionDrawer({
  listId,
  items,
  activeId,
  status,
  onHighlight,
  onChoose,
}: {
  listId: string;
  items: ComposerSuggestion[];
  activeId?: string;
  status: ComposerSuggestionStatus;
  onHighlight: (id: string) => void;
  onChoose: (item: ComposerSuggestion) => void;
}) {
  const list = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (!activeId) return;
    const option = document.getElementById(composerSuggestionOptionId(listId, activeId));
    if (!option || !list.current) return;
    // Scroll just the results, never the page or the editor beneath them.
    const container = list.current;
    const row = option.getBoundingClientRect();
    const bounds = container.getBoundingClientRect();
    if (row.top < bounds.top) container.scrollTop -= bounds.top - row.top;
    else if (row.bottom > bounds.bottom) container.scrollTop += row.bottom - bounds.bottom;
  }, [activeId, listId]);
  return (
    <VStack
      gap={0}
      className="composer-suggestion-surface"
      onClick={(event) => event.stopPropagation()}
    >
      <HStack gap={2} paddingInline={3} paddingBlock={2} vAlign="center">
        <StackItem size="fill">
          <Text type="supporting" color="secondary" weight="medium">
            {status.label}
          </Text>
        </StackItem>
        <Text
          type="supporting"
          color="secondary"
          className="composer-suggestion-secondary"
          aria-hidden
        >
          Esc to dismiss
        </Text>
      </HStack>
      <VStack
        ref={list}
        id={listId}
        gap={0}
        paddingInline={1}
        className="composer-suggestion-list"
        role="listbox"
        aria-label={status.label}
        aria-busy={status.loading || undefined}
        isScrollable
      >
        {items.map((item) => {
          const kind = item.kind ?? item.context?.kind ?? (item.action ? "action" : "command");
          const icon =
            kind === "file"
              ? File
              : kind === "skill"
                ? Sparkles
                : kind === "pull_request" || kind === "review"
                  ? GitPullRequest
                  : kind === "terminal"
                    ? Terminal
                    : kind === "action"
                      ? Zap
                      : kind === "quote"
                        ? MessageSquare
                        : Slash;
          return (
            <Button
              key={item.id}
              id={composerSuggestionOptionId(listId, item.id)}
              label={item.label}
              role="option"
              aria-selected={activeId === item.id}
              aria-describedby={
                item.description
                  ? `${composerSuggestionOptionId(listId, item.id)}-description`
                  : undefined
              }
              tabIndex={-1}
              variant="ghost"
              size="sm"
              width="100%"
              className="composer-suggestion-row"
              onPointerMove={() => {
                if (activeId !== item.id) onHighlight(item.id);
              }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChoose(item)}
            >
              <HStack gap={2} vAlign="center" width="100%">
                <Icon icon={icon} size="sm" color="secondary" />
                <Text
                  type="supporting"
                  weight="medium"
                  color="primary"
                  maxLines={1}
                  className="composer-suggestion-name"
                >
                  {item.label}
                </Text>
                <StackItem size="fill" style={{ minWidth: 0 }}>
                  <Text
                    id={`${composerSuggestionOptionId(listId, item.id)}-description`}
                    type="supporting"
                    color="secondary"
                    maxLines={1}
                  >
                    {item.description}
                  </Text>
                </StackItem>
                {(kind === "action" || kind === "skill" || kind === "command") && (
                  <Text
                    type="supporting"
                    color="secondary"
                    className="composer-suggestion-secondary"
                  >
                    {kind === "action" ? "Action" : kind === "skill" ? "Skill" : "Provider"}
                  </Text>
                )}
              </HStack>
            </Button>
          );
        })}
      </VStack>
      {!items.length && (
        <HStack gap={2} padding={3} vAlign="center" role={status.error ? "alert" : "status"}>
          {status.loading && <Spinner size="sm" aria-label={status.message} />}
          <Text type="supporting" color="secondary">
            {status.message}
          </Text>
        </HStack>
      )}
      {!!items.length && (
        <Text type="supporting" color="secondary" className="composer-suggestion-hint" aria-hidden>
          ↑↓ navigate · Enter / Tab select
        </Text>
      )}
    </VStack>
  );
}
