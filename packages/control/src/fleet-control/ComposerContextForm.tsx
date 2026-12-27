import React from "react";
import type { ConversationContext, ConversationAttachment } from "@agent-canvas/shared";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { TextInput } from "@astryxdesign/core/TextInput";
import { TextArea } from "@astryxdesign/core/TextArea";

/** Fits the existing composer drawer; no separate page or preview browser is created. */
export function ComposerContextForm({
  onAdd,
  onClose,
  onScreenshot,
  attachments = [],
  uploading = false,
}: {
  onAdd: (context: ConversationContext) => void;
  onClose: () => void;
  onScreenshot?: () => void;
  attachments?: ConversationAttachment[];
  uploading?: boolean;
}) {
  const [kind, setKind] = React.useState<"terminal" | "preview">("terminal");
  const [label, setLabel] = React.useState("");
  const [text, setText] = React.useState("");
  const [url, setUrl] = React.useState("");
  const [selector, setSelector] = React.useState("");
  const [excluded, setExcluded] = React.useState<string[]>([]);
  const images = attachments.filter(
    (attachment) => attachment.id && attachment.mimeType?.startsWith("image/"),
  );
  let validUrl = false;
  try {
    validUrl = ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    /* Incomplete URL. */
  }
  const valid =
    text.trim().length > 0 &&
    text.length <= 32_768 &&
    (kind === "terminal" || (validUrl && selector.length <= 1_000));
  return (
    <VStack gap={2}>
      <Selector
        label="Context type"
        value={kind}
        options={[
          { value: "terminal", label: "Terminal excerpt" },
          { value: "preview", label: "Preview annotation" },
        ]}
        onChange={(value) => setKind(value as "terminal" | "preview")}
      />
      {kind === "terminal" ? (
        <TextInput
          label="Terminal label"
          isOptional
          value={label}
          onChange={setLabel}
          placeholder="Build output"
        />
      ) : (
        <>
          <TextInput
            label="Preview URL"
            value={url}
            onChange={setUrl}
            status={
              url && !validUrl
                ? { type: "error", message: "Enter an http or https URL." }
                : undefined
            }
          />
          <TextInput
            label="Element or selector"
            isOptional
            value={selector}
            onChange={setSelector}
          />
        </>
      )}
      <TextArea
        label={kind === "terminal" ? "Terminal excerpt" : "Preview note"}
        value={text}
        onChange={setText}
        rows={3}
        maxLength={32_768}
      />
      <HStack gap={1} wrap="wrap">
        {kind === "preview" && onScreenshot && (
          <Button label="Attach screenshot" size="sm" variant="ghost" onClick={onScreenshot} />
        )}
        <Button
          label="Add context"
          size="sm"
          isDisabled={!valid || uploading}
          onClick={() => {
            const context: ConversationContext =
              kind === "terminal"
                ? {
                    id: `terminal:${crypto.randomUUID()}`,
                    kind,
                    label: label.trim().slice(0, 160) || "Terminal excerpt",
                    text,
                  }
                : {
                    id: `preview:${crypto.randomUUID()}`,
                    kind,
                    label: `Preview: ${new URL(url).host}`,
                    url: new URL(url).href,
                    attachments: images
                      .filter((image) => !excluded.includes(image.id!))
                      .map(({ path: _path, uri: _uri, ...image }) => image),
                    text: [selector.trim() && `Element: ${selector.trim()}`, text]
                      .filter(Boolean)
                      .join("\n\n"),
                  };
            onAdd(context);
            onClose();
          }}
        />
        <Button label="Close context" size="sm" variant="ghost" onClick={onClose} />
      </HStack>
      {kind === "preview" &&
        images.map((image) => (
          <CheckboxInput
            key={image.id}
            label={`Include ${image.name ?? "screenshot"} with annotation`}
            value={!excluded.includes(image.id!)}
            onChange={(checked) =>
              setExcluded((value) =>
                checked ? value.filter((id) => id !== image.id) : [...value, image.id!],
              )
            }
          />
        ))}
    </VStack>
  );
}
