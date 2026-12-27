import React from "react";
import { Thumbnail } from "@astryxdesign/core/Thumbnail";
import { Lightbox } from "@astryxdesign/core/Lightbox";
import { HStack } from "@astryxdesign/core/Stack";
import { Token } from "@astryxdesign/core/Token";
import { Icon } from "@astryxdesign/core/Icon";
import { FileText } from "lucide-react";
import { ComposerPreviewPopover } from "./ComposerPreviewPopover";
import { attachmentComposerPreview } from "./composer-preview";
import type { ConversationAttachment } from "@agent-canvas/shared";
export function ComposerAttachment({
  attachment,
  onRemove,
}: {
  attachment: ConversationAttachment;
  onRemove?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const anchor = React.useRef<HTMLElement>(null);
  const name = attachment.name ?? "Attachment";
  const image =
    attachment.type === "image" ||
    attachment.type === "local_image" ||
    attachment.mimeType?.startsWith("image/");
  return (
    <HStack gap={1}>
      {image ? (
        <>
          <Thumbnail
            src={attachment.url}
            label={name}
            alt={`Attached image: ${name}`}
            onRemove={onRemove}
            onClick={attachment.url ? () => setOpen(true) : undefined}
          />
          {attachment.url && (
            <Lightbox
              isOpen={open}
              onOpenChange={setOpen}
              media={{ src: attachment.url, alt: `Attached image: ${name}`, caption: name }}
              hasZoom
            />
          )}
        </>
      ) : (
        <>
          <Token
            ref={anchor}
            label={name}
            size="sm"
            icon={<Icon icon={FileText} size="sm" />}
            description={`Preview ${name}`}
            onClick={() => setOpen(true)}
            onRemove={onRemove}
          />
          {open && anchor.current && (
            <ComposerPreviewPopover
              anchor={anchor.current}
              title={name}
              previewKey={JSON.stringify(attachment)}
              load={(signal) => attachmentComposerPreview(attachment, signal)}
              onClose={(restoreFocus) => {
                setOpen(false);
                if (restoreFocus)
                  requestAnimationFrame(() =>
                    anchor.current?.querySelector<HTMLElement>("button")?.focus(),
                  );
              }}
            />
          )}
        </>
      )}
    </HStack>
  );
}
