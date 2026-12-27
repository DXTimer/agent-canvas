import React from "react";
import type { ConversationContextPreview } from "@agent-canvas/shared";
import { usePopover } from "@astryxdesign/core/Popover";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { FileText, RotateCcw, X } from "lucide-react";
import { composerPreviewSize } from "./composer-preview";

export type ComposerPreviewLoader = (signal: AbortSignal) => Promise<ConversationContextPreview>;

/** One quiet surface, anchored to the selected chip. It never changes the draft. */
export function ComposerPreviewPopover({
  anchor,
  title,
  heading = title,
  detail,
  previewKey,
  load,
  onClose,
}: {
  anchor: HTMLElement;
  title: string;
  heading?: string;
  detail?: string;
  previewKey: string;
  load: ComposerPreviewLoader;
  onClose: (restoreFocus: boolean) => void;
}) {
  const restore = React.useRef(false);
  const close = React.useRef(onClose);
  close.current = onClose;
  const onHide = React.useCallback(() => close.current(restore.current), []);
  const popover = usePopover({
    onHide,
    dialogLabel: `Preview ${title}`,
    hasSurface: false,
    hasCloseButton: false,
  });
  const { triggerRef, show } = popover;
  React.useLayoutEffect(() => {
    triggerRef(anchor);
    show();
  }, [anchor, triggerRef, show]);
  const loader = React.useRef(load);
  loader.current = load;
  const [attempt, setAttempt] = React.useState(0);
  const [state, setState] = React.useState<{ value?: ConversationContextPreview; error?: string }>(
    {},
  );
  React.useEffect(() => {
    const controller = new AbortController();
    setState({});
    void loader.current(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setState({ value });
      },
      (reason) => {
        if (!controller.signal.aborted)
          setState({
            error:
              reason instanceof Error && reason.message === "Not found"
                ? "Content previews are unavailable on this host. Update the host and try again."
                : reason instanceof Error
                  ? reason.message
                  : String(reason),
          });
      },
    );
    return () => controller.abort();
  }, [previewKey, attempt]);
  return popover.render(
    <VStack
      gap={0}
      className="composer-preview-surface"
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onKeyDownCapture={(event) => {
        if (event.key === "Escape") restore.current = true;
      }}
    >
      <HStack gap={2} vAlign="center" className="composer-preview-header">
        <Icon icon={FileText} size="sm" color="secondary" />
        <StackItem size="fill" style={{ minWidth: "var(--spacing-0)" }}>
          <Text type="label" maxLines={1}>
            {heading}
          </Text>
        </StackItem>
        {state.value?.sizeBytes !== undefined && (
          <Text type="supporting" className="composer-preview-secondary">
            {composerPreviewSize(state.value.sizeBytes)}
          </Text>
        )}
        <IconButton
          label="Close preview"
          variant="ghost"
          size="sm"
          icon={<Icon icon={X} size="sm" />}
          onClick={() => {
            restore.current = true;
            popover.hide();
          }}
        />
      </HStack>
      {detail && (
        <Text type="supporting" className="composer-preview-detail" wordBreak="break-all">
          {detail}
        </Text>
      )}
      <VStack gap={2} className="composer-preview-body" aria-busy={!state.value && !state.error}>
        {state.error ? (
          <HStack gap={2} vAlign="center">
            <StackItem size="fill">
              <Text type="supporting" role="status">
                {state.error}
              </Text>
            </StackItem>
            <IconButton
              label="Retry preview"
              tooltip="Retry preview"
              size="sm"
              variant="ghost"
              icon={<Icon icon={RotateCcw} size="sm" />}
              onClick={() => setAttempt((value) => value + 1)}
            />
          </HStack>
        ) : !state.value ? (
          <Text type="supporting" role="status">
            Loading preview…
          </Text>
        ) : (
          <>
            {state.value.text !== undefined && (state.value.text || !state.value.message) && (
              <Text type="code" as="p" className="composer-preview-text">
                {state.value.text || "This file is empty."}
              </Text>
            )}
            {state.value.message && <Text type="supporting">{state.value.message}</Text>}
          </>
        )}
      </VStack>
      {state.value?.truncated && (
        <Text type="supporting" className="composer-preview-footer">
          Preview shortened. The full content is preserved.
        </Text>
      )}
    </VStack>,
    { positioning: "custom", className: "composer-preview-layer" },
  );
}
