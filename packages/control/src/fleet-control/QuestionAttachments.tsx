import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { COMPOSER_LIMITS } from "@agent-canvas/shared";
import { conversationClient } from "../data/client-conversation";

type Upload = { key: string; file: File; id?: string; error?: string; busy: boolean };
export function QuestionAttachments({
  sessionId,
  questionId,
  disabled,
  onChange,
}: {
  sessionId: string;
  questionId: string;
  disabled: boolean;
  onChange: (ids: string[], busy: boolean) => void;
}) {
  const [uploads, setUploads] = React.useState<Upload[]>([]);
  const [error, setError] = React.useState("");
  const picker = React.useRef<HTMLInputElement>(null);
  const change = React.useRef(onChange);
  change.current = onChange;
  React.useEffect(
    () =>
      change.current(
        uploads.flatMap((item) => (item.id ? [item.id] : [])),
        uploads.some((item) => item.busy || !!item.error),
      ),
    [uploads],
  );
  const upload = async (item: Upload) => {
    setUploads((values) => [
      ...values.filter((value) => value.key !== item.key),
      { ...item, busy: true, error: undefined },
    ]);
    try {
      const { attachment } = await conversationClient.upload(sessionId, item.file);
      setUploads((values) =>
        values.map((value) =>
          value.key === item.key ? { ...value, id: attachment.id, busy: false } : value,
        ),
      );
    } catch (reason) {
      setUploads((values) =>
        values.map((value) =>
          value.key === item.key ? { ...value, busy: false, error: String(reason) } : value,
        ),
      );
    }
  };
  return (
    <VStack gap={1}>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label={`Attach files for ${questionId}`}
        onChange={(event) => {
          const incoming = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          if (uploads.length + incoming.length > COMPOSER_LIMITS.attachments) {
            setError(`Use at most ${COMPOSER_LIMITS.attachments} attachments.`);
            return;
          }
          setError("");
          for (const file of incoming) {
            if (
              file.size >
              (file.type.startsWith("image/")
                ? COMPOSER_LIMITS.imageBytes
                : COMPOSER_LIMITS.fileBytes)
            ) {
              setError(`${file.name} exceeds the upload limit.`);
              continue;
            }
            void upload({ key: crypto.randomUUID(), file, busy: true });
          }
        }}
      />
      <Button
        label="Attach answer files"
        variant="ghost"
        size="sm"
        isDisabled={disabled}
        onClick={() => picker.current?.click()}
      />
      {uploads.map((item) => (
        <HStack key={item.key} gap={1} wrap="wrap">
          <Text type="supporting">
            {item.file.name}
            {item.busy ? " — uploading…" : ""}
            {item.error ? ` — ${item.error}` : ""}
          </Text>
          {item.error && (
            <Button
              label="Retry"
              size="sm"
              variant="ghost"
              isDisabled={disabled}
              onClick={() => void upload(item)}
            />
          )}
          <Button
            label={`Remove ${item.file.name}`}
            size="sm"
            variant="ghost"
            isDisabled={disabled}
            onClick={() => setUploads((values) => values.filter((value) => value.key !== item.key))}
          />
        </HStack>
      ))}
      {error && <Text type="supporting">{error}</Text>}
    </VStack>
  );
}
