import React from "react";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { Eye, FileText, X } from "lucide-react";
import { ComposerPreviewPopover } from "./ComposerPreviewPopover";
import { composerPreviewSize, textComposerPreview } from "./composer-preview";

export function ComposerPasteNotice({ file, onDismiss }: { file: File; onDismiss: () => void }) {
  const [anchor, setAnchor] = React.useState<HTMLElement>();
  const button = React.useRef<HTMLButtonElement>(null);
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘⇧V" : "Ctrl+Shift+V";
  return (
    <HStack gap={2} vAlign="center" className="composer-paste-notice">
      <Icon icon={FileText} size="sm" color="secondary" />
      <StackItem size="fill" style={{ minWidth: "var(--spacing-0)" }}>
        <VStack gap={0}>
          <Text type="supporting" role="status" className="composer-preview-secondary">
            Large paste attached · {composerPreviewSize(file.size)}
          </Text>
          <Text type="supporting" className="composer-preview-secondary">
            {modifier} keeps pasted text inline
          </Text>
        </VStack>
      </StackItem>
      <IconButton
        ref={button}
        label={`Preview ${file.name}`}
        size="sm"
        variant="ghost"
        icon={<Icon icon={Eye} size="sm" />}
        onClick={(event) => setAnchor(event.currentTarget)}
      />
      <IconButton
        label="Dismiss paste notice"
        tooltip="Dismiss notice"
        size="sm"
        variant="ghost"
        icon={<Icon icon={X} size="sm" />}
        onClick={onDismiss}
      />
      {anchor && (
        <ComposerPreviewPopover
          anchor={anchor}
          title={file.name}
          previewKey={file.name}
          load={async () => {
            const preview = textComposerPreview(await file.slice(0, 32 * 1024).text(), file.size);
            return { ...preview, truncated: file.size > 32 * 1024 || preview.truncated };
          }}
          onClose={(restoreFocus) => {
            setAnchor(undefined);
            if (restoreFocus) requestAnimationFrame(() => button.current?.focus());
          }}
        />
      )}
    </HStack>
  );
}
