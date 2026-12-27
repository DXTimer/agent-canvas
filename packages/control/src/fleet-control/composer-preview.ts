import type {
  ConversationAttachment,
  ConversationContext,
  ConversationContextPreview,
} from "@agent-canvas/shared";
import { composerAttachmentSource } from "./composer-attachment-copy";

export function nextPastedTextName(names: Iterable<string>): string {
  const reserved = new Set([...names].map((name) => name.toLowerCase()));
  if (!reserved.has("pasted-text.txt")) return "pasted-text.txt";
  let index = 2;
  while (reserved.has(`pasted-text-${index}.txt`)) index += 1;
  return `pasted-text-${index}.txt`;
}

export function textComposerPreview(text: string, sizeBytes?: number): ConversationContextPreview {
  const lines = text.split("\n");
  const sample = lines.slice(0, 120).join("\n");
  return {
    kind: "text",
    text: sample.slice(0, 32 * 1024),
    sizeBytes,
    truncated: lines.length > 120 || sample.length > 32 * 1024,
  };
}

export function contextPreviewDetail(context: ConversationContext) {
  const line = context.startLine
    ? `:${context.startLine}${context.endLine && context.endLine !== context.startLine ? `–${context.endLine}` : ""}`
    : "";
  return [context.path ? `${context.path}${line}` : context.url, context.revision]
    .filter(Boolean)
    .join(" · ");
}

export function composerPreviewSize(bytes: number) {
  return bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export async function attachmentComposerPreview(
  attachment: ConversationAttachment,
  signal: AbortSignal,
): Promise<ConversationContextPreview> {
  composerAttachmentSource(attachment);
  const response = await fetch(attachment.url!, {
    signal,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok)
    throw new Error("This attachment is unavailable. Try again or attach the file again.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The attachment could not be read.");
  const limit = 32 * 1024;
  const bytes = new Uint8Array(limit + 1);
  let length = 0;
  try {
    while (length <= limit) {
      const part = await reader.read();
      if (part.done) break;
      const sample = part.value.subarray(0, bytes.length - length);
      bytes.set(sample, length);
      length += sample.length;
      if (length > limit) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const sizeBytes =
    attachment.sizeBytes ?? (Number(response.headers.get("content-length")) || undefined);
  const truncated = length > limit;
  const sample = bytes.subarray(0, Math.min(length, limit));
  if (sample.includes(0))
    return { kind: "unavailable", sizeBytes, message: "This is a binary attachment." };
  try {
    const value = textComposerPreview(
      new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: truncated }),
      sizeBytes,
    );
    return { ...value, truncated: truncated || value.truncated };
  } catch {
    return {
      kind: "unavailable",
      sizeBytes,
      message: "This attachment has no UTF-8 text preview.",
    };
  }
}
